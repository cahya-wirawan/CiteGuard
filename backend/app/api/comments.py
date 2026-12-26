"""Comments on an audit's findings (W4-01; TDD §8, "Supervisor access").

The project's owner and the supervisors it is shared with read a run's comments
and add their own to any claim. A comment is deleted by its author or by the
project's owner. Comments are plain text kept in `finding_comments`; they are
never sent to a model and do not change a verdict.
"""

import uuid
from datetime import datetime
from typing import Annotated, Final

from fastapi import APIRouter, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth.deps import CurrentUser
from app.db.models import AuditRun, ClaimAudit, FindingComment, Project, User
from app.db.repositories import AuditRunRepository, FindingCommentRepository

router = APIRouter(tags=["comments"])

MAX_PER_CLAIM: Final = 100

Body = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class CommentCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    body: Body


class CommentOut(BaseModel):
    id: uuid.UUID
    claim_id: uuid.UUID
    author: str = Field(description="The author's display name, or their email address")
    body: str
    created_at: datetime
    mine: bool = Field(description="Written by the caller")
    can_delete: bool = Field(description="The caller wrote it or owns the project")


class CommentList(BaseModel):
    items: list[CommentOut] = Field(description="Oldest first")


async def _run(db: SessionDep, run_id: uuid.UUID, user: User) -> tuple[AuditRun, uuid.UUID]:
    """The run, if the caller may read it, and its project's owner."""
    run = await AuditRunRepository(db).get_for_viewer(run_id, user.id, user.email)
    if run is None:
        raise ApiError(404, "audit_not_found", "No such audit.")
    owner_id = await db.scalar(select(Project.owner_id).where(Project.id == run.project_id))
    assert owner_id is not None
    return run, owner_id


def _out(comment: FindingComment, author: User, user: User, owner_id: uuid.UUID) -> CommentOut:
    return CommentOut(
        id=comment.id,
        claim_id=comment.claim_audit_id,
        author=author.display_name or author.email,
        body=comment.body,
        created_at=comment.created_at,
        mine=author.id == user.id,
        can_delete=author.id == user.id or user.id == owner_id,
    )


@router.get(
    "/audits/{run_id}/comments",
    responses={404: {"description": "No such run, or one not shared with you"}},
)
async def list_comments(run_id: uuid.UUID, user: CurrentUser, db: SessionDep) -> CommentList:
    run, owner_id = await _run(db, run_id, user)
    rows = await FindingCommentRepository(db).list_for_run(run.id)
    return CommentList(items=[_out(comment, author, user, owner_id) for comment, author in rows])


@router.post(
    "/audits/{run_id}/claims/{claim_id}/comments",
    status_code=201,
    responses={
        404: {"description": "`audit_not_found` or `claim_not_found`"},
        409: {"description": f"`comment_limit`: {MAX_PER_CLAIM} comments on one claim"},
    },
)
async def create_comment(
    run_id: uuid.UUID, claim_id: uuid.UUID, body: CommentCreate, user: CurrentUser, db: SessionDep
) -> CommentOut:
    run, owner_id = await _run(db, run_id, user)
    claim = await db.scalar(
        select(ClaimAudit).where(ClaimAudit.id == claim_id, ClaimAudit.audit_run_id == run.id)
    )
    if claim is None:
        raise ApiError(404, "claim_not_found", "No such claim in this audit.")
    comments = FindingCommentRepository(db)
    if await comments.count_for_claim(claim.id) >= MAX_PER_CLAIM:
        raise ApiError(409, "comment_limit", f"A claim can have at most {MAX_PER_CLAIM} comments.")
    comment = await comments.add(
        FindingComment(claim_audit_id=claim.id, author_id=user.id, body=body.body)
    )
    await db.commit()
    return _out(comment, user, user, owner_id)


@router.delete(
    "/audits/{run_id}/comments/{comment_id}",
    status_code=204,
    responses={
        403: {"description": "`not_your_comment`: written by someone else"},
        404: {"description": "`audit_not_found` or `comment_not_found`"},
    },
)
async def delete_comment(
    run_id: uuid.UUID, comment_id: uuid.UUID, user: CurrentUser, db: SessionDep
) -> Response:
    run, owner_id = await _run(db, run_id, user)
    comment = await db.scalar(
        select(FindingComment)
        .join(ClaimAudit, FindingComment.claim_audit_id == ClaimAudit.id)
        .where(FindingComment.id == comment_id, ClaimAudit.audit_run_id == run.id)
    )
    if comment is None:
        raise ApiError(404, "comment_not_found", "No such comment in this audit.")
    if comment.author_id != user.id and user.id != owner_id:
        raise ApiError(
            403, "not_your_comment", "Only its author or the project's owner can delete it."
        )
    await FindingCommentRepository(db).delete(comment)
    await db.commit()
    return Response(status_code=204)
