/* The accepted patches of a run as one `.patch` file (W4-01).

   Each patch is a unified diff of the claim's own lines, made against the chapter
   as it was audited, with its own context lines. Joined as they are, two patches
   a few lines apart would give overlapping hunks with stale line numbers. So each
   diff is read back into edits (old lines replaced by new ones), every edit is
   checked against the chapter's current text, and one diff is written from the
   edits that apply: hunks with three lines of context, merged when they touch,
   applicable with `git apply` or `patch -p1` from the project's root. A patch
   whose edits overlap an earlier one's, or whose old lines are no longer in the
   chapter, is left out and listed, so it can be applied by hand. Pure functions;
   CiteGuard never writes the thesis. */

import type { ReportClaim } from "@/audit/report";

/** Lines from `start` (0-based, in the original) to `start + remove.length` replaced by `add`. */
export interface Edit {
  start: number;
  remove: string[];
  add: string[];
}

export type SkipReason = "overlaps" | "chapter-changed" | "other-file" | "unreadable";

export interface PatchSet {
  /** The combined diff, or null when no accepted patch applies. */
  text: string | null;
  applied: ReportClaim[];
  skipped: { claim: ReportClaim; reason: SkipReason }[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
export const CONTEXT = 3;

/** The edits of one unified diff, or null if it cannot be read. */
export function editsOf(diff: string): Edit[] | null {
  const lines = diff.replace(/\n$/, "").split("\n");
  const edits: Edit[] = [];
  let old = -1;
  let current: Edit | null = null;
  const close = () => {
    if (current && (current.remove.length || current.add.length)) edits.push(current);
    current = null;
  };
  for (const line of lines) {
    const header = HUNK.exec(line);
    if (header) {
      close();
      old = Number(header[1]) - (header[2] === "0" ? 0 : 1);
      continue;
    }
    if (old < 0 || line.startsWith("\\")) continue; // file headers, "\ No newline at end of file"
    const kind = line[0] ?? " ";
    const text = line.slice(1);
    if (kind === " ") {
      close();
      old += 1;
    } else if (kind === "-") {
      current ??= { start: old, remove: [], add: [] };
      if (current.add.length) {
        // A removal after an addition starts a new edit at the same place.
        close();
        current = { start: old, remove: [], add: [] };
      }
      current.remove.push(text);
      old += 1;
    } else if (kind === "+") {
      current ??= { start: old, remove: [], add: [] };
      current.add.push(text);
    } else {
      return null;
    }
  }
  close();
  return old < 0 ? null : edits;
}

const end = (edit: Edit) => edit.start + edit.remove.length;

/** Two edits change the same lines, or start at the same place (their order would be a guess). */
const overlap = (a: Edit, b: Edit) => (a.start < end(b) && b.start < end(a)) || a.start === b.start;

const matches = (source: string[], edit: Edit) =>
  edit.remove.every((line, i) => source[edit.start + i] === line) && end(edit) <= source.length;

/** One unified diff of `source` with `edits` applied (sorted, not overlapping). */
export function unifiedDiff(path: string, source: string[], edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const out = [`--- a/${path}`, `+++ b/${path}`];
  let shift = 0; // new line number minus old line number before the current hunk
  let i = 0;
  while (i < sorted.length) {
    // Edits whose context would touch go in one hunk.
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1]!.start - end(sorted[j]!) <= 2 * CONTEXT) j += 1;
    const first = sorted[i]!;
    const last = sorted[j]!;
    const from = Math.max(0, first.start - CONTEXT);
    const to = Math.min(source.length, end(last) + CONTEXT);
    const body: string[] = [];
    let line = from;
    let added = 0;
    let removed = 0;
    for (let k = i; k <= j; k += 1) {
      const edit = sorted[k]!;
      for (; line < edit.start; line += 1) body.push(` ${source[line]}`);
      for (const text of edit.remove) body.push(`-${text}`);
      for (const text of edit.add) body.push(`+${text}`);
      line = end(edit);
      added += edit.add.length;
      removed += edit.remove.length;
    }
    for (; line < to; line += 1) body.push(` ${source[line]}`);
    const oldCount = to - from;
    const newCount = oldCount - removed + added;
    const oldStart = oldCount === 0 ? from : from + 1;
    const newStart = newCount === 0 ? from + shift : from + shift + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
    shift += added - removed;
    i = j + 1;
  }
  return `${out.join("\n")}\n`;
}

/** The accepted patches of `claims` on `path`, combined against the chapter's current text. */
export function acceptedPatchSet(path: string, source: string, claims: ReportClaim[]): PatchSet {
  const lines = source.replace(/\n$/, "").split("\n");
  const accepted = claims.filter(
    (claim) => claim.patch?.review_state === "ACCEPTED" && claim.patch.unified_diff && !claim.suppressed_by,
  );
  const kept: Edit[] = [];
  const applied: ReportClaim[] = [];
  const skipped: PatchSet["skipped"] = [];
  for (const claim of accepted) {
    const patch = claim.patch!;
    if (patch.file_path !== path) {
      skipped.push({ claim, reason: "other-file" });
      continue;
    }
    const edits = editsOf(patch.unified_diff!);
    if (edits === null || edits.length === 0) skipped.push({ claim, reason: "unreadable" });
    else if (!edits.every((edit) => matches(lines, edit))) skipped.push({ claim, reason: "chapter-changed" });
    else if (edits.some((edit) => kept.some((other) => overlap(edit, other)))) skipped.push({ claim, reason: "overlaps" });
    else {
      kept.push(...edits);
      applied.push(claim);
    }
  }
  return { text: kept.length ? unifiedDiff(path, lines, kept) : null, applied, skipped };
}

export const SKIP_TEXT: Record<SkipReason, string> = {
  overlaps: "it changes lines another accepted patch changes",
  "chapter-changed": "the chapter has changed since the audit",
  "other-file": "it is for another file",
  unreadable: "its diff could not be read",
};
