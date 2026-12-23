"""Administer accounts from the command line (TDD §8, "Accounts"; W4-11):

    uv run python -m app.auth.admin list [--status pending|active|suspended]
    uv run python -m app.auth.admin activate EMAIL   # approve, or lift a suspension
    uv run python -m app.auth.admin suspend EMAIL
    uv run python -m app.auth.admin promote EMAIL    # make an admin
    uv run python -m app.auth.admin demote EMAIL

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
from app.db.repositories import UserRepository
from app.db.session import create_engine, create_session_factory
from app.factory import load_settings

STATUSES = ("pending", "active", "suspended")


async def run(database_url: str, command: str, email: str | None, status: str | None) -> str:
    """Carry out one command and return what to print. Raises AccountError."""
    engine = create_engine(database_url)
    try:
        async with create_session_factory(engine)() as db:
            if command == "list":
                users = await UserRepository(db).list_by_status(status)
                lines = [f"{u.email}\t{u.status}\t{u.role}\t{u.created_at:%Y-%m-%d}" for u in users]
                return "\n".join(lines) if lines else "No accounts."
            assert email is not None
            user = await accounts.find(db, email)
            if command == "activate":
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
    args = parser.parse_args(argv)
    settings = load_settings()
    try:
        output = asyncio.run(
            run(
                settings.database_url,
                args.command,
                getattr(args, "email", None),
                getattr(args, "status", None),
            )
        )
    except accounts.AccountError as error:
        print(error, file=sys.stderr)
        raise SystemExit(1) from None
    print(output)


if __name__ == "__main__":
    main()
