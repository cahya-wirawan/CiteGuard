/* An audit report to keep or send (W4-01): what the report page shows and prints,
   and the same content as Markdown. One outline feeds both, so they cannot
   disagree. Pure functions, tested without a browser. */

import { STATUS_LABEL, VARIANT_LABEL, variantOf, verdictVariant } from "@/audit/claims";
import type { AuditReport, EntailmentStatus, ReportClaim, ReviewState } from "@/audit/report";

/** Worst first, as the workbench orders a sentence's claims. */
export const STATUS_ORDER: EntailmentStatus[] = ["CONTRADICTED", "PARTIALLY_SUPPORTED", "NOT_FOUND", "SUPPORTED"];

export const REVIEW_LABEL: Record<ReviewState, string> = {
  PENDING: "not reviewed",
  ACCEPTED: "accepted",
  DISMISSED: "dismissed",
};

export interface ReportOutline {
  /** Claims raised for the author, in document order. */
  findings: ReportClaim[];
  /** Findings that matched one of the author's remembered exceptions. */
  remembered: ReportClaim[];
  supported: ReportClaim[];
  statuses: { status: EntailmentStatus; count: number }[];
  patches: Record<ReviewState, number>;
}

const byLine = (a: ReportClaim, b: ReportClaim) => a.line_start - b.line_start || a.cite_key.localeCompare(b.cite_key);

export function outline(report: AuditReport): ReportOutline {
  const claims = [...report.claims].sort(byLine);
  const findings = claims.filter((claim) => !["supported", "remembered"].includes(variantOf(claim)));
  const patches: Record<ReviewState, number> = { PENDING: 0, ACCEPTED: 0, DISMISSED: 0 };
  for (const claim of findings) if (claim.patch) patches[claim.patch.review_state] += 1;
  return {
    findings,
    remembered: claims.filter((claim) => variantOf(claim) === "remembered"),
    supported: claims.filter((claim) => variantOf(claim) === "supported"),
    statuses: STATUS_ORDER.map((status) => ({
      status,
      count: claims.filter((claim) => claim.status === status).length,
    })).filter((row) => row.count > 0),
    patches,
  };
}

/** The label a finding is shown with: an ungrounded verdict needs review. */
export const findingLabel = (claim: ReportClaim): string => VARIANT_LABEL[variantOf(claim)];

export const lines = (claim: ReportClaim) =>
  claim.line_start === claim.line_end ? `Line ${claim.line_start}` : `Lines ${claim.line_start}–${claim.line_end}`;

export const sourceOf = (claim: ReportClaim) =>
  claim.evidence_ref ? `${claim.evidence_ref.cite_key}, p. ${claim.evidence_ref.page_number}` : claim.cite_key;

export const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);

/** e.g. related-work-audit-2026-11-30.md */
export function reportFileName(report: AuditReport, extension: string): string {
  const stem = report.file_path.split("/").pop()?.replace(/\.[^.]+$/, "") || "chapter";
  return `${stem}-audit-${day(report.created_at)}.${extension}`;
}

/** Text that Markdown shows as written: LaTeX keeps its backslashes and braces. */
export function md(text: string): string {
  return text.replace(/[\\`*_[\]<>|#~]/g, (char) => `\\${char}`).replace(/\s*\n\s*/g, " ");
}

/** A fenced block long enough for any backticks inside it. */
function fence(text: string, info = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}${info}\n${text.replace(/\n$/, "")}\n${ticks}`;
}

function findingMarkdown(claim: ReportClaim): string[] {
  const out = [`### ${lines(claim)}: ${findingLabel(claim)} (${md(claim.cite_key)})`, "", `> ${md(claim.claim_text)}`, ""];
  if (claim.ungrounded) {
    out.push(
      `The verdict was ${STATUS_LABEL[claim.status].toLowerCase()}, but its quote was not found verbatim in the paper${
        claim.ungrounded_reason ? `: ${md(claim.ungrounded_reason)}` : ""
      }. Check it by hand.`,
      "",
    );
  }
  if (claim.exact_source_quote) out.push(`**Source** (${md(sourceOf(claim))}): “${md(claim.exact_source_quote)}”`, "");
  if (claim.numeric_mismatch) out.push(`**Numbers:** ${md(claim.numeric_mismatch)}`, "");
  if (claim.graph_conflict_detected) out.push("**Knowledge graph:** another paper in the corpus reports a different value.", "");
  if (claim.reasoning) out.push(`**Why:** ${md(claim.reasoning)}`, "");
  const patch = claim.patch;
  if (patch) {
    out.push(`**Suggested fix** (${REVIEW_LABEL[patch.review_state]}): ${md(patch.rationale)}`, "");
    if (patch.unified_diff) out.push(fence(patch.unified_diff, "diff"), "");
    for (const candidate of patch.candidate_citations) {
      const id = candidate.doi ? `doi:${candidate.doi}` : candidate.arxiv_id ? `arXiv:${candidate.arxiv_id}` : null;
      out.push(
        `- Could cite: ${md(candidate.title)}${candidate.year ? ` (${candidate.year})` : ""}${id ? `, ${md(id)}` : ""}`,
      );
    }
    if (patch.candidate_citations.length) out.push("");
  }
  return out;
}

export function reportMarkdown(report: AuditReport, projectTitle?: string): string {
  const shape = outline(report);
  const out = [`# Citation audit of ${md(report.file_path)}`, ""];
  const about = [
    projectTitle ? `Project: ${md(projectTitle)}` : null,
    report.section_heading ? `Section: ${md(report.section_heading)}` : null,
    `Audited: ${day(report.completed_at ?? report.created_at)}`,
    `Claims: ${report.claims.length}`,
  ].filter(Boolean);
  out.push(about.join("  \n"), "");
  out.push("## Summary", "", "| Verdict | Claims |", "| --- | ---: |");
  for (const row of shape.statuses) out.push(`| ${STATUS_LABEL[row.status]} | ${row.count} |`);
  const ungrounded = report.claims.filter((claim) => claim.ungrounded && !claim.suppressed_by).length;
  out.push("");
  out.push(
    `${shape.findings.length} ${shape.findings.length === 1 ? "finding" : "findings"}` +
      (ungrounded ? `, ${ungrounded} of them in need of review because the verdict's quote was not found` : "") +
      `. Suggested fixes: ${shape.patches.ACCEPTED} accepted, ${shape.patches.DISMISSED} dismissed, ${shape.patches.PENDING} not reviewed.`,
    "",
  );
  out.push("## Findings", "");
  if (shape.findings.length === 0) out.push("No findings.", "");
  for (const claim of shape.findings) out.push(...findingMarkdown(claim));
  if (shape.remembered.length) {
    out.push("## Remembered exceptions", "", "Findings the author has marked as exceptions; they are not raised.", "");
    for (const claim of shape.remembered) {
      out.push(`- ${lines(claim)}, ${md(claim.cite_key)}: ${md(claim.claim_text)} (${VARIANT_LABEL[verdictVariant(claim)]})`);
    }
    out.push("");
  }
  if (shape.supported.length) {
    out.push("## Supported claims", "", "| Line | Cite key | Claim |", "| ---: | --- | --- |");
    for (const claim of shape.supported) out.push(`| ${claim.line_start} | ${md(claim.cite_key)} | ${md(claim.claim_text)} |`);
    out.push("");
  }
  out.push("---", "", "Made by CiteGuard. Every verdict other than “not found” quotes the paper verbatim; check each finding before you change the thesis.", "");
  return out.join("\n");
}
