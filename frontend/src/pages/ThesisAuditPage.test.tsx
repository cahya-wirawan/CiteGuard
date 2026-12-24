import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, test } from "vitest";

import { createQueryClient } from "@/App";
import type { AuditRunListItem, ThesisAudit } from "@/lib/api";
import { ThesisAuditPage } from "@/pages/ThesisAuditPage";
import { installFakeApi, json, problem } from "@/test/fakeApi";

const PROJECT = {
  id: "0190a3c4-0000-7000-8000-000000000042",
  title: "Robust Retrieval for Low-Resource QA",
  created_at: "2026-11-02T09:30:00Z",
};
const THESIS = "0190a3c4-0000-7000-b000-000000000001";
const URL = `/api/v1/projects/${PROJECT.id}/thesis-audits/${THESIS}`;

const run = (n: number, fields: Partial<AuditRunListItem>): AuditRunListItem => ({
  id: `0190a3c4-0000-7000-a000-${String(n).padStart(12, "0")}`,
  project_id: PROJECT.id,
  status: "QUEUED",
  file_path: "thesis/main.tex",
  section_heading: null,
  bib_path: "references.bib",
  ablation_profile: "full",
  thesis_audit_id: THESIS,
  created_at: "2026-12-24T10:00:00Z",
  started_at: null,
  completed_at: null,
  claims_total: null,
  error: null,
  ...fields,
});

function thesis(fields: Partial<ThesisAudit> = {}): ThesisAudit {
  return {
    id: THESIS,
    project_id: PROJECT.id,
    main_path: "thesis/main.tex",
    bib_path: "references.bib",
    missing_files: ["thesis/chapters/appendix.tex"],
    created_at: "2026-12-24T10:00:00Z",
    status: "RUNNING",
    chapters: [
      {
        run: run(1, { status: "COMPLETED", claims_total: 0 }),
        statuses: {},
        patches: 0,
      },
      {
        run: run(2, { status: "COMPLETED", file_path: "thesis/chapters/intro.tex", claims_total: 3 }),
        statuses: { SUPPORTED: 2, CONTRADICTED: 1 },
        patches: 1,
      },
      { run: run(3, { file_path: "thesis/chapters/method.tex" }), statuses: {}, patches: null },
    ],
    totals: { claims: 3, statuses: { SUPPORTED: 2, CONTRADICTED: 1 }, patches: 1 },
    ...fields,
  };
}

function setup(answer: () => Response) {
  const fake = installFakeApi({ session: "valid", projects: [PROJECT] });
  fake.on(`GET ${URL}`, answer);
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[`/projects/${PROJECT.id}/thesis-audits/${THESIS}`]}>
        <Routes>
          <Route
            path="/projects/:projectId/thesis-audits/:thesisAuditId"
            element={<ThesisAuditPage pollMs={25} />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fake;
}

test("each file is listed in order with its counts, and the totals move on while it runs", async () => {
  let current = thesis();
  setup(() => json(200, current));

  const table = await screen.findByRole("table", { name: /files of the thesis/i });
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getByRole("link").textContent)).toEqual([
    "thesis/main.tex",
    "thesis/chapters/intro.tex",
    "thesis/chapters/method.tex",
  ]);
  expect(rows[0]).toHaveTextContent("(main file)");
  expect(within(rows[1]!).getByRole("link")).toHaveAttribute(
    "href",
    `/projects/${PROJECT.id}/audits/${run(2, {}).id}`,
  );
  expect(rows[1]).toHaveTextContent("1 contradicted");
  expect(rows[1]).toHaveTextContent("2 supported");
  expect(rows[2]).toHaveTextContent("Queued");
  expect(screen.getByText("2 of 3 files done")).toBeInTheDocument();
  expect(screen.getByText("thesis/chapters/appendix.tex")).toBeInTheDocument();

  current = thesis({
    status: "FAILED",
    chapters: [
      ...thesis().chapters.slice(0, 2),
      {
        run: run(3, {
          status: "FAILED",
          file_path: "thesis/chapters/method.tex",
          error: "No claims left this month",
        }),
        statuses: {},
        patches: null,
      },
    ],
  });
  expect(await screen.findByText("No claims left this month")).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText(/3 of 3 files done, 1 failed/)).toBeInTheDocument());
  expect(screen.getByText(/A failed file does not stop the others/)).toBeInTheDocument();
});

test("another project's thesis audit is not found", async () => {
  setup(() => problem(404, "thesis_audit_not_found", "No such thesis audit."));
  expect(await screen.findByRole("heading", { name: "Audit not found" })).toBeInTheDocument();
});
