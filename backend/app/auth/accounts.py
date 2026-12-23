"""Changing an account's status and role (TDD §8, "Accounts"; W4-11).

Used by `python -m app.auth.admin` and, later, by the administration routes.
Each function changes one user inside the caller's transaction; the caller
commits.

- Suspending a user revokes every refresh token they hold, so no session
  outlives its 15-minute access token, and fails their audits that no worker
  has taken yet. A running audit finishes.
- The last active admin can be neither demoted nor suspended, so a deployment
  always keeps someone who can approve accounts.
"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import User, UserRole
from app.db.repositories import AuditRunRepository, RefreshTokenRepository, UserRepository

SUSPENDED_ERROR = "The account that started this audit was suspended."


class AccountError(Exception):
    """A change that is not allowed; the message says why."""


class UnknownUser(AccountError):
    def __init__(self, email: str) -> None:
        super().__init__(f"No account has the email {email}.")


class LastAdmin(AccountError):
    def __init__(self) -> None:
        super().__init__("This is the last active admin; promote another account first.")


async def find(db: AsyncSession, email: str) -> User:
    user = await UserRepository(db).get_by_email(email.strip().lower())
    if user is None:
        raise UnknownUser(email)
    return user


async def activate(db: AsyncSession, user: User) -> None:
    """Approve a pending account or lift a suspension."""
    user.status = "active"
    await db.flush()


async def suspend(db: AsyncSession, user: User) -> int:
    """Suspend `user`; returns how many queued audits were failed."""
    await _keep_an_admin(db, user)
    user.status = "suspended"
    await RefreshTokenRepository(db).revoke_all_for_user(user.id)
    runs = AuditRunRepository(db)
    failed = 0
    for run in await runs.queued_for_user(user.id):
        failed += await runs.mark_failed(run.id, SUSPENDED_ERROR, {"stage": "suspended"})
    await db.flush()
    return failed


async def set_role(db: AsyncSession, user: User, role: UserRole) -> None:
    """Make `user` an admin, or an ordinary user again. Only an active account can
    be made an admin: activate a pending one first."""
    if role == "admin" and user.status != "active":
        raise AccountError(f"{user.email} is {user.status}; activate the account first.")
    if role == "user":
        await _keep_an_admin(db, user)
    user.role = role
    await db.flush()


async def _keep_an_admin(db: AsyncSession, user: User) -> None:
    admins = await UserRepository(db).lock_active_admins()
    if [admin.id for admin in admins] == [user.id]:
        raise LastAdmin()
