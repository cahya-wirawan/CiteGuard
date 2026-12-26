/* Supervisor access in a real browser (W4-01; TDD §8, "Supervisor access"): the
   owner shares a project by email before the supervisor has an account, the
   supervisor signs up and reads it without the owner's controls, and the owner
   takes the access back. */

import { expect, test } from "@playwright/test";

import { register, uniqueEmail } from "./accounts";

test("a supervisor reads a shared project until the owner takes it back", async ({ browser }) => {
  const supervisorEmail = uniqueEmail("supervisor");

  const owner = await (await browser.newContext()).newPage();
  await register(owner, uniqueEmail("owner"), "E2E Owner");
  await owner.getByLabel("Title").fill("Shared thesis");
  await owner.getByRole("button", { name: "Create project" }).click();
  await expect(owner.getByRole("heading", { level: 1, name: "Shared thesis" })).toBeVisible();

  const sharing = owner.getByRole("region", { name: "Share with a supervisor" });
  await sharing.getByLabel("Email address").fill(supervisorEmail);
  await sharing.getByRole("button", { name: "Share" }).click();
  const sharedWith = sharing.getByRole("list", { name: "Shared with" });
  await expect(sharedWith).toContainText(supervisorEmail);
  await expect(sharedWith).toContainText("no account yet");

  // The supervisor signs up with the shared address. A shared project counts,
  // so they go to their projects rather than the welcome page.
  const supervisor = await (await browser.newContext()).newPage();
  await register(supervisor, supervisorEmail, "E2E Supervisor", "/projects");
  const shared = supervisor.getByRole("region", { name: "Shared with you" });
  await expect(shared).toContainText("E2E Owner's thesis");
  await shared.getByRole("link", { name: /Shared thesis/ }).click();
  await expect(supervisor.getByRole("note")).toContainText("Shared with you by E2E Owner");
  await expect(supervisor.getByRole("button", { name: "Start the audit" })).toHaveCount(0);
  await expect(supervisor.getByRole("region", { name: "Share with a supervisor" })).toHaveCount(0);

  await owner.reload();
  await expect(sharedWith).toContainText("has an account");
  await sharedWith.getByRole("button", { name: `Stop sharing with ${supervisorEmail}` }).click();
  await expect(sharedWith).toHaveCount(0);

  await supervisor.reload();
  await expect(supervisor.getByText("Project not found").first()).toBeVisible();
});
