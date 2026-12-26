"""Who is calling: `CurrentUser` for routes that need a logged-in user with an
active account, `AdminUser` for the administration routes, `OwnedProject` for
routes under /projects/{project_id}, and `ViewableProject` for those of them
that only read, which a supervisor the project is shared with may also use."""

import re
import uuid
from typing import Annotated

from fastapi import Depends, Request
from pydantic import AfterValidator

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth.sessions import ACCESS_COOKIE
from app.auth.tokens import TokenExpired, TokenInvalid, TokenService
from app.db.models import Project, User
from app.db.repositories import ProjectRepository, UserRepository


def get_tokens(request: Request) -> TokenService:
    tokens: TokenService = request.app.state.tokens
    return tokens


TokensDep = Annotated[TokenService, Depends(get_tokens)]


async def get_signed_in_user(request: Request, db: SessionDep, tokens: TokensDep) -> User:
    """The user of the session, whatever their account's status.

    401 `access_token_expired` tells the frontend to call POST /auth/refresh;
    401 `not_authenticated` tells it to show the login page."""
    token = request.cookies.get(ACCESS_COOKIE)
    if not token:
        raise ApiError(401, "not_authenticated", "Log in to continue.")
    try:
        user_id = tokens.read_access_token(token)
    except TokenExpired:
        raise ApiError(401, "access_token_expired", "The session expired; refresh it.") from None
    except TokenInvalid:
        raise ApiError(401, "not_authenticated", "Log in to continue.") from None
    user = await UserRepository(db).get(user_id)
    if user is None:
        raise ApiError(401, "not_authenticated", "Log in to continue.")
    return user


SignedInUser = Annotated[User, Depends(get_signed_in_user)]
"""Only for GET /auth/me, so that a pending or suspended user learns why the
rest of the API refuses them (TDD §8, W4-11)."""

INACTIVE = {
    "pending": ("account_pending", "Your account is waiting for an administrator's approval."),
    "suspended": ("account_suspended", "Your account is suspended."),
}


async def get_current_user(user: SignedInUser) -> User:
    """The user of the session, if their account is active: 403 `account_pending`
    or `account_suspended` otherwise."""
    if user.status != "active":
        code, detail = INACTIVE[user.status]
        raise ApiError(403, code, detail)
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]


async def get_admin_user(user: CurrentUser) -> User:
    """An active admin. Anyone else gets the 404 of a route that does not exist, so
    the administration routes cannot be discovered (TDD §8, "Accounts")."""
    if user.role != "admin":
        raise ApiError(404, "not_found", "Not Found")
    return user


AdminUser = Annotated[User, Depends(get_admin_user)]


def normalize_email(value: str) -> str:
    """Trimmed and lower-cased, with one @ and no spaces. No deliverability check:
    the demo account is researcher@citeguard.local, a special-use domain."""
    email = value.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+", email) or len(email) > 254:
        raise ValueError("not an email address")
    return email


Email = Annotated[str, AfterValidator(normalize_email)]


async def require_project_owner(
    project_id: uuid.UUID, user: CurrentUser, db: SessionDep
) -> Project:
    """The project in the path, if the caller owns it (TDD §8). Every project-scoped
    route depends on this.

    A project that exists but belongs to someone else answers the same 404 as one
    that does not exist, so project IDs cannot be probed."""
    project = await ProjectRepository(db).get_for_owner(project_id, user.id)
    if project is None:
        raise ApiError(404, "project_not_found", "No such project.")
    return project


OwnedProject = Annotated[Project, Depends(require_project_owner)]


async def require_project_viewer(
    project_id: uuid.UUID, user: CurrentUser, db: SessionDep
) -> Project:
    """The project in the path if the caller owns it or it is shared with their
    email address (W4-01; TDD §8, "Supervisor access"). Only routes that read
    depend on this; every route that changes something, starts work or spends the
    owner's quota keeps `OwnedProject`. Not shared answers the same 404."""
    project = await ProjectRepository(db).get_for_viewer(project_id, user.id, user.email)
    if project is None:
        raise ApiError(404, "project_not_found", "No such project.")
    return project


ViewableProject = Annotated[Project, Depends(require_project_viewer)]
