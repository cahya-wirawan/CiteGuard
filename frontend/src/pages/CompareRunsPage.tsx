/* Two audits of one chapter compared, /projects/:projectId/audits/:runId/compare
   (W4-01). The other run is `?with=`; without it, the latest finished run of the
   same chapter (and section) made before this one, or else the newest after it.
   The two reports are compared in the browser (`src/audit/compare.ts`): new
   findings, fixed ones and those still open, each linked to its claim in the
   workbench. */

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, GitCompareArrows } from "lucide-react";
import { type ReactNode, useId, useMemo } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { variantOf } from "@/audit/claims";
import { compareRuns, inOrder, type FixedReason, type RunComparison } from "@/audit/compare";
import { when } from "@/audit/ProjectAudits";
import type { AuditReport, ReportClaim } from "@/audit/report";
import { auditReportKey } from "@/audit/review";
import { useAudits } from "@/audit/runs";
import { StatusBadge } from "@/audit/StatusBadge";
import { AppShell } from "@/components/AppShell";
import { EmptyState, ErrorState, isNotFound, LoadingState, NotFoundState } from "@/components/states";
import { api, type AuditRunListItem } from "@/lib/api";

const selectClass =
  "flex h-9 w-full min-w-0 rounded-md border border-input bg-card px-3 py-1 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring";

function useReport(runId: string | null) {
  return useQuery({
    queryKey: auditReportKey(runId ?? ""),
    queryFn: () => api.auditReport(runId ?? ""),
    enabled: runId !== null,
  });
}

/** Finished runs of the same chapter and section, newest first. */
export function comparableRuns(report: AuditReport, runs: AuditRunListItem[]): AuditRunListItem[] {
  return runs
    .filter(
      (run) =>
        run.id !== report.run_id &&
        run.status === "COMPLETED" &&
        run.file_path === report.file_path &&
        run.section_heading === report.section_heading,
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** The run to compare with by default: the latest before this one, else the newest. */
export function defaultOther(report: AuditReport, runs: AuditRunListItem[]): AuditRunListItem | undefined {
  const created = Date.parse(report.created_at);
  return runs.find((run) => Date.parse(run.created_at) < created) ?? runs[0];
}

const FIXED_TEXT: Record<FixedReason, string> = {
  supported: "Now supported",
  remembered: "Kept as a remembered exception",
  rewritten: "The sentence was rewritten or removed",
};

function ClaimLine({ projectId, report, claim }: { projectId: string; report: AuditReport; claim: ReportClaim }) {
  return (
    <div className="grid gap-1">
      <p className="text-xs text-muted-foreground">
        <Link
          to={`/projects/${projectId}/audits/${report.run_id}?claim=${claim.claim_id}`}
          className="underline-offset-2 hover:text-foreground hover:underline"
        >
          Line {claim.line_start}
          <span className="sr-only"> of the run of {when(report.created_at)}</span>
        </Link>{" "}
        citing <span className="font-mono">{claim.cite_key}</span>
      </p>
      <p className="line-clamp-3 font-serif text-sm">{claim.claim_text}</p>
    </div>
  );
}

function Section({
  title,
  count,
  empty,
  children,
}: {
  title: string;
  count: number;
  empty: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-2">
      <h2 id={id} className="font-serif text-xl font-semibold">
        {title} <span className="text-base font-normal text-muted-foreground tabular-nums">({count})</span>
      </h2>
      {count === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="divide-y rounded-xl border bg-card">{children}</ul>
      )}
    </section>
  );
}

function Comparison({
  projectId,
  earlier,
  later,
  result,
}: {
  projectId: string;
  earlier: AuditReport;
  later: AuditReport;
  result: RunComparison;
}) {
  return (
    <div className="grid gap-8">
      <p className="text-sm" role="status">
        From the run of {when(earlier.created_at)} to the run of {when(later.created_at)}:{" "}
        <strong>{result.fixed.length} fixed</strong>, <strong>{result.new.length} new</strong>,{" "}
        <strong>{result.open.length} still open</strong>. {result.matched} of {later.claims.length} claims in the later
        run were also in the earlier one.
      </p>
      <Section title="New findings" count={result.new.length} empty="No new findings.">
        {result.new.map(({ later: claim, earlier: before }) => (
          <li key={claim.claim_id} className="grid gap-2 px-4 py-3 sm:grid-cols-[12rem_1fr]">
            <div className="grid content-start justify-items-start gap-1">
              <StatusBadge variant={variantOf(claim)} />
              <span className="text-xs text-muted-foreground">
                {before ? `Was ${variantLabel(before)}` : "A new or rewritten sentence"}
              </span>
            </div>
            <ClaimLine projectId={projectId} report={later} claim={claim} />
          </li>
        ))}
      </Section>
      <Section title="Fixed" count={result.fixed.length} empty="No finding of the earlier run was fixed.">
        {result.fixed.map(({ earlier: claim, later: after, reason }) => (
          <li key={claim.claim_id} className="grid gap-2 px-4 py-3 sm:grid-cols-[12rem_1fr]">
            <div className="grid content-start justify-items-start gap-1">
              <StatusBadge variant={after ? variantOf(after) : "supported"} label={FIXED_TEXT[reason]} />
              <span className="text-xs text-muted-foreground">Was {variantLabel(claim)}</span>
            </div>
            <ClaimLine projectId={projectId} report={after ? later : earlier} claim={after ?? claim} />
          </li>
        ))}
      </Section>
      <Section title="Still open" count={result.open.length} empty="Nothing is still open.">
        {result.open.map(({ earlier: before, later: claim, changed }) => (
          <li key={claim.claim_id} className="grid gap-2 px-4 py-3 sm:grid-cols-[12rem_1fr]">
            <div className="flex flex-wrap content-start items-center gap-1">
              {changed && (
                <>
                  <StatusBadge variant={variantOf(before)} />
                  <ArrowRight className="size-3.5 text-muted-foreground" aria-label="now" />
                </>
              )}
              <StatusBadge variant={variantOf(claim)} />
            </div>
            <ClaimLine projectId={projectId} report={later} claim={claim} />
          </li>
        ))}
      </Section>
    </div>
  );
}

const variantLabel = (claim: ReportClaim) =>
  ({
    supported: "supported",
    partial: "partially supported",
    contradicted: "contradicted",
    "not-found": "not found in the paper",
    ungrounded: "in need of review",
    remembered: "a remembered exception",
  })[variantOf(claim)];

export default function CompareRunsPage() {
  const { projectId = "", runId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const selectId = useId();

  const report = useReport(runId);
  const runs = useAudits(projectId);
  const candidates = useMemo(
    () => (report.data && runs.data ? comparableRuns(report.data, runs.data) : []),
    [report.data, runs.data],
  );
  const created = report.data ? Date.parse(report.data.created_at) : 0;
  const asked = params.get("with");
  const otherId =
    asked && candidates.some((run) => run.id === asked)
      ? asked
      : report.data
        ? (defaultOther(report.data, candidates)?.id ?? null)
        : null;
  const other = useReport(otherId);

  const compared = useMemo(() => {
    if (!report.data || !other.data) return null;
    const [earlier, later] = inOrder(report.data, other.data);
    return { earlier, later, result: compareRuns(earlier, later) };
  }, [report.data, other.data]);

  const back = (
    <Link
      to={`/projects/${projectId}/audits/${runId}`}
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" aria-hidden />
      Back to the audit
    </Link>
  );
  if (isNotFound(report.error)) {
    return (
      <AppShell title="Audit not found">
        {back}
        <NotFoundState title="Audit not found" />
      </AppShell>
    );
  }

  return (
    <AppShell title="Compare audits">
      {back}
      <div className="mt-6 grid gap-6">
        <div>
          <h1 className="font-serif text-3xl font-semibold tracking-tight">Compare audits</h1>
          {report.data && (
            <p className="mt-1 text-sm text-muted-foreground">
              Two audits of <span className="font-mono">{report.data.file_path}</span>
              {report.data.section_heading && <>, section “{report.data.section_heading}”</>}. Findings are matched
              by their sentence and cite key, so a sentence you rewrote counts as fixed, and its new wording as new.
            </p>
          )}
        </div>
        {(report.isPending || runs.isPending) && <LoadingState label="Loading the audits…" />}
        {report.isError && <ErrorState error={report.error} onRetry={() => void report.refetch()} />}
        {runs.isError && <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />}
        {report.data && report.data.status !== "COMPLETED" && (
          <EmptyState icon={GitCompareArrows} title="This audit has not finished">
            Compare it once it has.
          </EmptyState>
        )}
        {report.data?.status === "COMPLETED" && runs.data && candidates.length === 0 && (
          <EmptyState icon={GitCompareArrows} title="No other finished audit of this chapter">
            Audit the chapter again after you revise it, then compare the two.
          </EmptyState>
        )}
        {report.data?.status === "COMPLETED" && candidates.length > 0 && (
          <div className="grid max-w-md gap-1.5">
            <label htmlFor={selectId} className="text-sm font-medium">
              Compare with
            </label>
            <select
              id={selectId}
              value={otherId ?? ""}
              onChange={(event) => setParams({ with: event.target.value }, { replace: true })}
              className={selectClass}
            >
              {candidates.map((run) => (
                <option key={run.id} value={run.id}>
                  The run of {when(run.created_at)}
                  {run.claims_total !== null ? `, ${run.claims_total} claims` : ""}
                  {Date.parse(run.created_at) > created ? " (later)" : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        {other.isPending && otherId !== null && <LoadingState label="Loading the other audit…" />}
        {other.isError && <ErrorState error={other.error} onRetry={() => void other.refetch()} />}
        {compared && report.data?.status === "COMPLETED" && (
          <Comparison projectId={projectId} {...compared} />
        )}
      </div>
    </AppShell>
  );
}
