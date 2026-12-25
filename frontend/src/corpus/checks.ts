/* What deserves a second look about a cited paper, from its lookup (W4-01): the
   .bib entry compared with the scholarly record. Shown under the paper in the
   cited-papers table (`CitedPapers.tsx`); a paper with a `danger` check is never
   ticked by default. Nothing here calls the network or a model. */

import type { DiscoveredEntry, PaperLookup } from "@/lib/api";

export interface EntryCheck {
  /** `danger` for a reason not to cite the paper as it stands, `warning` for one to check it. */
  tone: "danger" | "warning";
  text: string;
  /** A page to open, such as the published version. */
  link?: { href: string; label: string };
}

/** arXiv's own DOIs (DataCite) name the preprint, not a published version. */
const ARXIV_DOI = /^10\.48550\//i;

/** Lower case, without accents, punctuation or LaTeX braces. */
export function plain(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** How many of the shorter title's words the other title has (0 to 1). */
export function titleOverlap(a: string, b: string): number {
  const words = (text: string) => new Set(plain(text).split(" ").filter((word) => word.length > 2));
  const left = words(a);
  const right = words(b);
  const smaller = left.size <= right.size ? left : right;
  const larger = smaller === left ? right : left;
  if (smaller.size === 0) return 1;
  let shared = 0;
  for (const word of smaller) if (larger.has(word)) shared += 1;
  return shared / smaller.size;
}

/** Below this overlap, an identifier leads to a different paper than the .bib's title. */
export const SAME_PAPER = 0.5;

const familyName = (name: string) => plain(name).split(" ").at(-1) ?? "";

/** Edits (insert, delete, substitute) between two short strings. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Family names in the .bib that look like a misspelling of one in the record. */
export function misspelledAuthors(bib: string[], record: string[]): { bib: string; record: string }[] {
  const known = new Map(record.map((name) => [familyName(name), name]));
  const found: { bib: string; record: string }[] = [];
  for (const name of bib) {
    const family = familyName(name);
    if (family.length < 4 || known.has(family)) continue;
    for (const [candidate, full] of known) {
      if (candidate.length >= 4 && editDistance(family, candidate) <= (family.length >= 8 ? 2 : 1)) {
        found.push({ bib: name, record: full });
        break;
      }
    }
  }
  return found;
}

export function entryChecks(entry: DiscoveredEntry, result: PaperLookup | null): EntryCheck[] {
  if (!result?.found) return [];
  const checks: EntryCheck[] = [];
  if (result.retracted) {
    checks.push({ tone: "danger", text: `Retracted. Cite ${entry.cite_key} only to discuss the retraction.` });
  }
  if (!entry.in_bib) return checks;
  const exact = result.match === "doi" || result.match === "arxiv";
  if (exact && entry.title && result.title && titleOverlap(entry.title, result.title) < SAME_PAPER) {
    const identifier = result.match === "doi" ? "DOI" : "arXiv ID";
    checks.push({
      tone: "danger",
      text: `The .bib's ${identifier} leads to a different paper: “${result.title}”.`,
    });
    // The rest would compare the .bib with another paper.
    return checks;
  }
  if (entry.year && result.year && entry.year !== result.year) {
    checks.push({ tone: "warning", text: `Year ${entry.year} in the .bib, ${result.year} in the scholarly record.` });
  }
  for (const name of misspelledAuthors(entry.authors, result.authors)) {
    checks.push({ tone: "warning", text: `Author “${name.bib}” in the .bib, “${name.record}” in the scholarly record.` });
  }
  const bibDoi = entry.doi && !ARXIV_DOI.test(entry.doi) ? entry.doi : null;
  if (!bibDoi && result.doi && !ARXIV_DOI.test(result.doi)) {
    checks.push({ tone: "warning", text: `The .bib has no DOI; the paper's is ${result.doi}.` });
  }
  const citesPreprint = Boolean(entry.arxiv_id || entry.doi) && !bibDoi;
  if (citesPreprint && result.published_venue) {
    checks.push({
      tone: "warning",
      text: `The .bib cites the preprint, which has since been published in ${result.published_venue}.`,
      ...(result.published_url && { link: { href: result.published_url, label: "the published version" } }),
    });
  }
  return checks;
}
