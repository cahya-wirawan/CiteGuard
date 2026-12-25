/* The administration page (TDD §8, "Frontend"; W4-11): accounts (approve,
   suspend, make admin, change plan), a month's usage and plans (their limits). Linked only for
   admins; for anyone else the API answers 404 and so does this page. An admin
   cannot change their own status or role here, so nobody locks themselves out. */

import { Ban, CheckCircle2, Clock, Plus, ShieldCheck } from "lucide-react";
import { type FormEvent, useId, useState } from "react";

import {
  PAGE_SIZE,
  useAccounts,
  useChangeAccount,
  usePendingCount,
  usePlans,
  useSavePlan,
} from "@/admin/queries";
import { UsageReport } from "@/admin/UsageReport";
import { useCurrentUser } from "@/auth/session";
import { AppShell } from "@/components/AppShell";
import { EmptyState, ErrorState, LoadingState, NotFoundState } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  type AccountChange,
  type AdminAccount,
  describeError,
  type Plan,
  type PlanLimits,
  type User,
} from "@/lib/api";
import { cn } from "@/lib/utils";
import { FormError } from "@/pages/LoginPage";

const selectClass =
  "h-9 rounded-md border border-input bg-card px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:opacity-50";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

const FILTERS: { value: User["status"] | ""; label: string }[] = [
  { value: "", label: "All accounts" },
  { value: "pending", label: "Waiting for approval" },
  { value: "active", label: "Active" },
  { value: "suspended", label: "Suspended" },
];

const STATUS = {
  pending: { label: "Waiting for approval", icon: Clock, className: "text-status-partial" },
  active: { label: "Active", icon: CheckCircle2, className: "text-status-supported" },
  suspended: { label: "Suspended", icon: Ban, className: "text-status-contradicted" },
} as const;

export function AdminPage() {
  const { data: user, isPending } = useCurrentUser();
  if (isPending) return <LoadingState className="p-6" />;
  if (user?.role !== "admin") {
    return (
      <AppShell title="Page not found">
        <NotFoundState title="Page not found" />
      </AppShell>
    );
  }
  return (
    <AppShell title="Administration">
      <h1 className="font-serif text-3xl font-semibold tracking-tight">Administration</h1>
      <p className="mt-1 max-w-prose text-sm text-muted-foreground">
        Who may use this deployment and how much. You see accounts and their usage, never their projects.
      </p>
      <div className="mt-8 grid gap-12">
        <Accounts me={user.id} />
        <UsageReport />
        <Plans />
      </div>
    </AppShell>
  );
}

function Accounts({ me }: { me: string }) {
  const [status, setStatus] = useState<User["status"] | "">("");
  const [page, setPage] = useState(0);
  const accounts = useAccounts(status || undefined, page);
  const pending = usePendingCount(true).data ?? 0;
  const plans = usePlans();
  const change = useChangeAccount();
  const filterId = useId();

  const apply = (account: AdminAccount, update: AccountChange) =>
    change.mutate({ id: account.id, change: update });

  const total = accounts.data?.total ?? 0;
  const pages = Math.max(Math.ceil(total / PAGE_SIZE), 1);

  return (
    <section aria-labelledby="accounts-heading" className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="accounts-heading" className="font-serif text-2xl font-semibold tracking-tight">
            Accounts
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Newest first. Suspending ends the account's sessions and cancels its queued audits.
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={filterId}>Show</Label>
          <select
            id={filterId}
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as User["status"] | "");
              setPage(0);
            }}
            className={selectClass}
          >
            {FILTERS.map((filter) => (
              <option key={filter.value} value={filter.value}>
                {filter.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {pending > 0 && status !== "pending" && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-status-partial/40 bg-status-partial-soft px-4 py-3 text-sm"
        >
          <span className="inline-flex items-center gap-2">
            <Clock className="size-4 text-status-partial" aria-hidden />
            {pending === 1 ? "One account waits" : `${pending} accounts wait`} for your approval.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setStatus("pending");
              setPage(0);
            }}
          >
            Show {pending === 1 ? "it" : "them"}
          </Button>
        </div>
      )}
      <FormError message={change.isError ? describeError(change.error) : null} />
      {accounts.isPending && <LoadingState label="Loading the accounts…" />}
      {accounts.isError && (
        <ErrorState error={accounts.error} onRetry={() => void accounts.refetch()} />
      )}
      {accounts.data?.items.length === 0 && (
        <EmptyState title={status ? "No accounts with this status" : "No accounts yet"} />
      )}
      {accounts.data && accounts.data.items.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">Accounts, their plans and this month's usage</caption>
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Account</th>
                <th scope="col" className="px-3 py-2 font-medium">Status</th>
                <th scope="col" className="px-3 py-2 font-medium">Plan</th>
                <th scope="col" className="px-3 py-2 font-medium">Usage</th>
                <th scope="col" className="px-3 py-2 font-medium">Joined</th>
                <th scope="col" className="px-3 py-2 font-medium">Last active</th>
                <th scope="col" className="px-3 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {accounts.data.items.map((account) => (
                <AccountRow
                  key={account.id}
                  account={account}
                  isMe={account.id === me}
                  plans={plans.data ?? []}
                  busy={change.isPending && change.variables.id === account.id}
                  onChange={(update) => apply(account, update)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {total > PAGE_SIZE && (
        <nav aria-label="Account pages" className="flex items-center gap-3 text-sm">
          <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Newer
          </Button>
          <span className="text-muted-foreground">
            Page {page + 1} of {pages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            Older
          </Button>
        </nav>
      )}
    </section>
  );
}

function AccountRow({
  account,
  isMe,
  plans,
  busy,
  onChange,
}: {
  account: AdminAccount;
  isMe: boolean;
  plans: Plan[];
  busy: boolean;
  onChange: (change: AccountChange) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const status = STATUS[account.status];
  const StatusIcon = status.icon;
  const { claims, papers, lookups } = account.usage;
  // The account's plan is listed even before the plans have loaded.
  const planNames = plans.some((plan) => plan.name === account.plan)
    ? plans.map((plan) => plan.name)
    : [account.plan, ...plans.map((plan) => plan.name)];

  return (
    <tr className="align-top">
      <td className="px-3 py-2.5">
        <div className="font-medium break-all">{account.email}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          {account.display_name && <span>{account.display_name}</span>}
          {account.role === "admin" && (
            <span className="inline-flex items-center gap-1 text-foreground">
              <ShieldCheck className="size-3.5" aria-hidden />
              Admin
            </span>
          )}
          {isMe && <span>(you)</span>}
        </div>
      </td>
      <td className="px-3 py-2.5">
        <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", status.className)}>
          <StatusIcon className="size-4" aria-hidden />
          {status.label}
        </span>
      </td>
      <td className="px-3 py-2.5">
        <select
          aria-label={`Plan of ${account.email}`}
          value={account.plan}
          disabled={busy}
          onChange={(event) => onChange({ plan: event.target.value })}
          className={selectClass}
        >
          {planNames.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </td>
      <td className="px-3 py-2.5 text-muted-foreground tabular-nums">
        <div>
          {claims} {claims === 1 ? "claim" : "claims"}, {papers} {papers === 1 ? "paper" : "papers"} this month
        </div>
        <div>
          {lookups} {lookups === 1 ? "lookup" : "lookups"} today
        </div>
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground">
        {dateFormat.format(new Date(account.created_at))}
      </td>
      <td className="px-3 py-2.5 whitespace-nowrap text-muted-foreground">
        {account.last_seen_at ? (
          <>
            <div>{dateFormat.format(new Date(account.last_seen_at))}</div>
            {account.last_login_at && (
              <div className="text-xs">logged in {dateFormat.format(new Date(account.last_login_at))}</div>
            )}
          </>
        ) : (
          "Never"
        )}
      </td>
      <td className="px-3 py-2.5">
        {isMe ? null : confirming ? (
          <div className="flex flex-wrap justify-end gap-2" role="group" aria-label={`Suspend ${account.email}?`}>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                onChange({ status: "suspended" });
              }}
            >
              Suspend {account.email}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            {account.status === "pending" && (
              <Button size="sm" disabled={busy} onClick={() => onChange({ status: "active" })}>
                Approve
              </Button>
            )}
            {account.status === "suspended" && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => onChange({ status: "active" })}>
                Reactivate
              </Button>
            )}
            {account.status === "active" && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onChange({ role: account.role === "admin" ? "user" : "admin" })}
              >
                {account.role === "admin" ? "Remove admin" : "Make admin"}
              </Button>
            )}
            {account.status !== "suspended" && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
                Suspend
              </Button>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}

const LIMITS: { key: Exclude<keyof PlanLimits, "concurrent_audits">; label: string }[] = [
  { key: "claims_per_month", label: "Claims audited per month" },
  { key: "papers_per_month", label: "Papers added per month" },
  { key: "lookups_per_day", label: "Paper lookups per day" },
  { key: "max_projects", label: "Projects" },
  { key: "max_papers_per_project", label: "Papers per project" },
];

function shown(value: number | null): string {
  return value === null ? "no limit" : String(value);
}

function Plans() {
  const plans = usePlans();
  // The plan being edited, "new" for a new one, or null.
  const [editing, setEditing] = useState<string | null>(null);
  const current = plans.data?.find((plan) => plan.id === editing);

  return (
    <section aria-labelledby="plans-heading" className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="plans-heading" className="font-serif text-2xl font-semibold tracking-tight">
            Plans
          </h2>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            Every account is on one plan. A change applies at once, also to what was already counted this month.
            A claim answered from the cache is not counted.
          </p>
        </div>
        {editing !== "new" && (
          <Button variant="outline" size="sm" onClick={() => setEditing("new")}>
            <Plus aria-hidden />
            New plan
          </Button>
        )}
      </div>
      {plans.isPending && <LoadingState label="Loading the plans…" />}
      {plans.isError && <ErrorState error={plans.error} onRetry={() => void plans.refetch()} />}
      {editing === "new" && <PlanForm key="new" onDone={() => setEditing(null)} />}
      {plans.data && plans.data.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">Plans and their limits</caption>
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Plan</th>
                {LIMITS.map((limit) => (
                  <th key={limit.key} scope="col" className="px-3 py-2 font-medium">
                    {limit.label}
                  </th>
                ))}
                <th scope="col" className="px-3 py-2 font-medium">Audits at once</th>
                <th scope="col" className="px-3 py-2 font-medium">Accounts</th>
                <th scope="col" className="px-3 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {plans.data.map((plan) => (
                <tr key={plan.id}>
                  <th scope="row" className="px-3 py-2.5 text-left font-medium">
                    {plan.name}
                  </th>
                  {LIMITS.map((limit) => (
                    <td
                      key={limit.key}
                      className={cn(
                        "px-3 py-2.5 tabular-nums",
                        plan[limit.key] === null && "text-muted-foreground",
                      )}
                    >
                      {shown(plan[limit.key])}
                    </td>
                  ))}
                  <td className="px-3 py-2.5 tabular-nums">{plan.concurrent_audits}</td>
                  <td className="px-3 py-2.5 tabular-nums">{plan.users}</td>
                  <td className="px-3 py-2.5 text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setEditing(plan.id)}
                      aria-label={`Edit the ${plan.name} plan`}
                    >
                      Edit
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {current && <PlanForm key={current.id} plan={current} onDone={() => setEditing(null)} />}
    </section>
  );
}

/** Creates a plan, or changes `plan`. An empty limit is no limit. */
function PlanForm({ plan, onDone }: { plan?: Plan; onDone: () => void }) {
  const save = useSavePlan();
  const id = useId();
  const [name, setName] = useState(plan?.name ?? "");
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      [...LIMITS.map((limit) => limit.key), "concurrent_audits" as const].map((key) => [
        key,
        plan ? (plan[key] === null ? "" : String(plan[key])) : key === "concurrent_audits" ? "1" : "",
      ]),
    ),
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const number = (key: string) => (values[key]?.trim() ? Number(values[key]) : null);
    const limits: PlanLimits = {
      claims_per_month: number("claims_per_month"),
      papers_per_month: number("papers_per_month"),
      max_projects: number("max_projects"),
      max_papers_per_project: number("max_papers_per_project"),
      lookups_per_day: number("lookups_per_day"),
      concurrent_audits: number("concurrent_audits") ?? 1,
    };
    save.mutate({ id: plan?.id, name: name.trim(), limits }, { onSuccess: onDone });
  };

  const title = plan ? `Edit the ${plan.name} plan` : "New plan";
  return (
    <form
      onSubmit={submit}
      aria-labelledby={`${id}-title`}
      className="grid gap-4 rounded-lg border bg-card p-4"
    >
      <h3 id={`${id}-title`} className="font-medium">
        {title}
      </h3>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-name`}>Name</Label>
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            pattern="[a-z0-9][a-z0-9\-]{0,39}"
            title="Lower-case letters, digits and hyphens"
            className="font-mono"
          />
        </div>
        {LIMITS.map((limit) => (
          <div key={limit.key} className="grid gap-1.5">
            <Label htmlFor={`${id}-${limit.key}`}>{limit.label}</Label>
            <Input
              id={`${id}-${limit.key}`}
              type="number"
              min={0}
              inputMode="numeric"
              placeholder="No limit"
              value={values[limit.key]}
              onChange={(event) => setValues({ ...values, [limit.key]: event.target.value })}
            />
          </div>
        ))}
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-concurrent_audits`}>Audits at once</Label>
          <Input
            id={`${id}-concurrent_audits`}
            type="number"
            min={1}
            required
            inputMode="numeric"
            value={values.concurrent_audits}
            onChange={(event) => setValues({ ...values, concurrent_audits: event.target.value })}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Leave a limit empty for no limit.</p>
      <FormError message={save.isError ? describeError(save.error) : null} />
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          {plan ? "Save the plan" : "Create the plan"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
