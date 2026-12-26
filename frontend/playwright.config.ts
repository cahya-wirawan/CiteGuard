/* Browser end-to-end tests (W4-01) against a running stack: the Compose
   workflow starts it and runs them against the frontend on 127.0.0.1:5173.
   They need no model: nothing in them waits for a worker. Locally, point
   E2E_BASE_URL at a running frontend (README, "End-to-end tests"). */

import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  // The tests share nothing but the stack: each registers its own accounts.
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:5173",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
