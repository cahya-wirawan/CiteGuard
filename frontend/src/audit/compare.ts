/* Two runs of one chapter compared (W4-01): which findings are new, which were
   fixed, and which are still open. A finding is a claim shown as anything but
   supported or remembered (`variantOf`). Claims are matched by their text and
   cite key, not by line, because an edit above a sentence moves it; the claim
   text comes from latex-mcp's parsed sentence, so an unchanged sentence gives
   the same text in both runs. Pure functions, tested without a browser. */

import { variantOf } from "@/audit/claims";
import type { AuditReport, ReportClaim } from "@/audit/report";

export const isFinding = (claim: ReportClaim) => {
  const variant = variantOf(claim);
  return variant !== "supported" && variant !== "remembered";
};

/** The same claim in both runs: its text without case or spacing differences, and the key. */
export const claimKey = (claim: ReportClaim) =>
  `${claim.claim_text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()}\u0000${claim.cite_key}`;

/** Why a finding is no longer raised in the later run. */
export type FixedReason = "supported" | "remembered" | "rewritten";

export interface FixedFinding {
  earlier: ReportClaim;
  /** The claim in the later run, unless its sentence was rewritten or removed. */
  later: ReportClaim | null;
  reason: FixedReason;
}

export interface NewFinding {
  later: ReportClaim;
  /** The claim in the earlier run, where it was supported or remembered; null for a new sentence. */
  earlier: ReportClaim | null;
}

export interface OpenFinding {
  earlier: ReportClaim;
  later: ReportClaim;
  /** The variant changed, for example from contradicted to partially supported. */
  changed: boolean;
}

export interface RunComparison {
  fixed: FixedFinding[];
  new: NewFinding[];
  open: OpenFinding[];
  /** Claims found in both runs, findings or not. */
  matched: number;
}

/** Pairs each later claim with an earlier one of the same key, in document order,
 * so a sentence that cites the same paper for two claims pairs them in turn. */
function pair(earlier: ReportClaim[], later: ReportClaim[]): Map<ReportClaim, ReportClaim> {
  const waiting = new Map<string, ReportClaim[]>();
  for (const claim of earlier) {
    const key = claimKey(claim);
    waiting.set(key, [...(waiting.get(key) ?? []), claim]);
  }
  const pairs = new Map<ReportClaim, ReportClaim>();
  for (const claim of later) {
    const match = waiting.get(claimKey(claim))?.shift();
    if (match) pairs.set(claim, match);
  }
  return pairs;
}

export function compareRuns(earlier: AuditReport, later: AuditReport): RunComparison {
  const laterToEarlier = pair(earlier.claims, later.claims);
  const earlierToLater = new Map([...laterToEarlier].map(([l, e]) => [e, l]));
  const fixed: FixedFinding[] = [];
  const open: OpenFinding[] = [];
  for (const claim of earlier.claims) {
    if (!isFinding(claim)) continue;
    const next = earlierToLater.get(claim) ?? null;
    if (next === null) fixed.push({ earlier: claim, later: null, reason: "rewritten" });
    else if (isFinding(next)) open.push({ earlier: claim, later: next, changed: variantOf(claim) !== variantOf(next) });
    else fixed.push({ earlier: claim, later: next, reason: variantOf(next) === "remembered" ? "remembered" : "supported" });
  }
  const added: NewFinding[] = [];
  for (const claim of later.claims) {
    if (!isFinding(claim)) continue;
    const before = laterToEarlier.get(claim) ?? null;
    if (before === null || !isFinding(before)) added.push({ later: claim, earlier: before });
  }
  return { fixed, new: added, open, matched: laterToEarlier.size };
}

/** Earlier first, by when each run was created. */
export function inOrder(a: AuditReport, b: AuditReport): [AuditReport, AuditReport] {
  return Date.parse(a.created_at) <= Date.parse(b.created_at) ? [a, b] : [b, a];
}
