"""Whole-thesis audits (W4-01): every chapter of a thesis audited at once.

`POST /projects/{project_id}/thesis-audits` takes the thesis's main file. latex-mcp,
the one LaTeX parser, lists the files it pulls in with `\\input`, `\\include` and
`\\subfile` (`list_thesis_files`), and the route queues one ordinary audit run per
file, main file first, grouped by a `thesis_audits` row. Each run is audited,
streamed and reviewed like a single chapter's; the group adds a combined report
(`GET /projects/{project_id}/thesis-audits/{thesis_audit_id}`) with each chapter's
counts and the totals.

The limits (TDD §8): the runs of one thesis audit count as one audit toward
`concurrent_audits`, and each run reserves its own claims after extraction, so a
chapter that no longer fits this month's claims fails alone, saying so, while the
chapters before it keep their results.
"""

import uuid
from collections import Counter
from datetime import datetime
from typing import Annotated, Literal

from citeguard_contracts import EntailmentStatus
from fastapi import APIRouter
from pydantic import AfterValidator, BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.api.audits import AuditRunListItem, check_audit_limits, queue_runs, run_list_item
from app.api.deps import PublisherDep, SessionDep
from app.api.discovery import ServersDep
from app.api.errors import ApiError
from app.api.paths import BIB_SUFFIXES, MAX_PATH_LENGTH, project_relative
from app.auth.deps import CurrentUser, OwnedProject, ViewableProject
from app.db.base import generate_uuidv7
from app.db.models import AuditRun, ThesisAudit
from app.papers.discovery import DiscoveryError, thesis_files

router = APIRouter(prefix="/projects", tags=["audits"])

# A thesis audit queues at most this many chapter runs.
MAX_THESIS_FILES = 60

ThesisStatus = Literal["QUEUED", "RUNNING", "COMPLETED", "FAILED"]


def _main(value: str) -> str:
    return project_relative(value, (".tex",))


def _bib(value: str | None) -> str | None:
    return project_relative(value, BIB_SUFFIXES) if value is not None and value.strip() else None


class ThesisAuditCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    main_path: Annotated[
        str,
        Field(max_length=MAX_PATH_LENGTH, description="The thesis's main file, e.g. main.tex"),
        AfterValidator(_main),
    ]
    bib_path: Annotated[
        str | None,
        Field(default=None, max_length=MAX_PATH_LENGTH, description="e.g. references.bib"),
        AfterValidator(_bib),
    ]


class ThesisChapter(BaseModel):
    run: AuditRunListItem
    statuses: dict[EntailmentStatus, int] = Field(description="Verdicts, once COMPLETED")
    patches: int | None = Field(description="Patches raised for review, once COMPLETED")


class ThesisTotals(BaseModel):
    """Over the chapters that completed."""

    claims: int
    statuses: dict[EntailmentStatus, int]
    patches: int


class ThesisAuditOut(BaseModel):
    id: uuid.UUID
    project_id: uuid.UUID
    main_path: str
    bib_path: str | None
    missing_files: list[str] = Field(description="Included files latex-mcp could not read")
    created_at: datetime
    status: ThesisStatus = Field(
        description="QUEUED or RUNNING while any chapter is; then FAILED if one failed"
    )
    chapters: list[ThesisChapter] = Field(description="In document order, main file first")
    totals: ThesisTotals


def _status(runs: list[AuditRun]) -> ThesisStatus:
    states = {run.status for run in runs}
    if states <= {"QUEUED"}:
        return "QUEUED"
    if states & {"QUEUED", "RUNNING"}:
        return "RUNNING"
    return "FAILED" if "FAILED" in states else "COMPLETED"


def _counts(run: AuditRun) -> tuple[dict[EntailmentStatus, int], int | None]:
    summary = run.metrics_summary or {}
    if run.status != "COMPLETED":
        return {}, None
    statuses = {
        EntailmentStatus(status): count
        for status, count in (summary.get("statuses") or {}).items()
        if status in EntailmentStatus.__members__.values() and isinstance(count, int)
    }
    patches = summary.get("patches")
    return statuses, patches if isinstance(patches, int) else 0


def thesis_out(thesis: ThesisAudit, runs: list[AuditRun]) -> ThesisAuditOut:
    chapters = []
    statuses: Counter[EntailmentStatus] = Counter()
    claims = patches = 0
    for run in runs:
        counted, raised = _counts(run)
        item = run_list_item(run)
        chapters.append(ThesisChapter(run=item, statuses=counted, patches=raised))
        statuses.update(counted)
        claims += item.claims_total or 0
        patches += raised or 0
    return ThesisAuditOut(
        id=thesis.id,
        project_id=thesis.project_id,
        main_path=thesis.main_path,
        bib_path=thesis.bib_path,
        missing_files=list(thesis.missing_files),
        created_at=thesis.created_at,
        status=_status(runs),
        chapters=chapters,
        totals=ThesisTotals(claims=claims, statuses=dict(statuses), patches=patches),
    )


@router.post(
    "/{project_id}/thesis-audits",
    status_code=202,
    responses={
        409: {"description": "`audit_in_progress`: the plan's concurrent audits are running"},
        422: {"description": "`thesis_unreadable` or `too_many_files`"},
        429: {"description": "`quota_exceeded`: no claims left this month"},
        503: {"description": "latex-mcp or RabbitMQ is unavailable; nothing was queued"},
    },
)
async def create_thesis_audit(
    body: ThesisAuditCreate,
    project: OwnedProject,
    user: CurrentUser,
    db: SessionDep,
    servers: ServersDep,
    publisher: PublisherDep,
) -> ThesisAuditOut:
    if servers.latex is None:
        raise ApiError(503, "latex_unavailable", "Reading the thesis is not available here.")
    try:
        listed = await thesis_files(servers.latex, str(project.id), body.main_path)
    except DiscoveryError as error:
        if error.unreachable:
            raise ApiError(
                503, "latex_unavailable", "The thesis could not be read; try again later."
            ) from None
        raise ApiError(422, "thesis_unreadable", str(error)) from None
    if len(listed.files) > MAX_THESIS_FILES:
        raise ApiError(
            422,
            "too_many_files",
            f"The thesis includes {len(listed.files)} files; at most {MAX_THESIS_FILES} "
            "are audited at once. Audit its chapters one by one.",
        )
    await check_audit_limits(db, user)
    thesis = ThesisAudit(
        id=generate_uuidv7(),
        project_id=project.id,
        triggered_by=user.id,
        main_path=listed.main_path,
        bib_path=body.bib_path,
        missing_files=listed.missing,
    )
    db.add(thesis)
    await db.flush()
    runs = await queue_runs(
        db, publisher, project.id, user.id, listed.files, None, body.bib_path, thesis.id
    )
    await db.commit()
    await db.refresh(thesis)
    return thesis_out(thesis, runs)


@router.get(
    "/{project_id}/thesis-audits/{thesis_audit_id}",
    responses={404: {"description": "No such thesis audit in this project"}},
)
async def get_thesis_audit(
    thesis_audit_id: uuid.UUID, project: ViewableProject, db: SessionDep
) -> ThesisAuditOut:
    """Each chapter's run and counts, in document order, and the totals."""
    thesis = await db.scalar(
        select(ThesisAudit).where(
            ThesisAudit.id == thesis_audit_id, ThesisAudit.project_id == project.id
        )
    )
    if thesis is None:
        raise ApiError(404, "thesis_audit_not_found", "No such thesis audit.")
    runs = list(
        await db.scalars(
            # UUID v7 sorts by creation, and the runs were created in document order.
            select(AuditRun).where(AuditRun.thesis_audit_id == thesis.id).order_by(AuditRun.id)
        )
    )
    return thesis_out(thesis, runs)
