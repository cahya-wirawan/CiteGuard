"""Token usage per audit run and paper (TDD §8, "Counting usage"; W4-11).

The workers measure what each piece of work used of each model tier and store it
in `usage_events` when the work ends, successful or not, since a failed run still
spent its tokens. It is the record for operators and is never read to enforce a
limit; the limits are the counters in `app.usage.counters`.

`UsageLog.recording` opens a `Meter` for one audit run or paper and makes it the
current one (a context variable). The model clients report each call's tokens
with `record`: `LiteLlmChat` and `LiteLlmEmbedder` from their responses' `usage`,
and the audit's agents through `TokenMeterPlugin` in `app.audit.tokens`. Outside
a recording (the API, the benchmark runners, `python -m app.audit`) `record`
does nothing.

LightRAG calls its model functions from worker tasks it starts once, which keep
the context of the paper that started them; `LightRagIndex` therefore makes the
right meter current around each of its calls itself (`app.graph.lightrag_index`).

Model calls made by the MCP servers (the query embedding and LightRAG's keyword
extraction in `corpus-rag-mcp`) happen in another process and are not counted.

The recording also knows whose work it is: `current_user()` is the user's ID,
which the same clients send to the LiteLLM server as its `user` field (TDD §8,
"LiteLLM backstop"), so the server can count spend per user and enforce its
own budgets. The ID is the account's UUID, never its email address.
"""

import contextlib
import logging
import uuid
from collections.abc import AsyncIterator, Iterator
from contextvars import ContextVar
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db.models import ModelTier, Project, UsageEvent, UsageKind

logger = logging.getLogger(__name__)


@dataclass
class TokenCount:
    calls: int = 0
    prompt: int = 0
    completion: int = 0


@dataclass
class Meter:
    """The tokens of one piece of work, by kind and model tier."""

    counts: dict[tuple[UsageKind, ModelTier], TokenCount] = field(default_factory=dict)

    def add(self, kind: UsageKind, tier: ModelTier, prompt: int, completion: int) -> None:
        count = self.counts.setdefault((kind, tier), TokenCount())
        count.calls += 1
        count.prompt += max(prompt, 0)
        count.completion += max(completion, 0)


@dataclass(frozen=True)
class Metering:
    """The current meter, the kind of work its calls are unless a call says, and
    the user the work is for."""

    meter: Meter
    kind: UsageKind
    user_id: uuid.UUID | None = None


_current: ContextVar[Metering | None] = ContextVar("citeguard_metering", default=None)


def current() -> Metering | None:
    return _current.get()


@contextlib.contextmanager
def metering(scope: Metering | None) -> Iterator[None]:
    """Makes `scope` current inside the block; None stops counting there."""
    token = _current.set(scope)
    try:
        yield
    finally:
        _current.reset(token)


def current_user() -> str | None:
    """The ID of the user the current work is for, for LiteLLM's `user` field;
    None outside a recording."""
    scope = _current.get()
    return str(scope.user_id) if scope is not None and scope.user_id is not None else None


def record(
    tier: ModelTier, prompt: int | None, completion: int | None, kind: UsageKind | None = None
) -> None:
    """Counts one model call against the current meter, if there is one."""
    scope = _current.get()
    if scope is not None:
        scope.meter.add(kind or scope.kind, tier, prompt or 0, completion or 0)


class UsageLog:
    """Writes a recording's meter to `usage_events` when it ends."""

    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    @contextlib.asynccontextmanager
    async def recording(
        self,
        kind: UsageKind,
        *,
        project_id: uuid.UUID,
        user_id: uuid.UUID | None = None,
        audit_run_id: uuid.UUID | None = None,
        paper_id: uuid.UUID | None = None,
    ) -> AsyncIterator[Meter]:
        """Counts the calls made inside the block; `user_id` defaults to the
        project's owner. Writing never raises: a failure is logged, and the
        work's own result stands."""
        meter = Meter()
        if user_id is None:
            user_id = await self._owner(project_id)
        try:
            with metering(Metering(meter, kind, user_id)):
                yield meter
        finally:
            await self._write(meter, project_id, user_id, audit_run_id, paper_id)

    async def _owner(self, project_id: uuid.UUID) -> uuid.UUID | None:
        try:
            async with self.sessions() as session:
                return await session.scalar(
                    select(Project.owner_id).where(Project.id == project_id)
                )
        except Exception:
            logger.exception("could not look up the owner of project %s", project_id)
            return None

    async def _write(
        self,
        meter: Meter,
        project_id: uuid.UUID,
        user_id: uuid.UUID | None,
        audit_run_id: uuid.UUID | None,
        paper_id: uuid.UUID | None,
    ) -> None:
        if not meter.counts:
            return
        try:
            async with self.sessions() as session, session.begin():
                owner = user_id or await session.scalar(
                    select(Project.owner_id).where(Project.id == project_id)
                )
                if owner is None:  # the project was deleted meanwhile
                    return
                session.add_all(
                    UsageEvent(
                        user_id=owner,
                        project_id=project_id,
                        audit_run_id=audit_run_id,
                        paper_id=paper_id,
                        kind=kind,
                        tier=tier,
                        calls=count.calls,
                        prompt_tokens=count.prompt,
                        completion_tokens=count.completion,
                    )
                    for (kind, tier), count in meter.counts.items()
                )
        except Exception:
            logger.exception("could not record the token usage of project %s", project_id)
