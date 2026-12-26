import { describe, expect, test } from "vitest";

import { acceptedPatchSet, editsOf, unifiedDiff } from "@/audit/patchset";
import type { AuditReport, ReportClaim } from "@/audit/report";
import fixture from "@/test/fixtures/audit-report.json";
import source from "@/test/fixtures/related-work.tex?raw";

const report = fixture as unknown as AuditReport;
const PATH = report.file_path;
const lines = source.replace(/\n$/, "").split("\n");
const recorded = report.claims.find((claim) => claim.patch?.unified_diff)!;

/** A claim with an accepted patch replacing line `n` (1-based) of the chapter. */
function accepted(n: number, replacement: string, fields: Partial<ReportClaim> = {}): ReportClaim {
  const edit = { start: n - 1, remove: [lines[n - 1]!], add: [replacement] };
  return {
    ...recorded,
    claim_id: `claim-${n}-${replacement.length}`,
    patch: { ...recorded.patch!, review_state: "ACCEPTED", unified_diff: unifiedDiff(PATH, lines, [edit]) },
    ...fields,
  };
}

/** The chapter with a combined diff applied, line by line, as `patch` would. */
function apply(text: string): string[] {
  const result = [...lines];
  for (const edit of [...editsOf(text)!].reverse()) result.splice(edit.start, edit.remove.length, ...edit.add);
  return result;
}

describe("reading a diff", () => {
  test("the recorded patch is one edit of line 15", () => {
    expect(editsOf(recorded.patch!.unified_diff!)).toEqual([
      { start: 14, remove: [lines[14]], add: [lines[14]!.replace("64.8", "62.4")] },
    ]);
  });

  test("text that is not a diff cannot be read", () => {
    expect(editsOf("not a diff")).toBeNull();
    expect(editsOf("@@ -1,1 +1,1 @@\n?odd line")).toBeNull();
  });
});

describe("the accepted patches as one file", () => {
  test("one patch gives back its own diff", () => {
    const claim = { ...recorded, patch: { ...recorded.patch!, review_state: "ACCEPTED" as const } };
    const set = acceptedPatchSet(PATH, source, [claim]);
    expect(set.text).toBe(recorded.patch!.unified_diff);
    expect(set.applied).toEqual([claim]);
  });

  test("patches a few lines apart share a hunk, and those far apart get their own", () => {
    const set = acceptedPatchSet(PATH, source, [accepted(15, "line fifteen"), accepted(18, "line eighteen"), accepted(40, "line forty")]);
    expect(set.skipped).toEqual([]);
    const headers = set.text!.split("\n").filter((line) => line.startsWith("@@"));
    expect(headers).toEqual(["@@ -12,10 +12,10 @@", "@@ -37,7 +37,7 @@"]);
    const patched = apply(set.text!);
    expect([patched[14], patched[17], patched[39]]).toEqual(["line fifteen", "line eighteen", "line forty"]);
  });

  test("new line numbers follow the lines an earlier hunk added", () => {
    const longer: ReportClaim = {
      ...recorded,
      claim_id: "two-lines",
      patch: {
        ...recorded.patch!,
        review_state: "ACCEPTED",
        unified_diff: unifiedDiff(PATH, lines, [{ start: 5, remove: [lines[5]!], add: ["first half", "second half"] }]),
      },
    };
    const set = acceptedPatchSet(PATH, source, [longer, accepted(40, "line forty")]);
    expect(set.text!.split("\n").filter((line) => line.startsWith("@@"))).toEqual(["@@ -3,7 +3,8 @@", "@@ -37,7 +38,7 @@"]);
  });

  test("a patch that overlaps an earlier one, or no longer matches the chapter, is left out", () => {
    const first = accepted(15, "line fifteen");
    const second = accepted(15, "another fifteen");
    const stale = accepted(21, "line twenty-one");
    const edited = source.replace(lines[20]!, "The author rewrote this line since.");
    const set = acceptedPatchSet(PATH, edited, [first, second, stale]);
    expect(set.applied).toEqual([first]);
    expect(set.skipped.map((skip) => [skip.claim.claim_id, skip.reason])).toEqual([
      [second.claim_id, "overlaps"],
      [stale.claim_id, "chapter-changed"],
    ]);
  });

  test("only accepted patches of this chapter count, and not a remembered claim's", () => {
    const pending = { ...accepted(15, "x"), patch: { ...accepted(15, "x").patch!, review_state: "PENDING" as const } };
    const remembered = accepted(18, "y", { suppressed_by: { memory_id: "m", remembered_at: "2026-12-01T00:00:00Z" } });
    const elsewhere = { ...accepted(20, "z"), patch: { ...accepted(20, "z").patch!, file_path: "chapters/other.tex" } };
    const set = acceptedPatchSet(PATH, source, [pending, remembered, elsewhere]);
    expect(set.text).toBeNull();
    expect(set.skipped.map((skip) => skip.reason)).toEqual(["other-file"]);
  });
});
