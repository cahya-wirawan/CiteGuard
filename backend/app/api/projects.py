"""Thesis projects (TDD §7.1). A project belongs to the user who created it. Only
that user changes it: every route below /projects/{project_id} that writes
depends on `require_project_owner`. Routes that only read also admit a
supervisor the project is shared with (`require_project_viewer`; TDD §8,
"Supervisor access").

Each project gets its own LightRAG workspace name. LightRAG creates the
workspace's tables, rows and Neo4j label lazily on the first insert (W2-03),
so creating a project only reserves the name.
"""

import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import SessionDep
from app.api.errors import ApiError
from app.auth.deps import CurrentUser, OwnedProject, ViewableProject
from app.db.base import generate_uuidv7
from app.db.models import Project, User
from app.db.repositories import ProjectRepository
from app.usage import counters

router = APIRouter(prefix="/projects", tags=["projects"])

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class ProjectCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Title


class ProjectUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Title | None = None


class ProjectOut(BaseModel):
    id: uuid.UUID
    title: str
    created_at: datetime
    role: Literal["owner", "supervisor"] = Field(
        description="`supervisor` for a project shared with you: read and comment only"
    )
    owner: str | None = Field(
        default=None, description="For a shared project, the owner's name or email address"
    )

    @classmethod
    def of(cls, project: Project, owner: User | None = None) -> "ProjectOut":
        """`owner` is given for a project the caller does not own."""
        return cls(
            id=project.id,
            title=project.title,
            created_at=project.created_at,
            role="owner" if owner is None else "supervisor",
            owner=None if owner is None else owner.display_name or owner.email,
        )


class ProjectList(BaseModel):
    items: list[ProjectOut] = Field(
        description="The caller's projects oldest first, then those shared with them"
    )


async def project_out(db: AsyncSession, project: Project, user: User) -> ProjectOut:
    if project.owner_id == user.id:
        return ProjectOut.of(project)
    owner = await db.get(User, project.owner_id)
    assert owner is not None
    return ProjectOut.of(project, owner)


def workspace_name(project_id: uuid.UUID) -> str:
    """`p` and the 32 hex digits of the project ID. LightRAG's safe workspace names
    are lowercase letters and digits, starting with a letter, at most 41
    characters, which a UUID with hyphens is not."""
    return f"p{project_id.hex}"


@router.post("", status_code=201)
async def create_project(
    body: ProjectCreate, user: CurrentUser, db: SessionDep, request: Request, response: Response
) -> ProjectOut:
    # The user's row stays locked until the commit, so two requests cannot both
    # take the last project (TDD §8, "Where each limit is checked").
    await counters.lock_user(db, user.id)
    limit = (await counters.plan_of(db, user)).max_projects
    if limit is not None and await counters.owned_projects(db, user.id) >= limit:
        noun = "project" if limit == 1 else "projects"
        raise ApiError(409, "project_limit", f"Your plan allows {limit} {noun} at once.")
    project_id = generate_uuidv7()
    project = await ProjectRepository(db).add(
        Project(
            id=project_id,
            owner_id=user.id,
            title=body.title,
            lightrag_workspace=workspace_name(project_id),
        )
    )
    await db.commit()
    response.headers["Location"] = request.url_for("get_project", project_id=project.id).path
    return ProjectOut.of(project)


@router.get("")
async def list_projects(user: CurrentUser, db: SessionDep) -> ProjectList:
    repository = ProjectRepository(db)
    owned = await repository.list_for_owner(user.id)
    shared = await repository.list_shared_with(user.email)
    return ProjectList(
        items=[ProjectOut.of(p) for p in owned]
        + [await project_out(db, p, user) for p in shared if p.owner_id != user.id]
    )


@router.get("/{project_id}")
async def get_project(project: ViewableProject, user: CurrentUser, db: SessionDep) -> ProjectOut:
    return await project_out(db, project, user)


@router.patch("/{project_id}")
async def update_project(body: ProjectUpdate, project: OwnedProject, db: SessionDep) -> ProjectOut:
    if body.title is not None:
        project.title = body.title
    await db.commit()
    return ProjectOut.of(project)
