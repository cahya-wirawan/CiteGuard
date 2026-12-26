import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { expect, test } from "vitest";

import type { AuditReport, ReportClaim } from "@/audit/report";
import { createQueryClient } from "@/App";
import type { AuditRunListItem } from "@/lib/api";
import CompareRunsPage from "@/pages/CompareRunsPage";
import { installFakeApi, json } from "@/test/fakeApi";
import fixture from "@/test/fixtures/audit-report.json";

const recorded = fixture as unknown as AuditReport;
const PROJECT = { id: recorded.project_id, title: "Thesis", created_at: "2026-11-30T09:00:00Z" };

/** The recorded run, then a later one where the contradiction was fixed and a supported claim broke. */
const EARLIER = recorded;
const LATER: AuditReport = {
  ...recorded,
  run_id: "0196f000-0000-7000-8000-00000000later",
  created_at: "2026-12-02T10:00:00Z",
  claims: recorded.claims.map(
    (claim): ReportClaim => ({
      ...claim,
      claim_id: `${claim.claim_id.slice(0, -5)}later`,
      line_start: claim.line_start + 2,
      line_end: claim.line_end + 2,
      ...(claim.cite_key === "marsh2022" && { status: "SUPPORTED" as const }),
      ...(claim.line_start === 22 && { status: "CONTRADICTED" as const }),
    }),
  ),
};
/** An older run, which only the select offers. */
const OLDEST: AuditReport = { ...recorded, run_id: "0196f000-0000-7000-8000-0000000oldest", created_at: "2026-11-01T08:00:00Z" };

const item = (report: AuditReport, fields: Partial<AuditRunListItem> = {}): AuditRunListItem => ({
  id: report.run_id,
  project_id: report.project_id,
  status: "COMPLETED",
  file_path: report.file_path,
  section_heading: report.section_heading,
  bib_path: null,
  ablation_profile: "full",
  thesis_audit_id: null,
  created_at: report.created_at,
  started_at: report.created_at,
  completed_at: report.created_at,
  claims_total: report.claims.length,
  error: null,
  ...fields,
});

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname + location.search}</p>;
}

function setup(runs: AuditRunListItem[], start = `/projects/${PROJECT.id}/audits/${LATER.run_id}/compare`) {
  const fake = installFakeApi({ session: "valid", projects: [PROJECT] });
  for (const report of [EARLIER, LATER, OLDEST]) {
    fake.on(`GET /api/v1/audits/${report.run_id}/report`, () => json(200, report));
  }
  fake.on(`GET /api/v1/projects/${PROJECT.id}/audits`, () => json(200, { items: runs }));
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[start]}>
        <Routes>
          <Route path="/projects/:projectId/audits/:runId/compare" element={<CompareRunsPage />} />
          <Route path="/projects/:projectId/audits/:runId" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { user };
}

const section = (name: RegExp) => screen.getByRole("region", { name });

test("the latest earlier audit of the chapter is compared by default", async () => {
  setup([
    item(LATER),
    item(EARLIER),
    item(OLDEST),
    // Neither another chapter nor an unfinished run can be compared.
    { ...item(EARLIER), id: "other-file", file_path: "chapters/other.tex" },
    { ...item(EARLIER), id: "running", status: "RUNNING", claims_total: null },
  ]);
  expect(await screen.findByText(/1 fixed/)).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent(
    "1 fixed, 1 new, 1 still open. 8 of 8 claims in the later run were also in the earlier one.",
  );
  const select = screen.getByLabelText("Compare with");
  expect(within(select).getAllByRole("option")).toHaveLength(2);
  expect(select).toHaveValue(EARLIER.run_id);

  const fixed = section(/^Fixed/);
  expect(within(fixed).getByText("Now supported")).toBeInTheDocument();
  expect(within(fixed).getByText("Was contradicted")).toBeInTheDocument();
  expect(within(fixed).getByText("marsh2022")).toBeInTheDocument();

  const added = section(/^New findings/);
  expect(within(added).getByText("Contradicted")).toBeInTheDocument();
  expect(within(added).getByText("Was supported")).toBeInTheDocument();
  expect(within(added).getByRole("link", { name: /Line 24/ })).toBeInTheDocument();

  const open = section(/^Still open/);
  expect(within(open).getByText("okafor2019")).toBeInTheDocument();
  expect(within(open).getByText("Needs review")).toBeInTheDocument();
});

test("a finding links to its claim in the workbench of its run", async () => {
  const { user } = setup([item(LATER), item(EARLIER)]);
  const added = await screen.findByRole("region", { name: /^New findings/ });
  const claim = LATER.claims.find((c) => c.line_start === 24)!;
  await user.click(within(added).getByRole("link", { name: /Line 24/ }));
  expect(screen.getByTestId("where")).toHaveTextContent(
    `/projects/${PROJECT.id}/audits/${LATER.run_id}?claim=${claim.claim_id}`,
  );
});

test("another run can be chosen, and the order follows the dates", async () => {
  const { user } = setup([item(LATER), item(EARLIER), item(OLDEST)], `/projects/${PROJECT.id}/audits/${EARLIER.run_id}/compare`);
  // From the earlier run, the default is the oldest run before it.
  const select = await screen.findByLabelText("Compare with");
  await waitFor(() => expect(select).toHaveValue(OLDEST.run_id));
  // The same report under another ID: nothing changed.
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("0 fixed, 0 new, 2 still open"));

  await user.selectOptions(select, LATER.run_id);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("1 fixed, 1 new, 1 still open"));
  expect(within(select).getByRole("option", { selected: true })).toHaveTextContent("(later)");
});

test("without another finished audit of the chapter there is nothing to compare", async () => {
  setup([item(LATER), { ...item(EARLIER), status: "FAILED" }]);
  expect(await screen.findByText("No other finished audit of this chapter")).toBeInTheDocument();
  expect(screen.queryByLabelText("Compare with")).not.toBeInTheDocument();
});
