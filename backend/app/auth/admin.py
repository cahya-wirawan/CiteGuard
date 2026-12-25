"""Administer accounts from the command line (TDD §8, "Accounts"; W4-11):

    uv run python -m app.auth.admin list [--status pending|active|suspended]
    uv run python -m app.auth.admin activate EMAIL   # approve, or lift a suspension
    uv run python -m app.auth.admin suspend EMAIL
    uv run python -m app.auth.admin promote EMAIL    # make an admin
    uv run python -m app.auth.admin demote EMAIL
    uv run python -m app.auth.admin plans            # the plans and their limits
    uv run python -m app.auth.admin plan NAME [--claims-per-month N|none] …
    uv run python -m app.auth.admin set-plan EMAIL PLAN

`plan` changes the named limits of a plan and creates it if it does not exist
(with no limits besides those given); `none` removes a limit. Limits apply at
once, also to usage already counted this period.

In Compose: `docker compose exec backend-api python -m app.auth.admin …`.

The first admin is made here, not from a variable, so a leaked environment
cannot create one. The account must exist, so its owner logs in once first;
under SIGNUP_MODE=approval it is then pending, and is activated before it is
promoted. Exit status 0 on success, 1 when the change is refused.
"""

import argparse
import asyncio
import sys

from app.auth import accounts
from app.db.models import PLAN_LIMITS
from app.db.repositories import UserRepository
from app.db.session import create_engine, create_session_factory
from app.factory import load_settings
from app.usage import plans

STATUSES = ("pending", "active", "suspended")


async def run(
    database_url: str,
    command: str,
    email: str | None,
    status: str | None,
    plan: str | None = None,
    limits: dict[str, int | None] | None = None,
    concurrent_audits: int | None = None,
) -> str:
    """Carry out one command and return what to print. Raises AccountError."""
    engine = create_engine(database_url)
    try:
        async with create_session_factory(engine)() as db:
            if command == "list":
                users = await UserRepository(db).list_by_status(status)
                lines = [
                    f"{u.email}\t{u.status}\t{u.role}\t{u.plan}\t{u.created_at:%Y-%m-%d}"
                    f"\t{f'{u.last_seen_at:%Y-%m-%d}' if u.last_seen_at else 'never'}"
                    for u in users
                ]
                return "\n".join(lines) if lines else "No accounts."
            if command == "plans":
                return "\n".join(plans.describe(p) for p in await plans.all_plans(db))
            if command == "plan":
                assert plan is not None
                changed, created = await plans.set_limits(db, plan, limits or {}, concurrent_audits)
                await db.commit()
                return ("Created " if created else "Changed ") + plans.describe(changed)
            assert email is not None
            user = await accounts.find(db, email)
            if command == "set-plan":
                assert plan is not None
                await plans.assign(db, user, plan)
                message = f"{user.email} is on the {plan} plan."
            elif command == "activate":
                await accounts.activate(db, user)
                message = f"{user.email} is active."
            elif command == "suspend":
                failed = await accounts.suspend(db, user)
                message = f"{user.email} is suspended; {failed} queued audit(s) failed."
            elif command == "promote":
                await accounts.set_role(db, user, "admin")
                message = f"{user.email} is an admin."
            else:
                await accounts.set_role(db, user, "user")
                message = f"{user.email} is no longer an admin."
            await db.commit()
            return message
    finally:
        await engine.dispose()


def _limit(value: str) -> int | str:
    """A limit on the command line: a number, or `none` for no limit."""
    if value == "none":
        return value
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("a limit cannot be negative")
    return number


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Administer CiteGuard accounts.")
    commands = parser.add_subparsers(dest="command", required=True)
    listing = commands.add_parser("list", help="list accounts, oldest first")
    listing.add_argument("--status", choices=STATUSES)
    for name, text in (
        ("activate", "approve a pending account or lift a suspension"),
        ("suspend", "suspend an account and end its sessions"),
        ("promote", "make an active account an admin"),
        ("demote", "make an admin an ordinary user"),
    ):
        commands.add_parser(name, help=text).add_argument("email")
    commands.add_parser("plans", help="list the plans and their limits")
    changing = commands.add_parser("plan", help="create a plan or change its limits")
    changing.add_argument("plan", metavar="NAME")
    for limit in PLAN_LIMITS:
        changing.add_argument(
            "--" + limit.replace("_", "-"), dest=limit, type=_limit, metavar="N|none"
        )
    changing.add_argument("--concurrent-audits", type=int, metavar="N")
    moving = commands.add_parser("set-plan", help="move an account to another plan")
    moving.add_argument("email")
    moving.add_argument("plan")
    args = parser.parse_args(argv)
    limits = {limit: getattr(args, limit) for limit in PLAN_LIMITS if hasattr(args, limit)}
    given = {
        limit: (None if value == "none" else value)
        for limit, value in limits.items()
        if value is not None
    }
    settings = load_settings()
    try:
        output = asyncio.run(
            run(
                settings.database_url,
                args.command,
                getattr(args, "email", None),
                getattr(args, "status", None),
                getattr(args, "plan", None),
                given,
                getattr(args, "concurrent_audits", None),
            )
        )
    except accounts.AccountError as error:
        print(error, file=sys.stderr)
        raise SystemExit(1) from None
    print(output)


if __name__ == "__main__":
    main()
