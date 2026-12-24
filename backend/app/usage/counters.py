"""Plans, usage counters and the limit checks (TDD §8, "Plans and limits",
"Counting usage", "Where each limit is checked"; W4-11).

A counter is one `usage_counters` row per user, metric and period, so a new
month or day starts at zero without a scheduled job. Every check-and-increment
locks the row (`INSERT … ON CONFLICT DO NOTHING`, then `SELECT … FOR UPDATE`)
inside the caller's transaction, so two requests cannot both take the last
unit; the caller commits.
"""

import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Final, cast

from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import AuditRun, Paper, Plan, Project, UsageCounter, UsageMetric, User
from app.db.repositories import PlanRepository

# What each metric is called in a message, and how long its period is.
NOUNS: Final[dict[UsageMetric, str]] = {
    "claims": "claims audited",
    "papers": "papers added",
    "lookups": "paper lookups",
}
DAILY: Final[frozenset[UsageMetric]] = frozenset({"lookups"})


def period_of(metric: UsageMetric, now: datetime | None = None) -> str:
    """`YYYY-MM` for a monthly metric, `YYYY-MM-DD` for a daily one, in UTC."""
    day = (now or datetime.now(UTC)).astimezone(UTC).date()
    return day.isoformat() if metric in DAILY else day.strftime("%Y-%m")


def resets_at(metric: UsageMetric, now: datetime | None = None) -> datetime:
    """When the period of `now` ends: the next UTC midnight or the next month's first."""
    day = (now or datetime.now(UTC)).astimezone(UTC).date()
    if metric in DAILY:
        start = day + timedelta(days=1)
    else:
        start = date(day.year + day.month // 12, day.month % 12 + 1, 1)
    return datetime.combine(start, time(), tzinfo=UTC)


@dataclass
class QuotaExceeded(Exception):
    """`requested` more units of `metric` would pass `limit`; `used` are used."""

    metric: UsageMetric
    limit: int
    used: int
    requested: int
    resets_at: datetime

    def __str__(self) -> str:
        left = max(self.limit - self.used, 0)
        need = (
            f"This needs {self.requested}, and {left} of your {self.limit} "
            if self.requested > 1
            else f"You have used {self.used} of your {self.limit} "
        )
        when = "today" if self.metric in DAILY else "this month"
        rest = "are left" if self.requested > 1 else ""
        return (
            f"{need}{NOUNS[self.metric]} {when}{' ' + rest if rest else ''}. "
            f"The limit resets on {self.resets_at:%Y-%m-%d} (UTC)."
        )


async def plan_of(db: AsyncSession, user: User) -> Plan:
    plan = await PlanRepository(db).get_by_name(user.plan)
    assert plan is not None  # users.plan references plans.name
    return plan


async def used(
    db: AsyncSession, user_id: uuid.UUID, metric: UsageMetric, now: datetime | None = None
) -> int:
    value = await db.scalar(
        select(UsageCounter.used).where(
            UsageCounter.user_id == user_id,
            UsageCounter.metric == metric,
            UsageCounter.period == period_of(metric, now),
        )
    )
    return value or 0


async def used_by(
    db: AsyncSession, user_ids: list[uuid.UUID], now: datetime | None = None
) -> dict[uuid.UUID, dict[UsageMetric, int]]:
    """Each user's use of every metric in the current period, zero when unused."""
    metrics: tuple[UsageMetric, ...] = ("claims", "papers", "lookups")
    found: dict[uuid.UUID, dict[UsageMetric, int]] = {
        user_id: dict.fromkeys(metrics, 0) for user_id in user_ids
    }
    if not user_ids:
        return found
    periods = [
        (UsageCounter.metric == metric) & (UsageCounter.period == period_of(metric, now))
        for metric in metrics
    ]
    rows = await db.execute(
        select(UsageCounter.user_id, UsageCounter.metric, UsageCounter.used).where(
            UsageCounter.user_id.in_(user_ids), or_(*periods)
        )
    )
    for user_id, metric, value in rows:
        found[user_id][cast(UsageMetric, metric)] = value
    return found


async def take(
    db: AsyncSession,
    user_id: uuid.UUID,
    metric: UsageMetric,
    amount: int,
    limit: int | None,
    now: datetime | None = None,
) -> str:
    """Count `amount` units, or raise QuotaExceeded and count nothing. A limit of
    None counts without refusing. Returns the period the units were counted in."""
    period = period_of(metric, now)
    await db.execute(
        insert(UsageCounter)
        .values(user_id=user_id, metric=metric, period=period, used=0)
        .on_conflict_do_nothing(index_elements=["user_id", "metric", "period"])
    )
    counter = await db.scalar(
        select(UsageCounter)
        .where(
            UsageCounter.user_id == user_id,
            UsageCounter.metric == metric,
            UsageCounter.period == period,
        )
        .with_for_update()
    )
    assert counter is not None
    if limit is not None and counter.used + amount > limit:
        raise QuotaExceeded(metric, limit, counter.used, amount, resets_at(metric, now))
    counter.used += amount
    await db.flush()
    return period


async def give_back(
    db: AsyncSession, user_id: uuid.UUID, metric: UsageMetric, amount: int, period: str
) -> None:
    """Return `amount` units counted in `period` (never below zero)."""
    if amount <= 0:
        return
    await db.execute(
        update(UsageCounter)
        .where(
            UsageCounter.user_id == user_id,
            UsageCounter.metric == metric,
            UsageCounter.period == period,
        )
        .values(used=func.greatest(UsageCounter.used - amount, 0)),
        execution_options={"synchronize_session": "fetch"},
    )


async def lock_user(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Serialise the count-then-create checks of one user (projects, audits)."""
    await db.execute(select(User.id).where(User.id == user_id).with_for_update())


async def active_audits(db: AsyncSession, user_id: uuid.UUID) -> int:
    """The user's audits `QUEUED` or `RUNNING`. The chapters of a whole-thesis
    audit (W4-01) count as one audit together."""
    count = await db.scalar(
        select(func.count(func.distinct(func.coalesce(AuditRun.thesis_audit_id, AuditRun.id))))
        .select_from(AuditRun)
        .where(AuditRun.triggered_by == user_id, AuditRun.status.in_(("QUEUED", "RUNNING")))
    )
    return count or 0


async def owned_projects(db: AsyncSession, user_id: uuid.UUID) -> int:
    count = await db.scalar(
        select(func.count()).select_from(Project).where(Project.owner_id == user_id)
    )
    return count or 0


async def project_papers(db: AsyncSession, project_id: uuid.UUID) -> int:
    count = await db.scalar(
        select(func.count()).select_from(Paper).where(Paper.project_id == project_id)
    )
    return count or 0


async def check_paper_room(db: AsyncSession, project_id: uuid.UUID, plan: Plan, new: int) -> None:
    """Raises ProjectFull when `new` more papers would pass the plan's per-project limit."""
    limit = plan.max_papers_per_project
    if limit is not None and await project_papers(db, project_id) + new > limit:
        raise ProjectFull(limit)


class ProjectFull(Exception):
    def __init__(self, limit: int) -> None:
        super().__init__(f"A project can hold at most {limit} papers on your plan.")
        self.limit = limit
