/* An audit's report to keep or send, /projects/:projectId/audits/:runId/report
   (W4-01). The page is the printable report: "Print or save as PDF" uses the
   browser's own print dialog, and the app's navigation and the buttons are not
   printed. The same content downloads as Markdown (`src/audit/exportReport.ts`),
   and the accepted fixes as one `.patch` made against the chapter's current text
   (`src/audit/patchset.ts`). Everything is built in the browser from the report
   and the chapter; nothing new is asked of the API. */

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, FileDown, FileDiff, Printer } from "lucide-react";
import { type ReactNode, useEffect, useMemo } from "react";
import { Link, useParams } from "react-router";

import { STATUS_LABEL, VARIANT_OF, variantOf, verdictVariant, VARIANT_LABEL } from "@/audit/claims";
import {
  day,
  lines,
  outline,
  REVIEW_LABEL,
  reportFileName,
  reportMarkdown,
  sourceOf,
} from "@/audit/exportReport";
import { acceptedPatchSet, SKIP_TEXT } from "@/audit/patchset";
import type { AuditReport, ReportClaim } from "@/audit/report";
import { auditReportKey } from "@/audit/review";
import { StatusBadge } from "@/audit/StatusBadge";
import { AppShell } from "@/components/AppShell";
import { ErrorState, isNotFound, LoadingState, NotFoundState } from "@/components/states";
import { Button } from "@/components/ui/button";
import { api, ApiError } from "@/lib/api";
import { downloadText } from "@/lib/download";
import { fileSourceKey } from "@/pages/AuditRunPage";
import { useProject } from "@/projects/queries";

/** Paper is white: the dark theme is set aside while printing. */
function usePrintInLight() {
  useEffect(() => {
    const root = document.documentElement;
    let wasDark = false;
    const before = () => {
      wasDark = root.classList.contains("dark");
      root.classList.remove("dark");
    };
    const after = () => {
      if (wasDark) root.classList.add("dark");
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
    };
  }, []);
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[8rem_1fr] sm:gap-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

function Finding({ claim }: { claim: ReportClaim }) {
  const patch = claim.patch;
  return (
    <article className="grid gap-3 border-t pt-5 break-inside-avoid-page">
      <h3 className="flex flex-wrap items-center gap-2 text-base font-semibold">
        {lines(claim)}
        <StatusBadge variant={variantOf(claim)} />
        <span className="font-mono text-sm font-normal">{claim.cite_key}</span>
      </h3>
      <blockquote className="border-l-2 pl-4 font-serif text-base leading-relaxed">{claim.claim_text}</blockquote>
      <dl className="grid gap-2">
        {claim.ungrounded && (
          <Field label="Needs review">
            The verdict was {STATUS_LABEL[claim.status].toLowerCase()}, but its quote was not found verbatim in the
            paper{claim.ungrounded_reason ? `: ${claim.ungrounded_reason}` : ""}. Check it by hand.
          </Field>
        )}
        {claim.exact_source_quote && (
          <Field label="Source">
            <span className="font-serif">“{claim.exact_source_quote}”</span>{" "}
            <span className="text-muted-foreground">({sourceOf(claim)})</span>
          </Field>
        )}
        {claim.numeric_mismatch && <Field label="Numbers">{claim.numeric_mismatch}</Field>}
        {claim.graph_conflict_detected && (
          <Field label="Knowledge graph">Another paper in the corpus reports a different value.</Field>
        )}
        {claim.reasoning && <Field label="Why">{claim.reasoning}</Field>}
        {patch && (
          <Field label={`Fix (${REVIEW_LABEL[patch.review_state]})`}>
            <p>{patch.rationale}</p>
            {patch.unified_diff && (
              <pre className="mt-2 overflow-x-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap print:overflow-visible">
                {patch.unified_diff}
              </pre>
            )}
            {patch.candidate_citations.length > 0 && (
              <ul className="mt-2 grid gap-1">
                {patch.candidate_citations.map((candidate) => (
                  <li key={`${candidate.title}-${candidate.doi ?? candidate.arxiv_id ?? ""}`}>
                    Could cite <span className="font-serif">{candidate.title}</span>
                    {candidate.year ? ` (${candidate.year})` : ""}
                    {candidate.doi ? `, doi:${candidate.doi}` : candidate.arxiv_id ? `, arXiv:${candidate.arxiv_id}` : ""}
                  </li>
                ))}
              </ul>
            )}
          </Field>
        )}
      </dl>
    </article>
  );
}

function Report({ report, projectTitle }: { report: AuditReport; projectTitle?: string }) {
  const shape = outline(report);
  return (
    <article className="grid gap-8">
      <header className="grid gap-2">
        <h1 className="font-serif text-3xl font-semibold tracking-tight">
          Citation audit of <span className="font-mono text-2xl break-all">{report.file_path}</span>
        </h1>
        <p className="text-sm text-muted-foreground">
          {projectTitle && <>{projectTitle}. </>}
          {report.section_heading && <>Section “{report.section_heading}”. </>}
          Audited {day(report.completed_at ?? report.created_at)}, {report.claims.length}{" "}
          {report.claims.length === 1 ? "claim" : "claims"}.
          {report.status !== "COMPLETED" && " The audit has not finished: this report shows the claims checked so far."}
        </p>
      </header>
      <section aria-labelledby="report-summary" className="grid gap-3">
        <h2 id="report-summary" className="font-serif text-xl font-semibold">
          Summary
        </h2>
        <ul className="flex flex-wrap gap-1.5" aria-label="Verdicts">
          {shape.statuses.map((row) => (
            <li key={row.status}>
              <StatusBadge variant={VARIANT_OF[row.status]} label={`${row.count} ${STATUS_LABEL[row.status].toLowerCase()}`} />
            </li>
          ))}
        </ul>
        <p className="text-sm">
          {shape.findings.length} {shape.findings.length === 1 ? "finding" : "findings"}. Suggested fixes:{" "}
          {shape.patches.ACCEPTED} accepted, {shape.patches.DISMISSED} dismissed, {shape.patches.PENDING} not reviewed.
        </p>
      </section>
      <section aria-labelledby="report-findings" className="grid gap-5">
        <h2 id="report-findings" className="font-serif text-xl font-semibold">
          Findings
        </h2>
        {shape.findings.length === 0 ? (
          <p className="text-sm text-muted-foreground">No findings.</p>
        ) : (
          shape.findings.map((claim) => <Finding key={claim.claim_id} claim={claim} />)
        )}
      </section>
      {shape.remembered.length > 0 && (
        <section aria-labelledby="report-remembered" className="grid gap-3">
          <h2 id="report-remembered" className="font-serif text-xl font-semibold">
            Remembered exceptions
          </h2>
          <p className="text-sm text-muted-foreground">Findings the author has marked as exceptions; they are not raised.</p>
          <ul className="grid gap-2 text-sm">
            {shape.remembered.map((claim) => (
              <li key={claim.claim_id}>
                {lines(claim)}, <span className="font-mono">{claim.cite_key}</span>:{" "}
                <span className="font-serif">{claim.claim_text}</span> ({VARIANT_LABEL[verdictVariant(claim)]})
              </li>
            ))}
          </ul>
        </section>
      )}
      {shape.supported.length > 0 && (
        <section aria-labelledby="report-supported" className="grid gap-3">
          <h2 id="report-supported" className="font-serif text-xl font-semibold">
            Supported claims
          </h2>
          <table className="w-full text-sm">
            <caption className="sr-only">Supported claims, in document order</caption>
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 text-right font-medium">
                  Line
                </th>
                <th scope="col" className="py-1 pr-3 font-medium">
                  Cite key
                </th>
                <th scope="col" className="py-1 font-medium">
                  Claim
                </th>
              </tr>
            </thead>
            <tbody>
              {shape.supported.map((claim) => (
                <tr key={claim.claim_id} className="border-t align-top break-inside-avoid">
                  <td className="py-1.5 pr-3 text-right tabular-nums">{claim.line_start}</td>
                  <td className="py-1.5 pr-3 font-mono text-xs">{claim.cite_key}</td>
                  <td className="py-1.5 font-serif">{claim.claim_text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      <p className="border-t pt-4 text-xs text-muted-foreground">
        Made by CiteGuard. Every verdict other than “not found” quotes the paper verbatim; check each finding before you
        change the thesis.
      </p>
    </article>
  );
}

export default function AuditReportPage() {
  const { projectId = "", runId = "" } = useParams();
  usePrintInLight();
  const project = useProject(projectId);
  const report = useQuery({ queryKey: auditReportKey(runId), queryFn: () => api.auditReport(runId) });
  const accepted = report.data?.claims.some((claim) => claim.patch?.review_state === "ACCEPTED") ?? false;
  const filePath = report.data?.file_path ?? "";
  const source = useQuery({
    queryKey: fileSourceKey(projectId, filePath),
    queryFn: () => api.fileSource(projectId, filePath),
    enabled: accepted,
    staleTime: Infinity,
    retry: (failures, error) => !(error instanceof ApiError) && failures < 2,
  });
  const patchSet = useMemo(
    () => (report.data && source.data ? acceptedPatchSet(filePath, source.data.content, report.data.claims) : null),
    [report.data, source.data, filePath],
  );

  const back = (
    <Link
      to={`/projects/${projectId}/audits/${runId}`}
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground print:hidden"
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
  const data = report.data;
  return (
    <AppShell title={data ? `Report · ${data.file_path}` : "Report"}>
      {back}
      {report.isPending && <LoadingState label="Loading the report…" className="mt-6" />}
      {report.isError && <ErrorState error={report.error} onRetry={() => void report.refetch()} className="mt-6" />}
      {data && (
        <>
          <div className="mt-4 mb-8 grid gap-3 rounded-xl border bg-card p-4 print:hidden">
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => window.print()}>
                <Printer aria-hidden />
                Print or save as PDF
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  downloadText(reportFileName(data, "md"), reportMarkdown(data, project.data?.title), "text/markdown")
                }
              >
                <FileDown aria-hidden />
                Download Markdown
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={!patchSet?.text}
                onClick={() => patchSet?.text && downloadText(reportFileName(data, "patch"), patchSet.text, "text/x-diff")}
              >
                <FileDiff aria-hidden />
                Download accepted fixes
                {patchSet && patchSet.applied.length > 0 ? ` (${patchSet.applied.length})` : ""}
              </Button>
            </div>
            <div className="grid gap-1 text-xs text-muted-foreground" aria-live="polite">
              {!accepted && <p>No fix is accepted yet. Accept fixes in the audit to download them as one .patch.</p>}
              {accepted && source.isPending && <p>Reading the chapter to combine the accepted fixes…</p>}
              {accepted && source.isError && (
                <p role="alert" className="text-status-partial">
                  The chapter's text is not available, so the accepted fixes cannot be combined. Each fix can still be
                  downloaded from the audit.
                </p>
              )}
              {patchSet && patchSet.applied.length > 0 && (
                <p>
                  One .patch with {patchSet.applied.length} accepted {patchSet.applied.length === 1 ? "fix" : "fixes"},
                  against the chapter as it is now. Apply it from the project's folder with{" "}
                  <code className="font-mono">git apply</code> or <code className="font-mono">patch -p1</code>.
                </p>
              )}
              {patchSet?.skipped.map(({ claim, reason }) => (
                <p key={claim.claim_id} className="text-status-partial">
                  Left out: the fix for {lines(claim).toLowerCase()} ({claim.cite_key}), because {SKIP_TEXT[reason]}.
                  Apply it by hand from the audit.
                </p>
              ))}
            </div>
          </div>
          <Report report={data} projectTitle={project.data?.title} />
        </>
      )}
    </AppShell>
  );
}
