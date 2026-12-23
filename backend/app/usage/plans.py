"""Changing plans and moving users between them (TDD §8, "Plans and limits";
W4-11). Used by `python -m app.auth.admin`; the caller commits."""

from collections.abc import Mapping

from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.accounts import AccountError
from app.db.models import PLAN_LIMITS, Plan, User
from app.db.repositories import PlanRepository


class UnknownPlan(AccountError):
    def __init__(self, name: str) -> None:
        super().__init__(f"No plan is called {name!r}.")


async def all_plans(db: AsyncSession) -> list[Plan]:
    return await PlanRepository(db).list_all()


async def find(db: AsyncSession, name: str) -> Plan:
    plan = await PlanRepository(db).get_by_name(name)
    if plan is None:
        raise UnknownPlan(name)
    return plan


async def set_limits(
    db: AsyncSession,
    name: str,
    limits: Mapping[str, int | None],
    concurrent_audits: int | None = None,
) -> tuple[Plan, bool]:
    """Change the named limits of a plan, creating it (with no limits) if it does
    not exist. A limit of None removes it. Returns the plan and whether it is new."""
    unknown = set(limits) - set(PLAN_LIMITS)
    if unknown:
        raise AccountError(f"Unknown limit: {', '.join(sorted(unknown))}.")
    if any(value is not None and value < 0 for value in limits.values()):
        raise AccountError("A limit cannot be negative.")
    if concurrent_audits is not None and concurrent_audits < 1:
        raise AccountError("A plan runs at least one audit at a time.")
    plan = await PlanRepository(db).get_by_name(name)
    created = plan is None
    if plan is None:
        plan = Plan(name=name)
        db.add(plan)
    for limit, value in limits.items():
        setattr(plan, limit, value)
    if concurrent_audits is not None:
        plan.concurrent_audits = concurrent_audits
    await db.flush()
    await db.refresh(plan)
    return plan, created


async def assign(db: AsyncSession, user: User, name: str) -> None:
    await find(db, name)
    user.plan = name
    await db.flush()


def describe(plan: Plan) -> str:
    """One line per plan for the admin command: name, then each limit."""

    def shown(value: int | None) -> str:
        return "-" if value is None else str(value)

    limits = " ".join(f"{limit}={shown(getattr(plan, limit))}" for limit in PLAN_LIMITS)
    return f"{plan.name}\t{limits} concurrent_audits={plan.concurrent_audits}"
