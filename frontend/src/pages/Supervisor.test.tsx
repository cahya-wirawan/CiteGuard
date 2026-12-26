/* Supervisor access (W4-01; TDD §8): the owner shares a project by email, and the
   supervisor reads it and comments on findings, without the controls that change
   anything. */

import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, test } from "vitest";

import type { AuditReport } from "@/audit/report";
import { createQueryClient } from "@/App";
import AuditRunPage from "@/pages/AuditRunPage";
import { CorpusPage } from "@/pages/CorpusPage";
import { ProjectPage } from "@/pages/ProjectPage";
import { ProjectsPage } from "@/pages/ProjectsPage";
import { installFakeApi, json, type ProjectSeed } from "@/test/fakeApi";
import { installFakeEventSource } from "@/test/fakeEventSource";
import fixture from "@/test/fixtures/audit-report.json";
import source from "@/test/fixtures/related-work.tex?raw";

const report = fixture as unknown as AuditReport;
const RUN = report.run_id;
const OWNED: ProjectSeed = { id: report.project_id, title: "My thesis", created_at: "2026-11-30T09:00:00Z" };
const SHARED: ProjectSeed = {
  id: report.project_id,
  title: "Lena's thesis",
  created_at: "2026-11-30T09:00:00Z",
  role: "supervisor",
  owner: "lena@uni.example",
};
const MARSH = report.claims.find((claim) => claim.cite_key === "marsh2022" && claim.patch)!;

function renderAt(
  path: string,
  projects: ProjectSeed[],
  configure: (fake: ReturnType<typeof installFakeApi>) => void = () => {},
) {
  const fake = installFakeApi({ session: "valid", projects });
  fake.on(`GET /api/v1/projects/${report.project_id}/audits`, () => json(200, { items: [] }));
  fake.on(`GET /api/v1/audits/${RUN}/report`, () => json(200, report));
  fake.on(`GET /api/v1/projects/${report.project_id}/files/source`, () =>
    json(200, { path: report.file_path, content: source, sha256: "0".repeat(64) }),
  );
  configure(fake);
  installFakeEventSource();
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectId" element={<ProjectPage />} />
          <Route path="/projects/:projectId/corpus" element={<CorpusPage />} />
          <Route path="/projects/:projectId/audits/:runId" element={<AuditRunPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fake, user };
}

test("projects shared with you are listed apart, with their owner", async () => {
  renderAt("/projects", [OWNED, { ...SHARED, id: "0190a3c4-0000-7000-8000-0000000000ff" }]);
  const shared = await screen.findByRole("region", { name: "Shared with you" });
  expect(within(shared).getByRole("link", { name: /Lena's thesis/ })).toHaveTextContent("lena@uni.example's thesis");
  expect(within(shared).queryByRole("link", { name: /My thesis/ })).not.toBeInTheDocument();
});

test("the owner shares the project by email and can take it back", async () => {
  const { fake, user } = renderAt(`/projects/${OWNED.id}`, [OWNED]);
  const sharing = await screen.findByRole("region", { name: "Share with a supervisor" });
  await user.type(within(sharing).getByLabelText("Email address"), "Prof.Lind@Uni.example");
  await user.click(within(sharing).getByRole("button", { name: "Share" }));
  const list = await within(sharing).findByRole("list", { name: "Shared with" });
  expect(within(list).getByText("prof.lind@uni.example")).toBeInTheDocument();
  expect(within(list).getByText("has an account")).toBeInTheDocument();
  expect(within(sharing).getByLabelText("Email address")).toHaveValue("");

  // The same address again is refused with the API's reason.
  await user.type(within(sharing).getByLabelText("Email address"), "prof.lind@uni.example");
  await user.click(within(sharing).getByRole("button", { name: "Share" }));
  expect(await within(sharing).findByText(/already shared with prof\.lind@uni\.example/)).toBeInTheDocument();

  await user.click(within(list).getByRole("button", { name: "Stop sharing with prof.lind@uni.example" }));
  await waitFor(() => expect(within(sharing).queryByRole("list", { name: "Shared with" })).not.toBeInTheDocument());
  expect(fake.shares[OWNED.id]).toEqual([]);
});

test("a supervisor's project page has the runs but no audit form or sharing", async () => {
  renderAt(`/projects/${SHARED.id}`, [SHARED]);
  expect(await screen.findByRole("note")).toHaveTextContent("Shared with you by lena@uni.example");
  expect(screen.queryByRole("region", { name: "Share with a supervisor" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Start the audit/i })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Corpus/ })).toBeInTheDocument();
});

test("a supervisor's corpus has the papers but no upload or lookups", async () => {
  renderAt(`/projects/${SHARED.id}/corpus`, [SHARED], (fake) => {
    fake.papers[SHARED.id] = [];
  });
  expect(await screen.findByText("No papers yet")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "List the cited papers" })).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/PDF/)).not.toBeInTheDocument();
});

test("a supervisor reads a revision without reviewing it, and comments on the finding", async () => {
  const { fake, user } = renderAt(`/projects/${SHARED.id}/audits/${RUN}?claim=${MARSH.claim_id}`, [SHARED]);
  const revision = await screen.findByRole("region", { name: "Revision" });
  expect(await within(revision).findByText(/The owner has not reviewed this revision yet/)).toBeInTheDocument();
  expect(within(revision).queryByRole("button", { name: "Accept" })).not.toBeInTheDocument();
  expect(within(revision).queryByRole("region", { name: "Memory" })).not.toBeInTheDocument();

  const comments = within(revision).getByRole("region", { name: "Comments" });
  await user.type(within(comments).getByLabelText("Comment on this finding"), "Is Table 2 the right one?");
  await user.click(within(comments).getByRole("button", { name: "Add comment" }));
  expect(await within(revision).findByText("Is Table 2 the right one?")).toBeInTheDocument();
  expect(within(revision).getByRole("region", { name: "Comments (1)" })).toBeInTheDocument();
  expect(fake.comments[RUN]?.map((comment) => [comment.claim_id, comment.body])).toEqual([
    [MARSH.claim_id, "Is Table 2 the right one?"],
  ]);

  await user.click(within(revision).getByRole("button", { name: "Delete the comment by you" }));
  await waitFor(() => expect(within(revision).queryByText("Is Table 2 the right one?")).not.toBeInTheDocument());
});

test("the owner reviews and comments, and sees who wrote the other comments", async () => {
  renderAt(`/projects/${OWNED.id}/audits/${RUN}?claim=${MARSH.claim_id}`, [OWNED], (fake) => {
    fake.comments[RUN] = [
      {
        id: "c1",
        claim_id: MARSH.claim_id,
        author: "Prof. Lind",
        body: "Check the split.",
        created_at: "2026-12-26T09:00:00Z",
        mine: false,
        can_delete: true,
      },
    ];
  });
  const revision = await screen.findByRole("region", { name: "Revision" });
  expect(await within(revision).findByRole("button", { name: "Accept" })).toBeEnabled();
  expect(await within(revision).findByText("Check the split.")).toBeInTheDocument();
  expect(within(revision).getByText("Prof. Lind")).toBeInTheDocument();
  expect(within(revision).getByRole("button", { name: "Delete the comment by Prof. Lind" })).toBeInTheDocument();
});
