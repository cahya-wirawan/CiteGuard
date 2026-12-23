/* What is left of the user's plan (TDD §8, "Frontend"; W4-11): claims and papers
   this month, lookups today and projects, each as a number and a bar. The bar is
   decoration; the numbers carry the meaning, and "none left" is said in words. */

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { CountedUsage, CurrentUsage } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useUsage } from "@/usage/queries";

const resetFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeZone: "UTC" });

export function resetDate(usage: CountedUsage): string {
  return resetFormat.format(new Date(usage.resets_at));
}

function Row({ label, usage }: { label: string; usage: CountedUsage | CurrentUsage }) {
  const { limit, used } = usage;
  const exhausted = limit !== null && used >= limit;
  const share = limit === null || limit === 0 ? (exhausted ? 1 : 0) : Math.min(used / limit, 1);
  return (
    <div className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-1.5 text-sm">
      <dt>{label}</dt>
      <dd className={cn("tabular-nums", exhausted ? "font-medium text-destructive" : "text-muted-foreground")}>
        {limit === null ? `${used}, no limit` : `${used} of ${limit}`}
        {exhausted && <span>, none left</span>}
      </dd>
      {limit !== null && (
        <dd className="col-span-2 h-1.5 overflow-hidden rounded-full bg-secondary" aria-hidden>
          <div
            className={cn("h-full rounded-full", exhausted ? "bg-destructive" : "bg-primary")}
            style={{ width: `${Math.round(share * 100)}%` }}
          />
        </dd>
      )}
    </div>
  );
}

export function UsagePanel() {
  const usage = useUsage();
  // The panel is secondary: while it loads or when it fails, it is left out.
  if (!usage.data) return null;
  const { plan, claims, papers, lookups, projects } = usage.data;
  return (
    <Card className="h-fit" data-testid="usage-panel">
      <CardHeader>
        <CardTitle>
          <h2>Your usage</h2>
        </CardTitle>
        <CardDescription>
          The <span className="font-medium text-foreground">{plan}</span> plan. Monthly limits reset on{" "}
          {resetDate(claims)} (UTC).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid gap-4">
          <Row label="Claims audited this month" usage={claims} />
          <Row label="Papers added this month" usage={papers} />
          <Row label="Paper lookups today" usage={lookups} />
          <Row label="Projects" usage={projects} />
        </dl>
        <p className="mt-4 text-xs text-muted-foreground">
          A claim counts when it is checked against its paper; a claim answered from the cache is free.
        </p>
      </CardContent>
    </Card>
  );
}
