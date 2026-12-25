import { describe, expect, test } from "vitest";

import { claimKey, compareRuns, inOrder, isFinding } from "@/audit/compare";
import type { AuditReport, ReportClaim } from "@/audit/report";
import recorded from "@/test/fixtures/audit-report.json";

const earlier = recorded as unknown as AuditReport;

/** The claim of the recorded run on `line` citing `key`. */
const claim = (line: number, key: string) => {
  const found = earlier.claims.find((c) => c.line_start === line && c.cite_key === key);
  if (!found) throw new Error(`no claim on line ${line} citing ${key}`);
  return found;
};

/** A later run of the same chapter: every claim moved down `shift` lines, then `edit` applied. */
function laterRun(edit: (claims: ReportClaim[]) => ReportClaim[], shift = 3): AuditReport {
  const claims = earlier.claims.map((c) => ({
    ...c,
    claim_id: `${c.claim_id}-later`,
    line_start: c.line_start + shift,
    line_end: c.line_end + shift,
  }));
  return { ...earlier, run_id: "later-run", created_at: "2026-12-01T10:00:00Z", claims: edit(claims) };
}

const replace = (claims: ReportClaim[], line: number, key: string, fields: Partial<ReportClaim>) =>
  claims.map((c) => (c.line_start === line && c.cite_key === key ? { ...c, ...fields } : c));

describe("comparing two runs of a chapter", () => {
  test("the recorded run has two findings; the remembered one is not raised", () => {
    expect(earlier.claims.filter(isFinding).map((c) => [c.line_start, c.cite_key])).toEqual([
      [8, "okafor2019"],
      [14, "marsh2022"],
    ]);
  });

  test("the same run moved down a few lines has nothing new or fixed", () => {
    const result = compareRuns(earlier, laterRun((claims) => claims));
    expect(result.new).toEqual([]);
    expect(result.fixed).toEqual([]);
    expect(result.open.map((o) => [o.earlier.line_start, o.later.line_start, o.changed])).toEqual([
      [8, 11, false],
      [14, 17, false],
    ]);
    expect(result.matched).toBe(earlier.claims.length);
  });

  test("a finding is fixed when it is now supported, remembered, or its sentence was rewritten", () => {
    const later = laterRun((claims) => {
      let next = replace(claims, 11, "okafor2019", { status: "SUPPORTED", ungrounded: false });
      next = replace(next, 17, "marsh2022", { claim_text: "Dense retrievers reach about 70% recall." });
      return next;
    });
    const result = compareRuns(earlier, later);
    expect(result.fixed.map((f) => [f.earlier.cite_key, f.reason, f.later?.line_start ?? null])).toEqual([
      ["okafor2019", "supported", 11],
      ["marsh2022", "rewritten", null],
    ]);
    // The rewritten sentence is a new claim, and it is still a finding.
    expect(result.new.map((n) => [n.later.line_start, n.later.cite_key, n.earlier])).toEqual([[17, "marsh2022", null]]);
    expect(result.open).toEqual([]);

    const remembered = laterRun((claims) =>
      replace(claims, 17, "marsh2022", { suppressed_by: claim(44, "dubois2023").suppressed_by }),
    );
    expect(compareRuns(earlier, remembered).fixed.map((f) => [f.earlier.cite_key, f.reason])).toEqual([
      ["marsh2022", "remembered"],
    ]);
  });

  test("a claim that was supported and is now a finding is new, with its earlier verdict", () => {
    const later = laterRun((claims) => replace(claims, 25, "novak2020", { status: "CONTRADICTED" }));
    const result = compareRuns(earlier, later);
    expect(result.new.map((n) => [n.later.line_start, n.earlier?.status])).toEqual([[25, "SUPPORTED"]]);
  });

  test("a finding whose verdict changed is still open, and marked as changed", () => {
    const later = laterRun((claims) => replace(claims, 17, "marsh2022", { status: "PARTIALLY_SUPPORTED" }));
    const open = compareRuns(earlier, later).open.find((o) => o.later.cite_key === "marsh2022");
    expect(open?.changed).toBe(true);
  });

  test("claims match by text and key without case or spacing differences", () => {
    const original = claim(14, "marsh2022");
    expect(claimKey({ ...original, claim_text: `  ${original.claim_text.toUpperCase().replace(/ /g, "\n")} ` })).toBe(
      claimKey(original),
    );
    expect(claimKey({ ...original, cite_key: "lindqvist2021" })).not.toBe(claimKey(original));
  });

  test("two claims with the same text and key pair in document order", () => {
    const twice = { ...earlier, claims: [claim(14, "marsh2022"), { ...claim(14, "marsh2022"), line_start: 30, line_end: 30 }] };
    const later = {
      ...twice,
      created_at: "2026-12-02T00:00:00Z",
      claims: [{ ...twice.claims[0]!, status: "SUPPORTED" as const }, twice.claims[1]!],
    };
    const result = compareRuns(twice, later);
    expect(result.fixed.map((f) => f.earlier.line_start)).toEqual([14]);
    expect(result.open.map((o) => o.earlier.line_start)).toEqual([30]);
  });

  test("runs are put in the order they were made", () => {
    const later = laterRun((claims) => claims);
    expect(inOrder(later, earlier)).toEqual([earlier, later]);
    expect(inOrder(earlier, later)).toEqual([earlier, later]);
  });
});
