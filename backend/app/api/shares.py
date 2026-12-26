"""Sharing a project with a supervisor (W4-01; TDD §8, "Supervisor access").

The owner names an email address. Whoever holds an active account with that
address can then read the project: its papers, files, audits, reports, lineage
and graph. They can also comment on findings (`app.api.comments`). They cannot
start audits, upload, review patches, look papers up or see the owner's
memories: those routes keep `OwnedProject`. The address need not have an
account yet, and the owner can remove the share at any time. Nothing is sent to
the address; the owner tells the supervisor.
"""

import uuid
from datetime import datetime
from typing import Final

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth.deps import CurrentUser, Email, OwnedProject
from app.db.models import ProjectShare, User
from app.db.repositories import ProjectShareRepository

router = APIRouter(prefix="/projects", tags=["sharing"])

MAX_SHARES: Final = 10


class ShareCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: Email


class ShareOut(BaseModel):
    id: uuid.UUID
    email: str
    created_at: datetime
    has_account: bool = Field(
        description="An active account has this address, so the share is in use"
    )


class ShareList(BaseModel):
    items: list[ShareOut] = Field(description="Oldest first")


async def _active_emails(db: SessionDep, emails: list[str]) -> set[str]:
    if not emails:
        return set()
    found = await db.scalars(
        select(User.email).where(User.email.in_(emails), User.status == "active")
    )
    return set(found.all())


def _out(share: ProjectShare, active: set[str]) -> ShareOut:
    return ShareOut(
        id=share.id,
        email=share.email,
        created_at=share.created_at,
        has_account=share.email in active,
    )


@router.get("/{project_id}/shares")
async def list_shares(project: OwnedProject, db: SessionDep) -> ShareList:
    shares = await ProjectShareRepository(db).list_for_project(project.id)
    active = await _active_emails(db, [share.email for share in shares])
    return ShareList(items=[_out(share, active) for share in shares])


@router.post(
    "/{project_id}/shares",
    status_code=201,
    responses={
        409: {
            "description": "`already_shared`, `own_address`, or `share_limit` "
            f"(at most {MAX_SHARES} per project)"
        }
    },
)
async def create_share(
    body: ShareCreate, project: OwnedProject, user: CurrentUser, db: SessionDep
) -> ShareOut:
    if body.email == user.email:
        raise ApiError(409, "own_address", "That is your own address; you own this project.")
    shares = ProjectShareRepository(db)
    existing = await shares.list_for_project(project.id)
    if any(share.email == body.email for share in existing):
        raise ApiError(409, "already_shared", f"The project is already shared with {body.email}.")
    if len(existing) >= MAX_SHARES:
        raise ApiError(
            409, "share_limit", f"A project can be shared with at most {MAX_SHARES} addresses."
        )
    share = await shares.add(ProjectShare(project_id=project.id, email=body.email))
    await db.commit()
    return _out(share, await _active_emails(db, [share.email]))


@router.delete(
    "/{project_id}/shares/{share_id}",
    status_code=204,
    responses={404: {"description": "`share_not_found`"}},
)
async def delete_share(share_id: uuid.UUID, project: OwnedProject, db: SessionDep) -> Response:
    shares = ProjectShareRepository(db)
    share = await shares.get_for_project(share_id, project.id)
    if share is None:
        raise ApiError(404, "share_not_found", "No such share in this project.")
    await shares.delete(share)
    await db.commit()
    return Response(status_code=204)
