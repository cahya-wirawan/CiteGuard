"""The caller's usage and limits (TDD §8, "Routes"; W4-11), and the API's side
of the limit checks: `quota_error` turns a QuotaExceeded into the problem
document every limited route answers with."""

from datetime import UTC, datetime

from fastapi import APIRouter
from pydantic import BaseModel

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth.deps import CurrentUser
from app.db.models import UsageMetric
from app.usage import counters

router = APIRouter(tags=["usage"])


def quota_error(error: counters.QuotaExceeded) -> ApiError:
    """`429 quota_exceeded` with what ran out and when it resets."""
    wait = max(int((error.resets_at - datetime.now(UTC)).total_seconds()), 1)
    return ApiError(
        429,
        "quota_exceeded",
        str(error),
        extra={
            "metric": error.metric,
            "limit": error.limit,
            "used": error.used,
            "resets_at": error.resets_at.isoformat(),
        },
        headers={"Retry-After": str(wait)},
    )


class Counted(BaseModel):
    """A limit counted per period: `limit` is null when there is none."""

    limit: int | None
    used: int
    period: str
    resets_at: datetime


class Current(BaseModel):
    """A limit on what exists at once."""

    limit: int | None
    used: int


class UsageOut(BaseModel):
    plan: str
    claims: Counted
    papers: Counted
    lookups: Counted
    projects: Current
    concurrent_audits: Current
    max_papers_per_project: int | None


@router.get("/usage")
async def get_usage(user: CurrentUser, db: SessionDep) -> UsageOut:
    plan = await counters.plan_of(db, user)
    now = datetime.now(UTC)

    async def counted(metric: UsageMetric, limit: int | None) -> Counted:
        return Counted(
            limit=limit,
            used=await counters.used(db, user.id, metric, now),
            period=counters.period_of(metric, now),
            resets_at=counters.resets_at(metric, now),
        )

    return UsageOut(
        plan=plan.name,
        claims=await counted("claims", plan.claims_per_month),
        papers=await counted("papers", plan.papers_per_month),
        lookups=await counted("lookups", plan.lookups_per_day),
        projects=Current(limit=plan.max_projects, used=await counters.owned_projects(db, user.id)),
        concurrent_audits=Current(
            limit=plan.concurrent_audits, used=await counters.active_audits(db, user.id)
        ),
        max_papers_per_project=plan.max_papers_per_project,
    )
