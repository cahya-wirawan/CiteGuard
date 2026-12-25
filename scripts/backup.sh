#!/usr/bin/env bash
# Back up, check and restore the data of a running CiteGuard stack.
#
# Usage:
#   scripts/backup.sh create                 # a new backup of the running stack
#   scripts/backup.sh verify [BACKUP]        # restore it into throwaway containers and compare (default: newest)
#   scripts/backup.sh nightly                # create, then verify; for cron
#   scripts/backup.sh restore BACKUP --yes   # replace the stack's data with a backup
#   scripts/backup.sh list                   # the backups, oldest first
#
# A backup is one directory, named by its UTC time, holding:
#   postgres.dump            pg_dump -Fc of the database (every schema: app, LightRAG, ADK sessions)
#   roles.sql                pg_dumpall --roles-only (the LightRAG role owns its tables)
#   neo4j.dump               neo4j-admin database dump of the graph
#   volume-<name>.tar.gz     the uploaded files (paper_storage, thesis_uploads, paper_downloads)
#   counts.txt               rows per table and the graph's size, measured before and after the dump
#   manifest.txt             images, database names and the schema revision
#   SHA256SUMS
#
# Neo4j Community dumps only a stopped database, so `create` stops the Neo4j
# container for the dump (a few seconds; the graph views answer 503 meanwhile)
# and starts it again, also when the dump fails. PostgreSQL is dumped while it
# runs. `verify` loads a backup into new PostgreSQL and Neo4j containers from
# the same images, without published ports, and checks that every table and
# the graph have the counts measured at backup time; then it removes them.
#
# Settings (environment):
#   CITEGUARD_BACKUP_DIR   where backups are kept (default ~/backups/citeguard)
#   CITEGUARD_BACKUP_KEEP  how many backups `create` keeps (default 14)
#   COMPOSE_PROJECT_NAME   the stack's compose project (default citeguard)
#   CONTAINER_ENGINE       docker or podman (default: whichever runs the stack)
#
# Backups hold password hashes and every user's data, so the directory is
# created private (umask 077). See README.md, "Backups".

set -euo pipefail
umask 077

project="${COMPOSE_PROJECT_NAME:-citeguard}"
backup_root="${CITEGUARD_BACKUP_DIR:-$HOME/backups/citeguard}"
keep="${CITEGUARD_BACKUP_KEEP:-14}"
file_volumes=(paper_storage thesis_uploads paper_downloads)
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

engine=""
created=""

# What to undo when the script stops, also on an error.
partial=""         # an unfinished backup directory, removed
neo4j_stopped=""   # the stack's Neo4j container, started again
throwaway=()       # verify's containers, removed with their volumes
scratch=""         # a temporary file, removed
restore_stopped="" # set while a restore has stopped the stack

log() { echo "backup: $(date -u +%FT%TZ) $*" >&2; }
die() { echo "backup: error: $*" >&2; exit 1; }

on_exit() {
  local status=$?
  [ -z "$partial" ] || rm -rf -- "$partial"
  [ -z "$neo4j_stopped" ] || "$engine" start "$neo4j_stopped" > /dev/null || true
  [ ${#throwaway[@]} -eq 0 ] || "$engine" rm -fv "${throwaway[@]}" > /dev/null 2>&1 || true
  [ -z "$scratch" ] || rm -f -- "$scratch"
  if [ -n "$restore_stopped" ] && [ "$status" -ne 0 ]; then
    echo "backup: the restore failed; the stack's other containers stay stopped ($restore_stopped)" >&2
  fi
  exit "$status"
}
trap on_exit EXIT

# The engine that runs the stack's postgres container; with no stack (verify
# only), the first engine installed.
find_engine() {
  local need_stack="$1" candidate
  if [ -n "${CONTAINER_ENGINE:-}" ]; then
    engine="$CONTAINER_ENGINE"
  else
    for candidate in podman docker; do
      command -v "$candidate" > /dev/null || continue
      if [ -n "$("$candidate" ps -aq --filter "label=com.docker.compose.project=$project" \
        --filter "label=com.docker.compose.service=postgres" 2> /dev/null)" ]; then
        engine="$candidate"
        break
      fi
    done
    if [ -z "$engine" ] && [ "$need_stack" = no ]; then
      for candidate in podman docker; do
        if command -v "$candidate" > /dev/null; then engine="$candidate"; break; fi
      done
    fi
  fi
  [ -n "$engine" ] || die "no container of the compose project '$project' found (set COMPOSE_PROJECT_NAME?)"
}

# A compose service's container ID, running or not.
container_of() {
  "$engine" ps -aq --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$1" | head -n 1
}

is_running() {
  [ "$("$engine" inspect -f '{{.State.Running}}' "$1")" = true ]
}

image_of() { "$engine" inspect -f '{{.Config.Image}}' "$1"; }
user_of() { "$engine" inspect -f '{{.Config.User}}' "$1"; }
env_of() {
  "$engine" inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p" | head -n 1
}

# One line per table in every non-system schema: "pg <schema>.<table> <rows>".
pg_counts() {
  local container="$1" user="$2" db="$3"
  "$engine" exec "$container" psql -U "$user" -d "$db" -AtX -v ON_ERROR_STOP=1 -c "
    SELECT 'pg ' || table_schema || '.' || table_name || ' ' ||
      (xpath('/row/c/text()', query_to_xml(
        format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 1"
}

# "neo4j nodes <n>" and "neo4j relationships <n>".
neo4j_counts() {
  local container="$1" password="$2" out
  out=$("$engine" exec -e NEO4J_PASSWORD="$password" "$container" sh -c \
    'cypher-shell -u neo4j -p "$NEO4J_PASSWORD" --format plain \
      "CALL { MATCH (n) RETURN count(n) AS nodes } CALL { MATCH ()-[r]->() RETURN count(r) AS rels } RETURN nodes, rels"' |
    tail -n 1)
  echo "neo4j nodes ${out%%,*}"
  echo "neo4j relationships ${out##* }"
}

wait_for_neo4j() {
  local container="$1" password="$2" i
  for ((i = 0; i < 90; i++)); do
    if "$engine" exec -e NEO4J_PASSWORD="$password" "$container" sh -c \
      'cypher-shell -u neo4j -p "$NEO4J_PASSWORD" "RETURN 1"' > /dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  die "Neo4j in $container did not answer within 3 minutes"
}

# Ready for connections over TCP, which the image's first-start server does not open.
wait_for_postgres() {
  local container="$1" user="$2" db="$3" password="$4" i
  for ((i = 0; i < 90; i++)); do
    if "$engine" exec -e PGPASSWORD="$password" "$container" \
      psql -h 127.0.0.1 -U "$user" -d "$db" -AtXc 'SELECT 1' > /dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  die "PostgreSQL in $container did not answer within 3 minutes"
}

# Merge two count listings into "<kind> <name> <before> <after>".
merge_counts() {
  join -a 1 -a 2 -e 0 -o 0,1.2,2.2 \
    <(awk '{ print $1 "/" $2, $3 }' "$1" | sort) \
    <(awk '{ print $1 "/" $2, $3 }' "$2" | sort) |
    awk '{ split($1, k, "/"); print k[1], k[2], $2, $3 }'
}

# The roles of roles.sql that do not exist yet; existing ones keep their passwords.
missing_roles_sql() {
  local container="$1" user="$2" roles_file="$3" existing
  existing=$("$engine" exec "$container" psql -U "$user" -d postgres -AtXc 'SELECT rolname FROM pg_roles' | tr '\n' ' ')
  awk -v existing=" $existing" '
    /^(CREATE|ALTER) ROLE / {
      name = $3; gsub(/[";]/, "", name)
      if (index(existing, " " name " ") > 0) next
    }
    { print }' "$roles_file"
}

restore_postgres() {
  local container="$1" user="$2" db="$3" dir="$4"
  missing_roles_sql "$container" "$user" "$dir/roles.sql" |
    "$engine" exec -i "$container" psql -U "$user" -d postgres -qX -v ON_ERROR_STOP=1 > /dev/null
  "$engine" exec -i "$container" pg_restore -U "$user" -d "$db" --exit-on-error < "$dir/postgres.dump"
}

# Runs a command with its standard error shown only when it fails
# (neo4j-admin reports its progress there, line by line).
quietly() {
  local errors status=0
  errors=$(mktemp)
  "$@" 2> "$errors" || status=$?
  [ "$status" -eq 0 ] || cat "$errors" >&2
  rm -f "$errors"
  return "$status"
}

# The graph of a stopped Neo4j container, to standard output.
dump_neo4j() {
  local container="$1" image user
  image=$(image_of "$container")
  user=$(user_of "$container")
  quietly "$engine" run --rm ${user:+--user "$user"} --volumes-from "$container" --entrypoint neo4j-admin \
    "$image" database dump neo4j --to-stdout
}

# Load neo4j.dump into the data volume of a stopped Neo4j container.
load_neo4j() {
  local container="$1" dir="$2" image user
  image=$(image_of "$container")
  user=$(user_of "$container")
  quietly "$engine" run --rm -i ${user:+--user "$user"} --volumes-from "$container" --entrypoint neo4j-admin \
    "$image" database load --from-stdin --overwrite-destination=true neo4j < "$dir/neo4j.dump"
}

backup_dirs() {
  [ -d "$backup_root" ] || return 0
  find "$backup_root" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended \
    -regex '.*/[0-9]{8}T[0-9]{6}Z' | sort
}

resolve_backup() {
  local given="${1:-}"
  if [ -z "$given" ]; then
    given=$(backup_dirs | tail -n 1)
    [ -n "$given" ] || die "no backup in $backup_root"
  elif [ ! -d "$given" ] && [ -d "$backup_root/$given" ]; then
    given="$backup_root/$given"
  fi
  [ -f "$given/manifest.txt" ] || die "$given is not a backup (no manifest.txt)"
  (cd "$given" && sha256sum --quiet -c SHA256SUMS) || die "$given fails its checksums"
  echo "$given"
}

manifest_value() { sed -n "s/^$2=//p" "$1/manifest.txt" | head -n 1; }

cmd_create() {
  find_engine yes
  local pg neo pg_user pg_db neo_password stamp work dest volume
  pg=$(container_of postgres)
  neo=$(container_of neo4j)
  if [ -z "$pg" ] || ! is_running "$pg"; then die "the postgres container of '$project' is not running"; fi
  [ -n "$neo" ] || die "the compose project '$project' has no neo4j container"
  pg_user=$(env_of "$pg" POSTGRES_USER)
  pg_db=$(env_of "$pg" POSTGRES_DB)
  neo_password=$(env_of "$neo" NEO4J_AUTH)
  neo_password="${neo_password#neo4j/}"

  mkdir -p "$backup_root"
  exec 9> "$backup_root/.lock"
  flock -n 9 || die "another backup is running"

  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  work="$backup_root/.$stamp.partial"
  dest="$backup_root/$stamp"
  mkdir "$work"
  partial="$work"
  log "creating $dest ($engine, project $project)"

  pg_counts "$pg" "$pg_user" "$pg_db" > "$work/.pg-before"
  "$engine" exec "$pg" pg_dump -U "$pg_user" -d "$pg_db" -Fc > "$work/postgres.dump"
  "$engine" exec "$pg" pg_dumpall -U "$pg_user" --roles-only > "$work/roles.sql"
  pg_counts "$pg" "$pg_user" "$pg_db" > "$work/.pg-after"
  log "PostgreSQL dumped ($(du -h "$work/postgres.dump" | cut -f1))"

  : > "$work/.neo-before"
  if is_running "$neo"; then
    neo4j_counts "$neo" "$neo_password" > "$work/.neo-before"
    neo4j_stopped="$neo"
    "$engine" stop "$neo" > /dev/null
  fi
  dump_neo4j "$neo" > "$work/neo4j.dump"
  "$engine" start "$neo" > /dev/null
  neo4j_stopped=""
  wait_for_neo4j "$neo" "$neo_password"
  neo4j_counts "$neo" "$neo_password" > "$work/.neo-after"
  [ -s "$work/.neo-before" ] || cp "$work/.neo-after" "$work/.neo-before"
  log "Neo4j dumped ($(du -h "$work/neo4j.dump" | cut -f1)) and running again"

  for volume in "${file_volumes[@]}"; do
    if "$engine" volume inspect "${project}_$volume" > /dev/null 2>&1; then
      "$engine" run --rm -v "${project}_$volume:/src:ro" --entrypoint tar "$(image_of "$pg")" \
        -C /src --numeric-owner -czf - . > "$work/volume-$volume.tar.gz"
    fi
  done

  {
    merge_counts "$work/.pg-before" "$work/.pg-after"
    merge_counts "$work/.neo-before" "$work/.neo-after"
  } > "$work/counts.txt"
  rm -f "$work"/.pg-* "$work"/.neo-*
  {
    echo "created=$stamp"
    echo "version=$(tr -d '[:space:]' < "$root/VERSION" 2> /dev/null || echo unknown)"
    echo "project=$project"
    echo "postgres_image=$(image_of "$pg")"
    echo "postgres_user=$pg_user"
    echo "postgres_db=$pg_db"
    echo "neo4j_image=$(image_of "$neo")"
    echo "neo4j_user=$(user_of "$neo")"
    echo "alembic_revision=$("$engine" exec "$pg" psql -U "$pg_user" -d "$pg_db" -AtXc \
      'SELECT version_num FROM alembic_version' 2> /dev/null || echo none)"
  } > "$work/manifest.txt"
  (cd "$work" && sha256sum -- * > SHA256SUMS)

  mv "$work" "$dest"
  partial=""
  created="$dest"
  log "created $dest ($(du -sh "$dest" | cut -f1))"

  local old
  backup_dirs | head -n "-$keep" | while read -r old; do
    rm -rf -- "$old"
    log "removed the old backup $old"
  done
}

cmd_verify() {
  local dir
  dir=$(resolve_backup "${1:-}")
  find_engine no
  local suffix pg_image neo_image pg_user pg_db neo_user password pg neo volume
  suffix="$(date -u +%s)-$$"
  pg_image=$(manifest_value "$dir" postgres_image)
  neo_image=$(manifest_value "$dir" neo4j_image)
  pg_user=$(manifest_value "$dir" postgres_user)
  pg_db=$(manifest_value "$dir" postgres_db)
  neo_user=$(manifest_value "$dir" neo4j_user)
  password="verify-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
  log "verifying $dir"

  pg="citeguard-verify-pg-$suffix"
  scratch=$(mktemp)

  # Both throwaway containers keep their data in anonymous volumes, removed with them.
  pg="citeguard-verify-pg-$suffix"
  throwaway+=("$pg")
  "$engine" run -d --name "$pg" -e POSTGRES_USER="$pg_user" -e POSTGRES_DB="$pg_db" \
    -e POSTGRES_PASSWORD="$password" "$pg_image" > /dev/null
  wait_for_postgres "$pg" "$pg_user" "$pg_db" "$password"
  restore_postgres "$pg" "$pg_user" "$pg_db" "$dir"
  pg_counts "$pg" "$pg_user" "$pg_db" > "$scratch"

  neo="citeguard-verify-neo4j-$suffix"
  throwaway+=("$neo")
  "$engine" create --name "$neo" ${neo_user:+--user "$neo_user"} -e NEO4J_AUTH="neo4j/$password" \
    -e NEO4J_server_memory_heap_max__size=512m "$neo_image" > /dev/null
  load_neo4j "$neo" "$dir"
  "$engine" start "$neo" > /dev/null
  wait_for_neo4j "$neo" "$password"
  neo4j_counts "$neo" "$password" >> "$scratch"

  for volume in "${file_volumes[@]}"; do
    [ ! -f "$dir/volume-$volume.tar.gz" ] || gzip -t "$dir/volume-$volume.tar.gz" ||
      die "volume-$volume.tar.gz is damaged"
  done

  local failures
  failures=$(awk '
    NR == FNR { seen[$1 " " $2] = $3 + 0; next }
    {
      before = $3 + 0; after = $4 + 0
      low = (before < after) ? before : after; high = (before < after) ? after : before
      key = $1 " " $2
      if (!(key in seen)) print "missing after restore: " key
      else if (seen[key] < low || seen[key] > high)
        print key ": " seen[key] " after restore, " $3 " to " $4 " at backup time"
      delete seen[key]
    }
    END { for (key in seen) print "not in the backup: " key }' "$scratch" "$dir/counts.txt")
  if [ -n "$failures" ]; then
    echo "$failures" >&2
    die "$dir does not restore to what was backed up"
  fi
  log "verified $dir: $(grep -c '^pg ' "$dir/counts.txt") tables and $(awk '$2 == "nodes" { print $3 }' "$dir/counts.txt") graph nodes restore as backed up"
}

cmd_restore() {
  local given="${1:-}" confirm="${2:-}"
  [ -n "$given" ] || die "usage: $0 restore BACKUP --yes"
  local dir
  dir=$(resolve_backup "$given")
  [ "$confirm" = --yes ] || die "restore replaces the stack's database, graph and uploads with $dir; add --yes"
  find_engine yes
  local pg neo pg_user pg_db neo_password id service stopped=() volume
  pg=$(container_of postgres)
  neo=$(container_of neo4j)
  pg_user=$(env_of "$pg" POSTGRES_USER)
  pg_db=$(env_of "$pg" POSTGRES_DB)
  neo_password=$(env_of "$neo" NEO4J_AUTH)
  neo_password="${neo_password#neo4j/}"
  [ "$pg_db" = "$(manifest_value "$dir" postgres_db)" ] || die "the backup is of database $(manifest_value "$dir" postgres_db), the stack has $pg_db"

  # Everything that reads or writes the data stops; PostgreSQL and RabbitMQ stay up.
  # The frontend comes last in the list, so it starts again after the API.
  local frontend=()
  for id in $("$engine" ps -q --filter "label=com.docker.compose.project=$project"); do
    service=$("$engine" inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")
    case "$service" in
      postgres | rabbitmq) ;;
      frontend) frontend+=("$id") ;;
      *) stopped+=("$id") ;;
    esac
  done
  stopped+=(${frontend[@]+"${frontend[@]}"})
  log "restoring $dir into project $project; stopping ${#stopped[@]} containers"
  if [ ${#stopped[@]} -gt 0 ]; then
    restore_stopped="${stopped[*]}"
    "$engine" stop "${stopped[@]}" > /dev/null
  fi
  is_running "$pg" || { "$engine" start "$pg" > /dev/null; sleep 5; }

  "$engine" exec "$pg" psql -U "$pg_user" -d postgres -qX -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"$pg_db\" WITH (FORCE)" -c "CREATE DATABASE \"$pg_db\" OWNER \"$pg_user\""
  restore_postgres "$pg" "$pg_user" "$pg_db" "$dir"
  log "PostgreSQL restored"

  is_running "$neo" && "$engine" stop "$neo" > /dev/null
  load_neo4j "$neo" "$dir"
  log "Neo4j restored"

  for volume in "${file_volumes[@]}"; do
    [ -f "$dir/volume-$volume.tar.gz" ] || continue
    "$engine" volume inspect "${project}_$volume" > /dev/null 2>&1 || "$engine" volume create "${project}_$volume" > /dev/null
    "$engine" run --rm -i -v "${project}_$volume:/dst" --entrypoint sh "$(image_of "$pg")" -c \
      'find /dst -mindepth 1 -delete && tar -C /dst --numeric-owner -xzf -' < "$dir/volume-$volume.tar.gz"
  done
  log "uploaded files restored"

  "$engine" start "$neo" > /dev/null
  wait_for_neo4j "$neo" "$neo_password"
  for id in "${stopped[@]}"; do
    [ "$id" = "$neo" ] || "$engine" start "$id" > /dev/null
  done
  restore_stopped=""
  log "restored $dir; ${#stopped[@]} containers running again"
}

cmd_list() {
  local dir
  backup_dirs | while read -r dir; do
    echo "$(basename "$dir")  $(du -sh "$dir" | cut -f1)  revision $(manifest_value "$dir" alembic_revision)"
  done
}

case "${1:-}" in
  create)
    cmd_create
    echo "$created"
    ;;
  verify) cmd_verify "${2:-}" ;;
  nightly)
    cmd_create
    cmd_verify "$created"
    ;;
  restore) cmd_restore "${2:-}" "${3:-}" ;;
  list) cmd_list ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
