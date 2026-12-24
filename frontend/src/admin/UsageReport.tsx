/* A month's usage per account on the administration page (TDD §8, "Counting
   usage"; W4-11): the counted claims, papers and lookups, and the model tokens
   the workers recorded, by model tier. */

import { useId, useState } from "react";

import { useUsageReport } from "@/admin/queries";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { Label } from "@/components/ui/label";
import type { AccountUsage, TokenUse } from "@/lib/api";

const selectClass =
  "h-9 rounded-md border border-input bg-card px-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring";

const numbers = new Intl.NumberFormat();
const monthName = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

/** The current month and the eleven before it, as YYYY-MM in UTC, newest first. */
export function recentMonths(now = new Date()): string[] {
  return Array.from({ length: 12 }, (_, back) => {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    return month.toISOString().slice(0, 7);
  });
}

function label(period: string): string {
  return monthName.format(new Date(`${period}-01T00:00:00Z`));
}

interface Sums {
  prompt: number;
  completion: number;
}

function byTier(tokens: TokenUse[], tier: TokenUse["tier"]): Sums {
  return tokens
    .filter((use) => use.tier === tier)
    .reduce((sum, use) => ({ prompt: sum.prompt + use.prompt_tokens, completion: sum.completion + use.completion_tokens }), {
      prompt: 0,
      completion: 0,
    });
}

/** "12,000 in, 900 out" for a chat tier, the input alone for embeddings. */
function Tokens({ sums, embedding = false }: { sums: Sums; embedding?: boolean }) {
  if (sums.prompt === 0 && sums.completion === 0) return <span className="text-muted-foreground">none</span>;
  if (embedding) return <>{numbers.format(sums.prompt)}</>;
  return (
    <>
      {numbers.format(sums.prompt)} in, {numbers.format(sums.completion)} out
    </>
  );
}

const TIERS = [
  { tier: "fast", label: "Fast model" },
  { tier: "strong", label: "Strong model" },
  { tier: "embedding", label: "Embeddings" },
] as const;

export function UsageReport() {
  const months = recentMonths();
  const [period, setPeriod] = useState(months[0] ?? "");
  const report = useUsageReport(period);
  const monthId = useId();
  const items = report.data?.items ?? [];
  const all = items.flatMap((item) => item.tokens);

  return (
    <section aria-labelledby="usage-heading" className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="usage-heading" className="font-serif text-2xl font-semibold tracking-tight">
            Usage
          </h2>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            What each account used in a month (UTC). Tokens are those the workers sent to the model server for the
            account's audits and papers; the tool servers' own calls are not included.
          </p>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={monthId}>Month</Label>
          <select id={monthId} value={period} onChange={(event) => setPeriod(event.target.value)} className={selectClass}>
            {months.map((month) => (
              <option key={month} value={month}>
                {label(month)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {report.isPending && <LoadingState label="Loading the usage…" />}
      {report.isError && <ErrorState error={report.error} onRetry={() => void report.refetch()} />}
      {report.data && items.length === 0 && (
        <EmptyState title={`Nothing used in ${label(period)}`}>No account audited, added or looked up anything.</EmptyState>
      )}
      {items.length > 0 && (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-sm">
            <caption className="sr-only">Usage per account in {label(period)}</caption>
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Account</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Claims</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Papers</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Lookups</th>
                {TIERS.map((column) => (
                  <th key={column.tier} scope="col" className="px-3 py-2 text-right font-medium">
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {items.map((item) => (
                <Row key={item.user_id} item={item} />
              ))}
            </tbody>
            {items.length > 1 && (
              <tfoot className="border-t bg-muted/20 font-medium">
                <tr>
                  <th scope="row" className="px-3 py-2.5 text-left">
                    All accounts
                  </th>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {numbers.format(items.reduce((sum, item) => sum + item.claims, 0))}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {numbers.format(items.reduce((sum, item) => sum + item.papers, 0))}
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {numbers.format(items.reduce((sum, item) => sum + item.lookups, 0))}
                  </td>
                  {TIERS.map((column) => (
                    <td key={column.tier} className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                      <Tokens sums={byTier(all, column.tier)} embedding={column.tier === "embedding"} />
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </section>
  );
}

function Row({ item }: { item: AccountUsage }) {
  return (
    <tr>
      <th scope="row" className="px-3 py-2.5 text-left font-normal">
        <div className="font-medium break-all">{item.email}</div>
        <div className="text-xs text-muted-foreground">{item.plan} plan</div>
      </th>
      <td className="px-3 py-2.5 text-right tabular-nums">{numbers.format(item.claims)}</td>
      <td className="px-3 py-2.5 text-right tabular-nums">{numbers.format(item.papers)}</td>
      <td className="px-3 py-2.5 text-right tabular-nums">{numbers.format(item.lookups)}</td>
      {TIERS.map((column) => (
        <td key={column.tier} className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
          <Tokens sums={byTier(item.tokens, column.tier)} embedding={column.tier === "embedding"} />
        </td>
      ))}
    </tr>
  );
}
