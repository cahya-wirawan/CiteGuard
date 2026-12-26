"""Application tables in the `public` schema (TDD §6.1).

The migrations in `backend/alembic/versions` are the source of the database
schema. These models must describe the same tables: `alembic check` compares
the two, and `backend/tests/test_migrations.py` runs it.
"""

import uuid
from datetime import datetime
from typing import Any, Literal, get_args

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, TSVECTOR
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, UUIDv7TimestampMixin

# Output size of MODEL_EMBEDDING (baai/bge-m3). Changing it needs a migration
# and a re-embedding of the corpus (TDD §6.3).
EMBEDDING_DIMENSIONS = 1024

# Text search configuration of paper_chunks.content_tsv. Queries must use the
# same one, or the GIN index is not used.
TEXT_SEARCH_CONFIG = "english"


# The values of each enumerated text column. The CHECK constraints are built
# from them, so code typed with these aliases cannot write a value the
# database rejects.
AuthProvider = Literal["dev_local", "google"]
# A user's account (migration 0012, TDD §8): only `active` users may use the API.
UserStatus = Literal["pending", "active", "suspended"]
UserRole = Literal["user", "admin"]
# What usage_counters count (migration 0013): claims and papers per month, lookups per day.
UsageMetric = Literal["claims", "papers", "lookups"]
# What a model call was for, and which model tier answered it (usage_events, 0014).
UsageKind = Literal["extraction", "claim", "ingest_embedding", "graph_extraction"]
ModelTier = Literal["fast", "strong", "embedding"]
ContentType = Literal["tex", "md", "bib"]
IngestStatus = Literal["PENDING", "INDEXED", "FAILED"]
# A paper's knowledge graph, built after it is INDEXED (migration 0011).
GraphStatus = Literal["PENDING", "READY", "FAILED"]
AuditStatus = Literal["QUEUED", "RUNNING", "COMPLETED", "FAILED"]
# EntailmentStatus of TDD §3.3.
VerdictStatus = Literal["SUPPORTED", "PARTIALLY_SUPPORTED", "CONTRADICTED", "NOT_FOUND"]
ReviewState = Literal["PENDING", "ACCEPTED", "DISMISSED"]
MemoryType = Literal["ADVISOR_RULE", "SUPPRESSION", "STYLE_PREF"]


def _one_of(column: str, values: Any) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in get_args(values))})"


def _hnsw_cosine(name: str, column: str) -> Index:
    return Index(
        name,
        column,
        postgresql_using="hnsw",
        postgresql_ops={column: "vector_cosine_ops"},
    )


class User(UUIDv7TimestampMixin, Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint(_one_of("auth_provider", AuthProvider), name="auth_provider"),
        CheckConstraint(_one_of("status", UserStatus), name="status"),
        CheckConstraint(_one_of("role", UserRole), name="role"),
    )

    email: Mapped[str] = mapped_column(Text, unique=True)
    display_name: Mapped[str | None] = mapped_column(Text)
    auth_provider: Mapped[str] = mapped_column(Text)
    # Google OIDC `sub`. Empty for dev users.
    external_sub: Mapped[str | None] = mapped_column(Text, unique=True)
    # Argon2id hash. Empty for Google users.
    password_hash: Mapped[str | None] = mapped_column(Text)
    # `pending` until an admin activates an account made under SIGNUP_MODE=approval;
    # `suspended` by an admin. `admin` may run the administration commands.
    status: Mapped[str] = mapped_column(Text, server_default=text("'active'"))
    role: Mapped[str] = mapped_column(Text, server_default=text("'user'"))
    # The user's limits (migration 0013): `plans.name`, so a renamed plan follows.
    plan: Mapped[str] = mapped_column(
        ForeignKey("plans.name", onupdate="CASCADE"), server_default=text("'standard'")
    )
    # When the user last logged in or registered, and when a session of theirs was
    # last used: set by `app.auth.sessions` (migration 0016). Empty until then.
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


# Limit columns of `plans`; NULL means no limit.
PLAN_LIMITS = (
    "claims_per_month",
    "papers_per_month",
    "max_projects",
    "max_papers_per_project",
    "lookups_per_day",
)


class Plan(UUIDv7TimestampMixin, Base):
    """A set of usage limits (TDD §8, "Plans and limits"). Every user is on one."""

    __tablename__ = "plans"
    __table_args__ = (
        CheckConstraint(
            " AND ".join(f"({limit} IS NULL OR {limit} >= 0)" for limit in PLAN_LIMITS),
            name="limits",
        ),
        CheckConstraint("concurrent_audits >= 1", name="concurrent_audits"),
    )

    name: Mapped[str] = mapped_column(Text, unique=True)
    # Claims audited with a model call per calendar month (UTC); cache hits are free.
    claims_per_month: Mapped[int | None]
    # Papers uploaded or imported per month.
    papers_per_month: Mapped[int | None]
    max_projects: Mapped[int | None]
    max_papers_per_project: Mapped[int | None]
    # Cited-paper lookups per UTC day; they share OpenAlex's daily budget.
    lookups_per_day: Mapped[int | None]
    # Audits QUEUED or RUNNING at once, across the user's projects.
    concurrent_audits: Mapped[int] = mapped_column(server_default=text("1"))


class UsageCounter(UUIDv7TimestampMixin, Base):
    """What one user used of one metric in one period (`YYYY-MM` for claims and
    papers, `YYYY-MM-DD` for lookups, UTC). A new period is a new row."""

    __tablename__ = "usage_counters"
    __table_args__ = (
        UniqueConstraint("user_id", "metric", "period", name="uq_usage_counters_user_id"),
        CheckConstraint(_one_of("metric", UsageMetric), name="metric"),
        CheckConstraint("used >= 0", name="used"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    metric: Mapped[str] = mapped_column(Text)
    period: Mapped[str] = mapped_column(Text)
    used: Mapped[int] = mapped_column(server_default=text("0"))


class Project(UUIDv7TimestampMixin, Base):
    __tablename__ = "projects"

    owner_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(Text)
    lightrag_workspace: Mapped[str] = mapped_column(Text, unique=True)
    settings: Mapped[dict[str, Any]] = mapped_column(JSONB, server_default=text("'{}'::jsonb"))


class ProjectShare(UUIDv7TimestampMixin, Base):
    """Read access to a project for someone else, such as a supervisor (W4-01; TDD
    §8, "Supervisor access"). It names an email address, not an account: whoever
    holds an active account with that address can read the project and comment on
    its findings, now or once they have signed up. The owner removes the row to
    take the access back."""

    __tablename__ = "project_shares"
    __table_args__ = (UniqueConstraint("project_id", "email", name="uq_project_shares_project_id"),)

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    # Normalised as users.email is (`normalize_email`), so the two compare as text.
    email: Mapped[str] = mapped_column(Text, index=True)


class ThesisFile(UUIDv7TimestampMixin, Base):
    __tablename__ = "thesis_files"
    __table_args__ = (
        UniqueConstraint(
            "project_id", "relative_path", name="uq_thesis_files_project_id_relative_path"
        ),
        CheckConstraint(_one_of("content_type", ContentType), name="content_type"),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    relative_path: Mapped[str] = mapped_column(Text)
    file_sha256: Mapped[str] = mapped_column(Text)
    content_type: Mapped[str] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class Paper(UUIDv7TimestampMixin, Base):
    __tablename__ = "papers"
    __table_args__ = (
        UniqueConstraint("project_id", "cite_key", name="uq_papers_project_id_cite_key"),
        Index("ix_papers_project_id_doc_sha256", "project_id", "doc_sha256"),
        CheckConstraint(_one_of("ingest_status", IngestStatus), name="ingest_status"),
        CheckConstraint(_one_of("graph_status", GraphStatus), name="graph_status"),
        CheckConstraint(
            "doc_sha256 IS NOT NULL OR source_url IS NOT NULL", name="doc_sha256_or_source_url"
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    cite_key: Mapped[str] = mapped_column(Text)
    # Null only while a paper to download (`source_url`, W4-01) has no PDF yet.
    doc_sha256: Mapped[str | None] = mapped_column(Text)
    # Where the ingest worker downloads the PDF from, for a paper approved from a
    # chapter's bibliography; null for an uploaded PDF (migration 0010).
    source_url: Mapped[str | None] = mapped_column(Text)
    title: Mapped[str | None] = mapped_column(Text)
    pub_year: Mapped[int | None]
    doi: Mapped[str | None] = mapped_column(Text)
    ingest_status: Mapped[str] = mapped_column(Text, server_default=text("'PENDING'"))
    # Set with INDEXED (the PDF's pages) and FAILED (a short reason, migration 0009).
    page_count: Mapped[int | None]
    ingest_error: Mapped[str | None] = mapped_column(Text)
    # The knowledge graph is built after the chunks, so an INDEXED paper is
    # searchable while it is PENDING (migration 0011). READY once LightRAG and the
    # typed nodes are written; FAILED with `graph_error` after the last retry.
    graph_status: Mapped[str] = mapped_column(Text, server_default=text("'PENDING'"))
    graph_error: Mapped[str | None] = mapped_column(Text)


class PaperChunk(UUIDv7TimestampMixin, Base):
    __tablename__ = "paper_chunks"
    __table_args__ = (
        UniqueConstraint("paper_id", "chunk_index", name="uq_paper_chunks_paper_id_chunk_index"),
        CheckConstraint("page_number >= 1", name="page_number"),
        _hnsw_cosine("ix_paper_chunks_embedding_hnsw", "embedding"),
        Index("ix_paper_chunks_content_tsv", "content_tsv", postgresql_using="gin"),
    )

    paper_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("papers.id", ondelete="CASCADE"))
    page_number: Mapped[int]
    chunk_index: Mapped[int]
    content: Mapped[str] = mapped_column(Text)
    embedding: Mapped[list[float]] = mapped_column(Vector(EMBEDDING_DIMENSIONS))
    content_tsv: Mapped[str] = mapped_column(
        TSVECTOR,
        Computed(f"to_tsvector('{TEXT_SEARCH_CONFIG}'::regconfig, content)", persisted=True),
    )


class AuditRun(UUIDv7TimestampMixin, Base):
    __tablename__ = "audit_runs"
    __table_args__ = (CheckConstraint(_one_of("status", AuditStatus), name="status"),)

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    triggered_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    status: Mapped[str] = mapped_column(Text, server_default=text("'QUEUED'"))
    # What was asked for (`AuditChapterRequested`), kept so that the report can
    # say what it covers before the run has finished.
    file_path: Mapped[str] = mapped_column(Text)
    section_heading: Mapped[str | None] = mapped_column(Text)
    bib_path: Mapped[str | None] = mapped_column(Text)
    # No CHECK: the profiles are `citeguard_contracts.AblationProfile`, and adding
    # one must not need a migration (citeguard_contracts/ablation.py).
    ablation_profile: Mapped[str] = mapped_column(Text, server_default=text("'full'"))
    otel_trace_id: Mapped[str | None] = mapped_column(Text)
    metrics_summary: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # The whole-thesis audit this run is one chapter of (0015); None for a single run.
    thesis_audit_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("thesis_audits.id", ondelete="CASCADE"), index=True
    )


class ThesisAudit(UUIDv7TimestampMixin, Base):
    """A whole thesis audited at once (W4-01): one `audit_runs` row per file the
    main file includes, in document order (the runs' IDs sort that way)."""

    __tablename__ = "thesis_audits"

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    triggered_by: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    main_path: Mapped[str] = mapped_column(Text)
    bib_path: Mapped[str | None] = mapped_column(Text)
    # Files the main file includes that latex-mcp could not read.
    missing_files: Mapped[list[str]] = mapped_column(JSONB, server_default=text("'[]'::jsonb"))


class ClaimAudit(UUIDv7TimestampMixin, Base):
    __tablename__ = "claim_audits"
    __table_args__ = (
        CheckConstraint(
            _one_of("status", VerdictStatus),
            name="status",
        ),
        # The grounding rule of ClaimVerificationVerdict (TDD §3.3), kept in
        # the database as well: only NOT_FOUND may lack a source quote.
        CheckConstraint(
            "status = 'NOT_FOUND' OR exact_source_quote IS NOT NULL", name="grounded_quote"
        ),
        CheckConstraint("confidence >= 0 AND confidence <= 1", name="confidence"),
        CheckConstraint("line_start >= 1 AND line_end >= line_start", name="line_range"),
    )

    audit_run_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("audit_runs.id", ondelete="CASCADE"), index=True
    )
    claim_text: Mapped[str] = mapped_column(Text)
    claim_fingerprint: Mapped[str] = mapped_column(Text)
    cite_key: Mapped[str] = mapped_column(Text)
    line_start: Mapped[int]
    line_end: Mapped[int]
    status: Mapped[str] = mapped_column(Text)
    exact_source_quote: Mapped[str | None] = mapped_column(Text)
    page_number: Mapped[int | None]
    numeric_mismatch: Mapped[str | None] = mapped_column(Text)
    cache_hit: Mapped[bool] = mapped_column(server_default=text("false"))
    confidence: Mapped[float]
    verdict_payload: Mapped[dict[str, Any]] = mapped_column(JSONB)


class FindingComment(UUIDv7TimestampMixin, Base):
    """A note on one claim of a run, by the project's owner or a supervisor it is
    shared with (W4-01; TDD §8, "Supervisor access"). Plain text, never sent to a
    model."""

    __tablename__ = "finding_comments"
    __table_args__ = (CheckConstraint("char_length(body) BETWEEN 1 AND 4000", name="body_length"),)

    claim_audit_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("claim_audits.id", ondelete="CASCADE"), index=True
    )
    author_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    body: Mapped[str] = mapped_column(Text)


class AuditEvent(UUIDv7TimestampMixin, Base):
    """One progress event of a run (`citeguard_contracts.events`), stored before it
    is published: the record a late subscriber replays (W3-01), and where the
    worker finds the next `seq` of a run it did not start."""

    __tablename__ = "audit_events"
    __table_args__ = (
        UniqueConstraint("audit_run_id", "seq", name="uq_audit_events_audit_run_id_seq"),
        CheckConstraint("seq >= 0", name="seq"),
    )

    audit_run_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("audit_runs.id", ondelete="CASCADE"))
    seq: Mapped[int]
    event_type: Mapped[str] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB)


class RevisionPatch(UUIDv7TimestampMixin, Base):
    __tablename__ = "revision_patches"
    __table_args__ = (CheckConstraint(_one_of("review_state", ReviewState), name="review_state"),)

    claim_audit_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("claim_audits.id", ondelete="CASCADE"), index=True
    )
    unified_diff: Mapped[str] = mapped_column(Text)
    candidate_citations: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB, server_default=text("'[]'::jsonb")
    )
    review_state: Mapped[str] = mapped_column(Text, server_default=text("'PENDING'"))
    # Set when the author accepts or dismisses the patch, cleared when undone.
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class VerifiedClaimCache(UUIDv7TimestampMixin, Base):
    __tablename__ = "verified_claim_cache"
    __table_args__ = (
        UniqueConstraint(
            "project_id",
            "claim_fingerprint",
            name="uq_verified_claim_cache_project_id_claim_fingerprint",
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    claim_fingerprint: Mapped[str] = mapped_column(Text)
    # Soft link to papers.doc_sha256: no foreign key, the hash is part of the fingerprint.
    doc_sha256: Mapped[str] = mapped_column(Text)
    cached_verdict: Mapped[dict[str, Any]] = mapped_column(JSONB)
    verified_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )


class ExtractionCache(UUIDv7TimestampMixin, Base):
    """The claims `claim_extractor` found in one version of a chapter (W2-13),
    keyed by the hash of what the extractor reads and of the extractor itself
    (`app.audit.extraction_cache`). Only the latest entry per chapter and
    section is kept."""

    __tablename__ = "extraction_cache"
    __table_args__ = (
        UniqueConstraint(
            "project_id", "cache_key", name="uq_extraction_cache_project_id_cache_key"
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("projects.id", ondelete="CASCADE"))
    cache_key: Mapped[str] = mapped_column(Text)
    file_path: Mapped[str] = mapped_column(Text)
    section_heading: Mapped[str | None] = mapped_column(Text)
    extraction: Mapped[dict[str, Any]] = mapped_column(JSONB)


class AuthorMemory(UUIDv7TimestampMixin, Base):
    """Long-term memory of one author in one project (TDD §6.4). A `SUPPRESSION`
    is a remembered exception (W3-05): it names a claim by its fingerprint, the
    claim cache key, and is matched exactly, so it has no embedding. Advisor rules
    and style preferences are matched by similarity and need one."""

    __tablename__ = "author_memories"
    __table_args__ = (
        CheckConstraint(
            _one_of("memory_type", MemoryType),
            name="memory_type",
        ),
        CheckConstraint(
            "memory_type <> 'SUPPRESSION' OR claim_fingerprint IS NOT NULL",
            name="suppression_names_a_claim",
        ),
        CheckConstraint(
            "memory_type = 'SUPPRESSION' OR embedding IS NOT NULL",
            name="rule_has_embedding",
        ),
        _hnsw_cosine("ix_author_memories_embedding_hnsw", "embedding"),
        Index(
            "uq_author_memories_suppression",
            "project_id",
            "user_id",
            "claim_fingerprint",
            unique=True,
            postgresql_where=text("memory_type = 'SUPPRESSION'"),
        ),
    )

    project_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"))
    memory_type: Mapped[str] = mapped_column(Text)
    content: Mapped[str] = mapped_column(Text)
    embedding: Mapped[list[float] | None] = mapped_column(Vector(EMBEDDING_DIMENSIONS))
    claim_fingerprint: Mapped[str | None] = mapped_column(Text)
    claim_audit_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("claim_audits.id", ondelete="SET NULL")
    )


class RefreshToken(UUIDv7TimestampMixin, Base):
    """One issued refresh token (TDD §8). Only its SHA-256 is stored, so a database
    leak does not yield usable tokens. Refreshing revokes the row and issues a new one."""

    __tablename__ = "refresh_tokens"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    token_hash: Mapped[str] = mapped_column(Text, unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class UsageEvent(UUIDv7TimestampMixin, Base):
    """The tokens one audit run or paper used of one model tier for one kind of
    work (TDD §8, "Counting usage"). The record for operators: never read to
    enforce a limit. Attributed to the project's owner; a deleted project, run
    or paper leaves its rows with that reference empty."""

    __tablename__ = "usage_events"
    __table_args__ = (
        CheckConstraint(_one_of("kind", UsageKind), name="kind"),
        CheckConstraint(_one_of("tier", ModelTier), name="tier"),
        CheckConstraint(
            "calls >= 0 AND prompt_tokens >= 0 AND completion_tokens >= 0", name="counts"
        ),
        Index("ix_usage_events_user_id_created_at", "user_id", "created_at"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    project_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("projects.id", ondelete="SET NULL")
    )
    audit_run_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("audit_runs.id", ondelete="SET NULL")
    )
    paper_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("papers.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(Text)
    tier: Mapped[str] = mapped_column(Text)
    calls: Mapped[int]
    prompt_tokens: Mapped[int]
    completion_tokens: Mapped[int]
