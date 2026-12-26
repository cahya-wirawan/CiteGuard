/* An author's way through the app, in a real browser against the whole stack:
   register, create a project, paste a chapter, start an audit and open its
   workbench. No worker runs in CI (the workers need LiteLLM), so the audit
   stays queued and the workbench says it waits for one. */

import { expect, test } from "@playwright/test";

import { register, uniqueEmail } from "./accounts";

const CHAPTER = String.raw`\chapter{Related Work}
Dense retrievers reach 71.3\% recall@10 on the Scholarly Claims benchmark \cite{lindqvist2021}.
Hybrid retrieval combines dense and lexical retrieval \citep{marsh2022}.
`;

const BIBLIOGRAPHY = String.raw`@article{lindqvist2021, title = {Dense Retrieval for Claims}, author = {Lindqvist, Ada}, year = {2021}}
@article{marsh2022, title = {Fusing Rankings}, author = {Marsh, Tom}, year = {2022}}
`;

test("an author pastes a chapter, starts an audit and opens its workbench", async ({ page }) => {
  await register(page, uniqueEmail("author"), "E2E Author");

  await page.getByLabel("Title").fill("E2E thesis");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "E2E thesis" })).toBeVisible();

  // A project without chapters opens the upload by itself.
  await expect(page.getByRole("button", { name: "Upload or paste a chapter" })).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("radio", { name: "Paste text" }).click();
  await page.getByLabel("Chapter (LaTeX)").fill(CHAPTER);
  await page.getByLabel("Bibliography (BibTeX, optional)").fill(BIBLIOGRAPHY);
  await page.getByRole("button", { name: "Add the chapter" }).click();
  // The audit form selects what was just uploaded.
  await expect(page.getByLabel("Chapter", { exact: true })).toHaveValue(/^uploads\/.+\.tex$/);
  await expect(page.getByLabel("Bibliography", { exact: true })).toHaveValue(/^uploads\/.+\.bib$/);

  await page.getByRole("button", { name: "Start the audit" }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+\/audits\/[0-9a-f-]+$/);
  // The chapter is read back from the API into the thesis viewer.
  await expect(page.getByText("Hybrid retrieval combines dense and lexical retrieval")).toBeVisible();
  await expect(page.getByTestId("waiting-for-audit-worker")).toContainText("No audit worker is running");

  // The project page lists the run, still queued, and opens it again.
  const workbench = page.url();
  await page.getByRole("link", { name: "Project" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "E2E thesis" })).toBeVisible();
  const run = page.getByRole("list", { name: "Audits" }).getByRole("link");
  await expect(run).toHaveCount(1);
  await expect(run).toContainText("Queued");
  await expect(run).toContainText(/uploads\/.+\.tex/);
  await run.click();
  await expect(page).toHaveURL(workbench);
});

test("another account cannot open a project it was not given", async ({ browser }) => {
  const owner = await browser.newPage();
  await register(owner, uniqueEmail("owner"), "E2E Owner");
  await owner.getByLabel("Title").fill("Private thesis");
  await owner.getByRole("button", { name: "Create project" }).click();
  await expect(owner.getByRole("heading", { level: 1, name: "Private thesis" })).toBeVisible();
  const projectUrl = new URL(owner.url()).pathname;

  // A second browser context is a second person, with their own cookies.
  const stranger = await (await browser.newContext()).newPage();
  await register(stranger, uniqueEmail("stranger"), "E2E Stranger");
  await stranger.goto(projectUrl);
  await expect(stranger.getByText("Project not found").first()).toBeVisible();
  await stranger.goto("/projects");
  await expect(stranger.getByText("Private thesis")).toHaveCount(0);
});
