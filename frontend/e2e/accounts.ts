/* Accounts for the end-to-end tests. Every test registers its own, with an
   address no other run uses, because the stack keeps its database between runs
   locally. Development login (AUTH_MODE=dev) is what Compose starts with. */

import { expect, type Page } from "@playwright/test";

let counter = 0;

/** An address of the reserved `.test` domain that no earlier run used. */
export function uniqueEmail(name: string): string {
  counter += 1;
  return `${name}-${Date.now().toString(36)}-${process.pid}-${counter}@e2e.test`;
}

export const PASSWORD = "e2e password that is long enough";

/** Registers in this page's browser context, which keeps the session cookie. A
 * new account without projects lands on the welcome page once; one that a
 * project was shared with goes to its projects. */
export async function register(
  page: Page,
  email: string,
  name: string,
  landing: "/welcome" | "/projects" = "/welcome",
): Promise<void> {
  await page.goto("/register");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Name (optional)").fill(name);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(new RegExp(`${landing}$`));
}
