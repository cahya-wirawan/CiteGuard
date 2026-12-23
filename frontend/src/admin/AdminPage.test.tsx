import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { expect, test } from "vitest";

import { App, createQueryClient } from "@/App";
import { DEMO, installFakeApi } from "@/test/fakeApi";

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <App queryClient={createQueryClient()} />
    </MemoryRouter>,
  );
}

function asAdmin() {
  const fake = installFakeApi({ session: "valid" });
  fake.user = { ...DEMO, role: "admin" };
  return fake;
}

async function rowOf(email: string): Promise<HTMLElement> {
  const cell = await screen.findByText(email);
  return cell.closest("tr") as HTMLElement;
}

test("only an admin sees the link and the page", async () => {
  installFakeApi({ session: "valid" });
  renderAt("/admin");
  expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Administration" })).not.toBeInTheDocument();
});

test("the admin approves a pending account", async () => {
  const fake = asAdmin();
  renderAt("/projects");
  fireEvent.click(await screen.findByRole("link", { name: "Administration" }));
  expect(await screen.findByRole("heading", { name: "Administration", level: 1 })).toBeInTheDocument();

  const row = await rowOf("newcomer@uni.example");
  expect(within(row).getByText("Waiting for approval")).toBeInTheDocument();
  fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(within(row).getByText("Active")).toBeInTheDocument());
  expect(fake.calls).toContain("PATCH /api/v1/admin/users/0190a3c4-0000-7000-8000-000000000003");
  expect(fake.accounts[0]?.status).toBe("active");
});

test("suspending asks first, and the admin's own row has no actions", async () => {
  const fake = asAdmin();
  renderAt("/admin");
  const grace = await rowOf("grace@uni.example");
  expect(within(grace).getByText("120 claims, 14 papers this month")).toBeInTheDocument();

  fireEvent.click(within(grace).getByRole("button", { name: "Suspend" }));
  expect(fake.accounts[1]?.status).toBe("active");
  fireEvent.click(within(grace).getByRole("button", { name: "Suspend grace@uni.example" }));
  await waitFor(() => expect(within(grace).getByText("Suspended")).toBeInTheDocument());
  expect(within(grace).getByRole("button", { name: "Reactivate" })).toBeInTheDocument();

  const me = await rowOf(DEMO.email);
  expect(within(me).getByText("(you)")).toBeInTheDocument();
  expect(within(me).queryByRole("button")).not.toBeInTheDocument();
});

test("the filter shows only the accounts waiting for approval", async () => {
  asAdmin();
  renderAt("/admin");
  await rowOf("grace@uni.example");
  fireEvent.change(screen.getByLabelText("Show"), { target: { value: "pending" } });
  await waitFor(() => expect(screen.queryByText("grace@uni.example")).not.toBeInTheDocument());
  expect(screen.getByText("newcomer@uni.example")).toBeInTheDocument();
});

test("moving an account to another plan", async () => {
  const fake = asAdmin();
  renderAt("/admin");
  const grace = await rowOf("grace@uni.example");
  const plan = within(grace).getByLabelText("Plan of grace@uni.example");
  await waitFor(() => expect(within(plan).getAllByRole("option")).toHaveLength(2));
  fireEvent.change(plan, { target: { value: "unlimited" } });
  await waitFor(() => expect(fake.accounts[1]?.plan).toBe("unlimited"));
  const plans = screen.getByRole("table", { name: "Plans and their limits" });
  await waitFor(() =>
    expect(within(within(plans).getByRole("row", { name: /unlimited/ })).getByText("2")).toBeInTheDocument(),
  );
});

test("editing a plan and creating one", async () => {
  const fake = asAdmin();
  renderAt("/admin");
  fireEvent.click(await screen.findByRole("button", { name: "Edit the standard plan" }));
  const form = screen.getByRole("form", { name: "Edit the standard plan" });
  fireEvent.change(within(form).getByLabelText("Claims audited per month"), { target: { value: "800" } });
  fireEvent.change(within(form).getByLabelText("Paper lookups per day"), { target: { value: "" } });
  fireEvent.click(within(form).getByRole("button", { name: "Save the plan" }));
  await waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
  expect(fake.plans[0]).toMatchObject({ claims_per_month: 800, lookups_per_day: null, papers_per_month: 200 });

  fireEvent.click(screen.getByRole("button", { name: "New plan" }));
  const created = screen.getByRole("form", { name: "New plan" });
  fireEvent.change(within(created).getByLabelText("Name"), { target: { value: "standard" } });
  fireEvent.click(within(created).getByRole("button", { name: "Create the plan" }));
  expect(await within(created).findByText("A plan called 'standard' exists already.")).toBeInTheDocument();

  fireEvent.change(within(created).getByLabelText("Name"), { target: { value: "course" } });
  fireEvent.change(within(created).getByLabelText("Projects"), { target: { value: "2" } });
  fireEvent.click(within(created).getByRole("button", { name: "Create the plan" }));
  const row = await screen.findByRole("row", { name: /course/ });
  expect(within(row).getAllByText("no limit")).toHaveLength(4);
  expect(fake.plans.map((plan) => plan.name)).toEqual(["course", "standard", "unlimited"]);
});
