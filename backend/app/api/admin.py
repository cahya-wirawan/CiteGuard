"""The administration routes (TDD §8, "Routes"; W4-11): accounts, plans and a
month's usage, for admins only. Everyone else gets the 404 of a route that does not exist.

Admins see accounts and their usage, never another user's projects, files,
papers or reports: `OwnedProject` stays the only way into a project.

The changes go through the same functions as `python -m app.auth.admin`
(`app.auth.accounts`, `app.usage.plans`), so the rules are the same: the last
active admin can be neither demoted nor suspended, and suspending revokes the
user's sessions and fails their queued audits. An admin cannot change their
own status or role here, so nobody locks themselves out from the page.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth import accounts
from app.auth.deps import AdminUser
from app.db.models import (
    PLAN_LIMITS,
    ModelTier,
    Plan,
    UsageCounter,
    UsageEvent,
    UsageKind,
    User,
    UserRole,
    UserStatus,
)
from app.db.repositories import PlanRepository, UserRepository
from app.usage import counters, plans

router = APIRouter(prefix="/admin", tags=["admin"])

NOT_FOUND: dict[int | str, dict[str, Any]] = {
    404: {"description": "Not an admin, or no such user or plan"}
}


class UsageNow(BaseModel):
    """What the user used in the current periods: claims and papers this month,
    lookups today (UTC)."""

    claims: int
    papers: int
    lookups: int


class AdminUserOut(BaseModel):
    id: uuid.UUID
    email: str
    display_name: str | None
    auth_provider: str
    status: UserStatus
    role: UserRole
    plan: str
    created_at: datetime
    last_login_at: datetime | None = Field(description="Last login or registration; null if never")
    last_seen_at: datetime | None = Field(
        description="Last use of a session, within 15 minutes; null if never"
    )
    usage: UsageNow


class AdminUserList(BaseModel):
    items: list[AdminUserOut] = Field(description="Newest first")
    total: int = Field(description="Users matching the filter, on every page")


class UserChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # `pending` is where sign-up puts an account; an admin activates or suspends.
    status: Literal["active", "suspended"] | None = None
    role: UserRole | None = None
    plan: str | None = None


PlanName = Annotated[
    str, StringConstraints(strip_whitespace=True, pattern=r"^[a-z0-9][a-z0-9-]{0,39}$")
]
Limit = Annotated[int, Field(ge=0)]


class PlanOut(BaseModel):
    id: uuid.UUID
    name: str
    claims_per_month: int | None
    papers_per_month: int | None
    max_projects: int | None
    max_papers_per_project: int | None
    lookups_per_day: int | None
    concurrent_audits: int
    users: int = Field(description="Accounts on this plan")


class PlanList(BaseModel):
    items: list[PlanOut] = Field(description="By name")


class PlanCreate(BaseModel):
    """A new plan. A limit left out or null is no limit."""

    model_config = ConfigDict(extra="forbid")

    name: PlanName
    claims_per_month: Limit | None = None
    papers_per_month: Limit | None = None
    max_projects: Limit | None = None
    max_papers_per_project: Limit | None = None
    lookups_per_day: Limit | None = None
    concurrent_audits: Annotated[int, Field(ge=1)] = 1


class PlanChange(BaseModel):
    """Only the fields sent change; a limit sent as null is removed."""

    model_config = ConfigDict(extra="forbid")

    name: PlanName | None = None
    claims_per_month: Limit | None = None
    papers_per_month: Limit | None = None
    max_projects: Limit | None = None
    max_papers_per_project: Limit | None = None
    lookups_per_day: Limit | None = None
    concurrent_audits: Annotated[int, Field(ge=1)] | None = None


async def _users_out(db: SessionDep, users: list[User]) -> list[AdminUserOut]:
    usage = await counters.used_by(db, [user.id for user in users], datetime.now(UTC))
    return [
        AdminUserOut(
            id=user.id,
            email=user.email,
            display_name=user.display_name,
            auth_provider=user.auth_provider,
            status=user.status,  # type: ignore[arg-type]  # checked by the database
            role=user.role,  # type: ignore[arg-type]
            plan=user.plan,
            created_at=user.created_at,
            last_login_at=user.last_login_at,
            last_seen_at=user.last_seen_at,
            usage=UsageNow(**usage[user.id]),
        )
        for user in users
    ]


@router.get("/users", responses=NOT_FOUND)
async def list_users(
    admin: AdminUser,
    db: SessionDep,
    status: UserStatus | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> AdminUserList:
    query = select(User)
    if status is not None:
        query = query.where(User.status == status)
    total = await db.scalar(select(func.count()).select_from(query.subquery()))
    # UUID v7 sorts by creation time.
    users = list(await db.scalars(query.order_by(User.id.desc()).limit(limit).offset(offset)))
    return AdminUserList(items=await _users_out(db, users), total=total or 0)


@router.patch(
    "/users/{user_id}",
    responses={
        **NOT_FOUND,
        409: {"description": "`last_admin`, `own_account` or `account_not_active`"},
        422: {"description": "`unknown_plan`, or an invalid body"},
    },
)
async def change_user(
    user_id: uuid.UUID, body: UserChange, admin: AdminUser, db: SessionDep
) -> AdminUserOut:
    user = await UserRepository(db).get(user_id)
    if user is None:
        raise ApiError(404, "user_not_found", "No such user.")
    if user.id == admin.id and (body.status is not None or body.role is not None):
        raise ApiError(
            409,
            "own_account",
            "You cannot change your own status or role; ask another admin.",
        )
    try:
        # Status first, so that one request can activate an account and make it an admin.
        if body.status == "active" and user.status != "active":
            await accounts.activate(db, user)
        elif body.status == "suspended" and user.status != "suspended":
            await accounts.suspend(db, user)
        if body.role is not None and body.role != user.role:
            await accounts.set_role(db, user, body.role)
        if body.plan is not None and body.plan != user.plan:
            await plans.assign(db, user, body.plan)
    except accounts.LastAdmin as error:
        raise ApiError(409, "last_admin", str(error)) from None
    except plans.UnknownPlan as error:
        raise ApiError(422, "unknown_plan", str(error)) from None
    except accounts.AccountError as error:
        raise ApiError(409, "account_not_active", str(error)) from None
    await db.commit()
    await db.refresh(user)
    return (await _users_out(db, [user]))[0]


async def _plans_out(db: SessionDep, found: list[Plan]) -> list[PlanOut]:
    rows = await db.execute(select(User.plan, func.count()).group_by(User.plan))
    users: dict[str, int] = {name: count for name, count in rows}
    return [
        PlanOut(
            id=plan.id,
            name=plan.name,
            **{limit: getattr(plan, limit) for limit in PLAN_LIMITS},
            concurrent_audits=plan.concurrent_audits,
            users=users.get(plan.name, 0),
        )
        for plan in found
    ]


@router.get("/plans", responses=NOT_FOUND)
async def list_plans(admin: AdminUser, db: SessionDep) -> PlanList:
    return PlanList(items=await _plans_out(db, await plans.all_plans(db)))


def _plan_exists(name: str) -> ApiError:
    return ApiError(409, "plan_exists", f"A plan called {name!r} exists already.")


@router.post(
    "/plans", status_code=201, responses={**NOT_FOUND, 409: {"description": "`plan_exists`"}}
)
async def create_plan(body: PlanCreate, admin: AdminUser, db: SessionDep) -> PlanOut:
    if await PlanRepository(db).get_by_name(body.name) is not None:
        raise _plan_exists(body.name)
    limits = {limit: getattr(body, limit) for limit in PLAN_LIMITS}
    plan, _ = await plans.set_limits(db, body.name, limits, body.concurrent_audits)
    try:
        await db.commit()
    except IntegrityError:
        raise _plan_exists(body.name) from None
    return (await _plans_out(db, [plan]))[0]


@router.patch("/plans/{plan_id}", responses={**NOT_FOUND, 409: {"description": "`plan_exists`"}})
async def change_plan(
    plan_id: uuid.UUID, body: PlanChange, admin: AdminUser, db: SessionDep
) -> PlanOut:
    plan = await PlanRepository(db).get(plan_id)
    if plan is None:
        raise ApiError(404, "plan_not_found", "No such plan.")
    sent = body.model_fields_set
    if "concurrent_audits" in sent and body.concurrent_audits is None:
        raise ApiError(422, "invalid_plan", "A plan runs at least one audit at a time.")
    if body.name is not None and body.name != plan.name:
        if await PlanRepository(db).get_by_name(body.name) is not None:
            raise _plan_exists(body.name)
        # users.plan follows through ON UPDATE CASCADE.
        plan.name = body.name
        await db.flush()
    limits = {limit: getattr(body, limit) for limit in PLAN_LIMITS if limit in sent}
    plan, _ = await plans.set_limits(db, plan.name, limits, body.concurrent_audits)
    try:
        await db.commit()
    except IntegrityError:
        raise _plan_exists(plan.name) from None
    await db.refresh(plan)
    return (await _plans_out(db, [plan]))[0]


# --- usage --------------------------------------------------------------------

Period = Annotated[str, Query(pattern=r"^\d{4}-(0[1-9]|1[0-2])$", description="YYYY-MM (UTC)")]


class TokenUse(BaseModel):
    kind: UsageKind
    tier: ModelTier
    calls: int
    prompt_tokens: int
    completion_tokens: int


class AccountUsage(BaseModel):
    user_id: uuid.UUID
    email: str
    plan: str
    claims: int
    papers: int
    lookups: int = Field(description="Summed over the month's days")
    tokens: list[TokenUse] = Field(description="By kind and model tier")


class UsageReport(BaseModel):
    period: str
    items: list[AccountUsage] = Field(description="Most tokens first")


def month_bounds(period: str) -> tuple[datetime, datetime]:
    year, month = (int(part) for part in period.split("-"))
    start = datetime(year, month, 1, tzinfo=UTC)
    end = datetime(year + month // 12, month % 12 + 1, 1, tzinfo=UTC)
    return start, end


@router.get("/usage", responses=NOT_FOUND)
async def usage_report(
    admin: AdminUser, db: SessionDep, period: Period | None = None
) -> UsageReport:
    """What each account used in one month: the counted claims, papers and
    lookups, and the model tokens the workers recorded (TDD §8, "Counting
    usage"). Only accounts that used something are listed."""
    period = period or datetime.now(UTC).strftime("%Y-%m")
    start, end = month_bounds(period)
    counted: dict[uuid.UUID, dict[str, int]] = {}
    rows = await db.execute(
        select(UsageCounter.user_id, UsageCounter.metric, func.sum(UsageCounter.used))
        .where(
            or_(
                UsageCounter.period == period,
                UsageCounter.period.like(f"{period}-%"),
            )
        )
        .group_by(UsageCounter.user_id, UsageCounter.metric)
    )
    for user_id, metric, used in rows:
        counted.setdefault(user_id, {})[metric] = int(used or 0)
    spent: dict[uuid.UUID, list[TokenUse]] = {}
    token_rows = await db.execute(
        select(
            UsageEvent.user_id,
            UsageEvent.kind,
            UsageEvent.tier,
            func.sum(UsageEvent.calls),
            func.sum(UsageEvent.prompt_tokens),
            func.sum(UsageEvent.completion_tokens),
        )
        .where(UsageEvent.created_at >= start, UsageEvent.created_at < end)
        .group_by(UsageEvent.user_id, UsageEvent.kind, UsageEvent.tier)
        .order_by(UsageEvent.kind, UsageEvent.tier)
    )
    for user_id, kind, tier, calls, prompt, completion in token_rows:
        spent.setdefault(user_id, []).append(
            TokenUse(
                kind=kind,  # type: ignore[arg-type]  # checked by the database
                tier=tier,  # type: ignore[arg-type]
                calls=int(calls or 0),
                prompt_tokens=int(prompt or 0),
                completion_tokens=int(completion or 0),
            )
        )
    ids = set(counted) | set(spent)
    users = list(await db.scalars(select(User).where(User.id.in_(ids)))) if ids else []

    def total(user: User) -> int:
        return sum(use.prompt_tokens + use.completion_tokens for use in spent.get(user.id, []))

    items = [
        AccountUsage(
            user_id=user.id,
            email=user.email,
            plan=user.plan,
            claims=counted.get(user.id, {}).get("claims", 0),
            papers=counted.get(user.id, {}).get("papers", 0),
            lookups=counted.get(user.id, {}).get("lookups", 0),
            tokens=spent.get(user.id, []),
        )
        for user in sorted(users, key=lambda user: (-total(user), user.email))
    ]
    return UsageReport(period=period, items=items)
