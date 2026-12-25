/* What deserves a second look about a cited paper, from its lookup (W4-01):
   a paper OpenAlex marks retracted. Shown under the paper in the cited-papers
   table (`CitedPapers.tsx`); a retracted paper is never ticked by default. */

import type { DiscoveredEntry, PaperLookup } from "@/lib/api";

export interface EntryCheck {
  /** `danger` for a reason not to cite the paper, `warning` for one to check it. */
  tone: "danger" | "warning";
  text: string;
}

export function entryChecks(entry: DiscoveredEntry, result: PaperLookup | null): EntryCheck[] {
  if (!result?.found) return [];
  const checks: EntryCheck[] = [];
  if (result.retracted) {
    checks.push({
      tone: "danger",
      text: `Retracted. Cite ${entry.cite_key} only to discuss the retraction.`,
    });
  }
  return checks;
}
