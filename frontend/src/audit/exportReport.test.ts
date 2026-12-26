import { describe, expect, test } from "vitest";

import { md, outline, reportFileName, reportMarkdown } from "@/audit/exportReport";
import type { AuditReport } from "@/audit/report";
import fixture from "@/test/fixtures/audit-report.json";

const report = fixture as unknown as AuditReport;

describe("the report outline", () => {
  test("findings, remembered exceptions and supported claims, in document order", () => {
    const shape = outline(report);
    expect(shape.findings.map((c) => [c.line_start, c.cite_key])).toEqual([
      [8, "okafor2019"],
      [14, "marsh2022"],
    ]);
    expect(shape.remembered.map((c) => c.cite_key)).toEqual(["dubois2023"]);
    expect(shape.supported).toHaveLength(5);
    expect(shape.statuses).toEqual([
      { status: "CONTRADICTED", count: 1 },
      { status: "PARTIALLY_SUPPORTED", count: 1 },
      { status: "NOT_FOUND", count: 1 },
      { status: "SUPPORTED", count: 5 },
    ]);
    expect(shape.patches).toEqual({ PENDING: 1, ACCEPTED: 0, DISMISSED: 0 });
  });

  test("the file name comes from the chapter and the day", () => {
    expect(reportFileName(report, "md")).toBe("related-work-audit-2026-11-30.md");
  });
});

describe("Markdown", () => {
  const text = reportMarkdown(report, "Thesis");

  test("LaTeX and Markdown characters are shown as written", () => {
    expect(md("71.3\\% recall \\citep{a_b} | *x* [1]")).toBe("71.3\\\\% recall \\\\citep{a\\_b} \\| \\*x\\* \\[1\\]");
    expect(md("two\n  lines")).toBe("two lines");
  });

  test("the summary counts verdicts and fixes", () => {
    expect(text).toContain("# Citation audit of chapters/related-work.tex");
    expect(text).toContain("Project: Thesis  \nSection: Retrieval for Verification  \nAudited: 2026-11-30  \nClaims: 8");
    expect(text).toContain("| Contradicted | 1 |");
    expect(text).toContain(
      "2 findings, 1 of them in need of review because the verdict's quote was not found. Suggested fixes: 0 accepted, 0 dismissed, 1 not reviewed.",
    );
  });

  test("a finding has its claim, quote, reasoning and fix with the diff", () => {
    const marsh = report.claims.find((c) => c.cite_key === "marsh2022" && c.status === "CONTRADICTED")!;
    expect(text).toContain("### Lines 14–16: Contradicted (marsh2022)");
    expect(text).toContain(`**Source** (marsh2022, p. ${marsh.evidence_ref!.page_number}): “`);
    expect(text).toContain("**Suggested fix** (not reviewed):");
    expect(text).toContain(`\`\`\`diff\n${marsh.patch!.unified_diff!.replace(/\n$/, "")}\n\`\`\``);
  });

  test("an ungrounded verdict says why it needs review", () => {
    expect(text).toContain("### Line 8: Needs review (okafor2019)");
    expect(text).toMatch(/The verdict was partially supported, but its quote was not found verbatim in the paper/);
  });

  test("remembered exceptions and supported claims are listed", () => {
    expect(text).toContain("## Remembered exceptions");
    expect(text).toMatch(/- Line 44, dubois2023: .* \(Not found\)/);
    expect(text).toContain("## Supported claims");
    expect(text).toMatch(/\| 6 \| okafor2019 \| Citation auditing has a long history/);
  });

  test("a diff with backticks gets a longer fence", () => {
    const claim = report.claims.find((c) => c.patch?.unified_diff)!;
    const odd = {
      ...report,
      claims: [{ ...claim, patch: { ...claim.patch!, unified_diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-```\n+````\n" } }],
    };
    expect(reportMarkdown(odd)).toContain("`````diff\n--- a/x");
  });
});
