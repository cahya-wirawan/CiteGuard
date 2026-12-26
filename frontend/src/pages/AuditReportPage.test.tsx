import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { AuditReport, ReportClaim } from "@/audit/report";
import { createQueryClient } from "@/App";
import AuditReportPage from "@/pages/AuditReportPage";
import { installFakeApi, json, problem } from "@/test/fakeApi";
import fixture from "@/test/fixtures/audit-report.json";
import source from "@/test/fixtures/related-work.tex?raw";

const recorded = fixture as unknown as AuditReport;
const RUN = recorded.run_id;
const PROJECT = { id: recorded.project_id, title: "Thesis", created_at: "2026-11-30T09:00:00Z" };

/** The recorded report with its one patch accepted. */
const accepted: AuditReport = {
  ...recorded,
  claims: recorded.claims.map(
    (claim): ReportClaim =>
      claim.patch?.unified_diff ? { ...claim, patch: { ...claim.patch, review_state: "ACCEPTED" } } : claim,
  ),
};

const blobs: Blob[] = [];
const read = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
let click: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  blobs.length = 0;
  // jsdom has no object URLs and does not follow a download link.
  URL.createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return "blob:download";
  });
  URL.revokeObjectURL = vi.fn();
  click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});

afterEach(() => {
  click.mockRestore();
  // @ts-expect-error -- jsdom has neither; remove the stand-ins again
  delete URL.createObjectURL;
  // @ts-expect-error -- as above
  delete URL.revokeObjectURL;
  document.documentElement.classList.remove("dark");
});

function setup(report: AuditReport, chapter: string | null = source) {
  const fake = installFakeApi({ session: "valid", projects: [PROJECT] });
  fake.on(`GET /api/v1/audits/${RUN}/report`, () => json(200, report));
  fake.on(`GET /api/v1/projects/${PROJECT.id}/files/source`, () =>
    chapter === null
      ? problem(503, "projects_unavailable", "The thesis files are not available.")
      : json(200, { path: report.file_path, content: chapter, sha256: "0".repeat(64) }),
  );
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[`/projects/${PROJECT.id}/audits/${RUN}/report`]}>
        <Routes>
          <Route path="/projects/:projectId/audits/:runId/report" element={<AuditReportPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fake, user };
}

test("the report lists the findings, the remembered exception and the supported claims", async () => {
  setup(recorded);
  expect(await screen.findByRole("heading", { level: 1, name: /Citation audit of/ })).toHaveTextContent(
    "chapters/related-work.tex",
  );
  const findings = screen.getByRole("region", { name: "Findings" });
  expect(within(findings).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
    "Line 8Needs reviewokafor2019",
    "Lines 14–16Contradictedmarsh2022",
  ]);
  expect(within(findings).getByText(/62\.4% on the same split/)).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Remembered exceptions" })).toHaveTextContent("dubois2023");
  expect(within(screen.getByRole("region", { name: "Supported claims" })).getAllByRole("row")).toHaveLength(6);
  // No fix is accepted, so there is nothing to combine and the chapter is not read.
  expect(screen.getByRole("button", { name: /Download accepted fixes/ })).toBeDisabled();
  expect(screen.getByText(/No fix is accepted yet/)).toBeInTheDocument();
});

test("the report downloads as Markdown", async () => {
  const { user } = setup(recorded);
  await user.click(await screen.findByRole("button", { name: "Download Markdown" }));
  expect(blobs).toHaveLength(1);
  expect(await read(blobs[0]!)).toMatch(/^# Citation audit of chapters\/related-work\.tex\n\nProject: Thesis/);
  const link = click.mock.contexts[0] as HTMLAnchorElement;
  expect(link.download).toBe("related-work-audit-2026-11-30.md");
});

test("the accepted fixes download as one patch", async () => {
  const { user } = setup(accepted);
  const button = await screen.findByRole("button", { name: "Download accepted fixes (1)" });
  expect(screen.getByText(/One \.patch with 1 accepted fix/)).toBeInTheDocument();
  await user.click(button);
  const patch = accepted.claims.find((claim) => claim.patch?.unified_diff)!.patch!;
  expect(await read(blobs[0]!)).toBe(patch.unified_diff);
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("related-work-audit-2026-11-30.patch");
});

test("a fix the chapter no longer matches is left out and named", async () => {
  setup(accepted, source.replace("\\SI{64.8}{\\percent}", "\\SI{63}{\\percent}"));
  expect(await screen.findByText(/Left out: the fix for lines 14–16 \(marsh2022\), because the chapter has changed/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download accepted fixes" })).toBeDisabled();
});

test("without the chapter's text the fixes cannot be combined", async () => {
  setup(accepted, null);
  expect(await screen.findByRole("alert")).toHaveTextContent("The chapter's text is not available");
});

test("printing uses the browser's dialog, in the light theme", async () => {
  const print = vi.spyOn(window, "print").mockImplementation(() => {});
  document.documentElement.classList.add("dark");
  const { user } = setup(recorded);
  await user.click(await screen.findByRole("button", { name: "Print or save as PDF" }));
  expect(print).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("beforeprint"));
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  window.dispatchEvent(new Event("afterprint"));
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  print.mockRestore();
});

test("another user's run looks missing", async () => {
  const fake = installFakeApi({ session: "valid", projects: [PROJECT] });
  fake.on(`GET /api/v1/audits/${RUN}/report`, () => problem(404, "audit_not_found", "No such audit."));
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[`/projects/${PROJECT.id}/audits/${RUN}/report`]}>
        <Routes>
          <Route path="/projects/:projectId/audits/:runId/report" element={<AuditReportPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByRole("heading", { name: "Audit not found" })).toBeInTheDocument());
});
