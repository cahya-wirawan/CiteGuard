import { ArrowLeft, CircleAlert, FileWarning } from "lucide-react";
import { Link, useParams } from "react-router";

import { STATUS_LABEL, VARIANT_OF } from "@/audit/claims";
import { RunStatus, when } from "@/audit/ProjectAudits";
import type { EntailmentStatus } from "@/audit/report";
import { active, RUNS_POLL_MS, useThesisAudit } from "@/audit/runs";
import { StatusBadge } from "@/audit/StatusBadge";
import { AppShell } from "@/components/AppShell";
import { ErrorState, isNotFound, LoadingState, NotFoundState } from "@/components/states";
import { WorkerNotice } from "@/components/WorkerNotice";
import type { ThesisAudit, ThesisChapter } from "@/lib/api";
import { useWaitingForWorker } from "@/lib/workers";
import { useProject } from "@/projects/queries";

/* Worst first, as the workbench orders a sentence's claims. */
const ORDER: EntailmentStatus[] = ["CONTRADICTED", "PARTIALLY_SUPPORTED", "NOT_FOUND", "SUPPORTED"];

function Verdicts({ statuses }: { statuses: Partial<Record<EntailmentStatus, number>> }) {
  const shown = ORDER.filter((status) => (statuses[status] ?? 0) > 0);
  if (shown.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Verdicts">
      {shown.map((status) => (
        <li key={status}>
          <StatusBadge
            variant={VARIANT_OF[status]}
            label={`${statuses[status]} ${STATUS_LABEL[status].toLowerCase()}`}
          />
        </li>
      ))}
    </ul>
  );
}

function ChapterRow({ projectId, chapter, main }: { projectId: string; chapter: ThesisChapter; main: boolean }) {
  const { run } = chapter;
  return (
    <tr className="border-t align-top">
      <th scope="row" className="px-4 py-3 text-left font-normal">
        <Link
          to={`/projects/${projectId}/audits/${run.id}`}
          className="font-mono text-sm break-all underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
        >
          {run.file_path}
        </Link>
        {main && <span className="ml-2 text-xs text-muted-foreground">(main file)</span>}
        {run.error && <p className="mt-1 text-xs text-status-contradicted">{run.error}</p>}
      </th>
      <td className="px-4 py-3">
        <RunStatus status={run.status} />
      </td>
      <td className="px-4 py-3 text-right tabular-nums">{run.claims_total ?? "–"}</td>
      <td className="px-4 py-3">
        <Verdicts statuses={chapter.statuses} />
      </td>
      <td className="px-4 py-3 text-right tabular-nums">{chapter.patches ?? "–"}</td>
    </tr>
  );
}

function Summary({ thesis }: { thesis: ThesisAudit }) {
  const done = thesis.chapters.filter((chapter) => !active(chapter.run)).length;
  const failed = thesis.chapters.filter((chapter) => chapter.run.status === "FAILED").length;
  const total = thesis.chapters.length;
  return (
    <section aria-labelledby="totals-heading" className="grid gap-3 rounded-xl border bg-card p-5">
      <h2 id="totals-heading" className="sr-only">
        Totals
      </h2>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <RunStatus status={thesis.status} />
        <span>
          {done} of {total} {total === 1 ? "file" : "files"} done
          {failed > 0 && `, ${failed} failed`}
        </span>
        <span className="text-muted-foreground">Started {when(thesis.created_at)}</span>
      </p>
      <p className="text-sm">
        <span className="font-serif text-2xl font-semibold tabular-nums">{thesis.totals.claims}</span>{" "}
        claims checked, {thesis.totals.patches} {thesis.totals.patches === 1 ? "patch" : "patches"} to
        review
      </p>
      <Verdicts statuses={thesis.totals.statuses} />
    </section>
  );
}

/**
 * A whole-thesis audit (W4-01): each file the main file includes, audited as its
 * own run, with its counts, and the totals. Each file opens in the workbench,
 * where its claims and patches are reviewed. Fetched again while a file is
 * queued or running.
 */
export function ThesisAuditPage({ pollMs = RUNS_POLL_MS }: { pollMs?: number }) {
  const { projectId = "", thesisAuditId = "" } = useParams();
  const project = useProject(projectId);
  const thesis = useThesisAudit(projectId, thesisAuditId, pollMs);
  const running = thesis.data?.status === "QUEUED" || thesis.data?.status === "RUNNING";
  const waiting = useWaitingForWorker("audit", running);
  const notFound = isNotFound(project.error) || isNotFound(thesis.error);

  return (
    <AppShell title={notFound ? "Audit not found" : `Whole thesis · ${project.data?.title ?? "Project"}`}>
      <Link
        to={`/projects/${projectId}`}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {project.data?.title ?? "Project"}
      </Link>
      {notFound ? (
        <NotFoundState title="Audit not found" />
      ) : (
        <div className="mt-6 grid gap-6">
          <div>
            <h1 className="font-serif text-3xl font-semibold tracking-tight">Whole-thesis audit</h1>
            {thesis.data && (
              <p className="mt-1 text-sm text-muted-foreground">
                From <span className="font-mono">{thesis.data.main_path}</span>
                {thesis.data.bib_path && (
                  <>
                    {" "}
                    with <span className="font-mono">{thesis.data.bib_path}</span>
                  </>
                )}
                . Open a file to review its claims and patches.
              </p>
            )}
          </div>
          {thesis.isPending && <LoadingState label="Loading the audit…" />}
          {thesis.isError && <ErrorState error={thesis.error} onRetry={() => void thesis.refetch()} />}
          {waiting && <WorkerNotice worker="audit" />}
          {thesis.data && (
            <>
              <Summary thesis={thesis.data} />
              {thesis.data.missing_files.length > 0 && (
                <div
                  role="note"
                  className="flex gap-2 rounded-md border border-status-partial/40 bg-status-partial-soft p-3 text-sm"
                >
                  <FileWarning className="mt-0.5 size-4 shrink-0 text-status-partial" aria-hidden />
                  <div>
                    <p>These included files are not in the project, so they were not audited:</p>
                    <ul className="mt-1 grid gap-0.5">
                      {thesis.data.missing_files.map((path) => (
                        <li key={path} className="font-mono text-xs break-all">
                          {path}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
              {thesis.data.chapters.some((chapter) => chapter.run.status === "FAILED") && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <CircleAlert className="size-4 text-status-contradicted" aria-hidden />
                  A failed file does not stop the others; start it again from the project page.
                </p>
              )}
              <div className="overflow-x-auto rounded-xl border bg-card">
                <table className="w-full text-sm">
                  <caption className="sr-only">Files of the thesis, in document order</caption>
                  <thead className="text-xs text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-2 text-left font-medium">
                        File
                      </th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">
                        Status
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Claims
                      </th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">
                        Verdicts
                      </th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">
                        Patches
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {thesis.data.chapters.map((chapter, index) => (
                      <ChapterRow
                        key={chapter.run.id}
                        projectId={projectId}
                        chapter={chapter}
                        main={index === 0}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </AppShell>
  );
}

export default ThesisAuditPage;
