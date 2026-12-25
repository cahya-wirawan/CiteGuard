import { describe, expect, test } from "vitest";

import { editDistance, entryChecks, misspelledAuthors, plain, titleOverlap } from "@/corpus/checks";
import type { DiscoveredEntry, PaperLookup } from "@/lib/api";

const entry = (fields: Partial<DiscoveredEntry> = {}): DiscoveredEntry => ({
  cite_key: "lindqvist2021",
  in_bib: true,
  in_corpus: false,
  title: "Dense Retrieval for Claim Verification",
  authors: ["Erik Lindqvist", "Ana Petrović"],
  year: 2021,
  doi: "10.1234/jcs.2021.007",
  arxiv_id: null,
  ...fields,
});

const found = (fields: Partial<PaperLookup> = {}): PaperLookup => ({
  found: true,
  match: "doi",
  title: "Dense retrieval for claim verification",
  authors: ["Erik Lindqvist", "Ana Petrovic"],
  year: 2021,
  doi: "10.1234/jcs.2021.007",
  arxiv_id: null,
  pdf_url: null,
  pdf_source: null,
  retracted: false,
  published_venue: "Journal of Claim Studies",
  published_url: "https://claims.example/7",
  ...fields,
});

const texts = (e: DiscoveredEntry, r: PaperLookup | null) => entryChecks(e, r).map((check) => check.text);

describe("the helpers", () => {
  test("text is compared without case, accents or punctuation", () => {
    expect(plain("Petrović, {Ana}!")).toBe("petrovic ana");
  });

  test("title overlap counts the shorter title's words", () => {
    expect(titleOverlap("Dense Retrieval for Claim Verification", "Dense retrieval for claim verification: a study")).toBe(1);
    expect(titleOverlap("Dense Retrieval for Claim Verification", "Graph Neural Networks in Chemistry")).toBe(0);
  });

  test("edit distance", () => {
    expect(editDistance("vaswani", "vasvani")).toBe(1);
    expect(editDistance("lindqvist", "lindquist")).toBe(1);
    expect(editDistance("petrovic", "petrovich")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
  });

  test("only near misses count as misspelled authors", () => {
    expect(misspelledAuthors(["Ashish Vasvani", "Noam Shazeer"], ["Ashish Vaswani", "Noam Shazeer"])).toEqual([
      { bib: "Ashish Vasvani", record: "Ashish Vaswani" },
    ]);
    // A different person, and short names that differ by one letter, are not.
    expect(misspelledAuthors(["Jane Smith", "Li Wu"], ["Jane Brown", "Li Wo"])).toEqual([]);
  });
});

describe("entry checks", () => {
  test("an entry that agrees with the record has nothing to check", () => {
    expect(texts(entry(), found())).toEqual([]);
  });

  test("nothing is said without a lookup result", () => {
    expect(texts(entry(), null)).toEqual([]);
    expect(texts(entry(), found({ found: false }))).toEqual([]);
  });

  test("a retracted paper is a danger", () => {
    const checks = entryChecks(entry(), found({ retracted: true }));
    expect(checks).toEqual([
      { tone: "danger", text: "Retracted. Cite lindqvist2021 only to discuss the retraction." },
    ]);
  });

  test("an identifier that leads to another paper is a danger, and nothing else is compared", () => {
    const checks = entryChecks(entry({ year: 2019 }), found({ title: "Graph Neural Networks in Chemistry", year: 2023 }));
    expect(checks).toEqual([
      { tone: "danger", text: "The .bib's DOI leads to a different paper: “Graph Neural Networks in Chemistry”." },
    ]);
    expect(texts(entry({ arxiv_id: "2105.01234" }), found({ match: "arxiv", title: "Something Else Entirely" }))).toEqual([
      "The .bib's arXiv ID leads to a different paper: “Something Else Entirely”.",
    ]);
    // A title match found the paper by its title, so there is nothing to contradict.
    expect(texts(entry(), found({ match: "title", title: "Other Words Altogether" }))).toEqual([]);
  });

  test("year, author names and a missing DOI are warnings", () => {
    const checks = entryChecks(
      entry({ year: 2020, authors: ["Erik Lindquist"], doi: null }),
      found({ authors: ["Erik Lindqvist"], published_venue: null }),
    );
    expect(checks.map((check) => check.tone)).toEqual(["warning", "warning", "warning"]);
    expect(checks.map((check) => check.text)).toEqual([
      "Year 2020 in the .bib, 2021 in the scholarly record.",
      "Author “Erik Lindquist” in the .bib, “Erik Lindqvist” in the scholarly record.",
      "The .bib has no DOI; the paper's is 10.1234/jcs.2021.007.",
    ]);
  });

  test("a preprint since published points to the published version", () => {
    const preprint = entry({ doi: null, arxiv_id: "2105.01234" });
    const record = found({ match: "arxiv", doi: "10.48550/arxiv.2105.01234" });
    expect(entryChecks(preprint, record)).toEqual([
      {
        tone: "warning",
        text: "The .bib cites the preprint, which has since been published in Journal of Claim Studies.",
        link: { href: "https://claims.example/7", label: "the published version" },
      },
    ]);
    // arXiv's own DOI is the preprint's, so citing it is citing the preprint.
    expect(texts(entry({ doi: "10.48550/arXiv.2105.01234" }), record)).toEqual([
      "The .bib cites the preprint, which has since been published in Journal of Claim Studies.",
    ]);
    // An entry with the published DOI cites the published version.
    expect(texts(entry({ arxiv_id: "2105.01234" }), record)).toEqual([]);
  });

  test("an entry missing from the .bib is only checked for a retraction", () => {
    const bare = entry({ in_bib: false, title: null, authors: [], year: null, doi: null });
    expect(texts(bare, found({ retracted: true, year: 1998 }))).toEqual([
      "Retracted. Cite lindqvist2021 only to discuss the retraction.",
    ]);
  });
});
