"""Token usage per audit run and paper (TDD §8, "Counting usage"; W4-11): the
model clients report their responses' tokens to the current meter, LightRAG's
calls count against the paper being inserted, and `UsageLog` writes a
recording's meter to `usage_events`. The audit's agents are counted in
test_audit_one.py."""

import asyncio
import json
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from app.db.models import Project, UsageEvent, User
from app.embeddings import LiteLlmEmbedder
from app.graph import lightrag_index
from app.graph.lightrag_index import LightRagIndex
from app.llm import LiteLlmChat, token_counts
from app.usage.tokens import Meter, Metering, TokenCount, UsageLog, metering, record
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

Sessions = async_sessionmaker[AsyncSession]


def chat_server(usage: dict[str, Any] | None) -> httpx.AsyncClient:
    def answer(request: httpx.Request) -> httpx.Response:
        body: dict[str, Any] = {"choices": [{"message": {"content": "{}"}}]}
        if usage is not None:
            body["usage"] = usage
        return httpx.Response(200, json=body)

    return httpx.AsyncClient(transport=httpx.MockTransport(answer))


def embedding_server() -> httpx.AsyncClient:
    def answer(request: httpx.Request) -> httpx.Response:
        texts = json.loads(request.content)["input"]
        data = [{"index": i, "embedding": [1.0] * 1024} for i in range(len(texts))]
        usage = {"prompt_tokens": 7 * len(texts), "total_tokens": 7 * len(texts)}
        return httpx.Response(200, json={"data": data, "usage": usage})

    return httpx.AsyncClient(transport=httpx.MockTransport(answer))


HELLO = [{"role": "user", "content": "hi"}]


def test_token_counts_read_only_what_is_reported() -> None:
    assert token_counts({"usage": {"prompt_tokens": 12, "completion_tokens": 3}}) == (12, 3)
    assert token_counts({"usage": {"prompt_tokens": 12}}) == (12, 0)
    assert token_counts({"usage": {"prompt_tokens": "12", "completion_tokens": -1}}) == (0, 0)
    assert token_counts({}) == (0, 0)
    assert token_counts([]) == (0, 0)


async def test_the_clients_count_against_the_current_meter() -> None:
    chat = LiteLlmChat(
        "http://llm", "k", "m", chat_server({"prompt_tokens": 40, "completion_tokens": 9})
    )
    embedder = LiteLlmEmbedder("http://llm", "k", "e", embedding_server(), batch_size=2)

    # Outside a recording nothing is counted, and nothing fails.
    await chat.complete(HELLO)

    meter = Meter()
    with metering(Metering(meter, "graph_extraction")):
        await chat.complete(HELLO)
        await chat.complete(HELLO)
        await embedder.embed(["a", "b", "c"])
    assert meter.counts == {
        ("graph_extraction", "fast"): TokenCount(calls=2, prompt=80, completion=18),
        ("graph_extraction", "embedding"): TokenCount(calls=2, prompt=21, completion=0),
    }

    # A server that reports no usage still counts the call.
    silent = LiteLlmChat("http://llm", "k", "m", chat_server(None), tier="strong")
    with metering(Metering(meter, "claim")):
        await silent.complete(HELLO)
    assert meter.counts[("claim", "strong")] == TokenCount(calls=1)


class FakeLightRag:
    """Calls its model functions from a worker task started by the first insert,
    as LightRAG does, so the worker keeps that insert's context."""

    def __init__(self, chat: Any, embedder: Any) -> None:
        self.chat, self.embedder = chat, embedder
        self.jobs: asyncio.Queue[asyncio.Future[None]] = asyncio.Queue()
        self.worker: asyncio.Task[None] | None = None

    async def initialize_storages(self) -> None:
        pass

    async def finalize_storages(self) -> None:
        if self.worker is not None:
            self.worker.cancel()

    async def _work(self) -> None:
        while True:
            done = await self.jobs.get()
            await self.chat.complete(HELLO)
            await self.embedder.embed(["chunk"])
            done.set_result(None)

    async def ainsert_custom_chunks(self, text: str, chunks: list[str], doc_id: str) -> None:
        if self.worker is None:
            self.worker = asyncio.create_task(self._work())
        done = asyncio.get_running_loop().create_future()
        await self.jobs.put(done)
        await done


async def test_lightrag_calls_count_against_the_paper_being_inserted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    built: list[FakeLightRag] = []

    def build(workspace: str, *, chat: Any, embedder: Any, **_: Any) -> FakeLightRag:
        built.append(FakeLightRag(chat, embedder))
        return built[-1]

    monkeypatch.setattr(lightrag_index, "build_lightrag", build)
    chat = LiteLlmChat(
        "http://llm", "k", "m", chat_server({"prompt_tokens": 5, "completion_tokens": 1})
    )
    embedder = LiteLlmEmbedder("http://llm", "k", "e", embedding_server())
    index = LightRagIndex(chat=chat, embedder=embedder, embedding_model="e", working_dir=tmp_path)

    first, second = Meter(), Meter()
    with metering(Metering(first, "graph_extraction")):
        await index.insert_paper("p1", "paper-a", ["one"])
    with metering(Metering(second, "graph_extraction")):
        await index.insert_paper("p1", "paper-b", ["two"])
    # The worker was started during the first paper, yet the second paper's
    # calls are counted for the second paper.
    expected = {
        ("graph_extraction", "fast"): TokenCount(calls=1, prompt=5, completion=1),
        ("graph_extraction", "embedding"): TokenCount(calls=1, prompt=7, completion=0),
    }
    assert first.counts == expected
    assert second.counts == expected
    # Between inserts nothing is counted.
    await built[0].chat.complete(HELLO)
    assert first.counts == expected and second.counts == expected
    await index.close()


async def seed(sessions: Sessions) -> tuple[uuid.UUID, uuid.UUID]:
    async with sessions() as session, session.begin():
        user = User(email="ada@example.org", auth_provider="dev_local", password_hash="x")
        session.add(user)
        await session.flush()
        project = Project(owner_id=user.id, title="Thesis", lightrag_workspace="pseed")
        session.add(project)
        await session.flush()
        return user.id, project.id


async def events(sessions: Sessions) -> list[UsageEvent]:
    async with sessions() as session:
        return list(await session.scalars(select(UsageEvent).order_by(UsageEvent.kind)))


async def test_a_recording_is_written_for_the_projects_owner(sessions: Sessions) -> None:
    owner, project = await seed(sessions)
    log = UsageLog(sessions)

    async with log.recording("ingest_embedding", project_id=project):
        record("embedding", 100, 0)
        record("embedding", 50, None)
        record("fast", 10, 2, kind="graph_extraction")
    rows = await events(sessions)
    assert [(r.kind, r.tier, r.calls, r.prompt_tokens, r.completion_tokens) for r in rows] == [
        ("graph_extraction", "fast", 1, 10, 2),
        ("ingest_embedding", "embedding", 2, 150, 0),
    ]
    assert {r.user_id for r in rows} == {owner}
    assert {r.project_id for r in rows} == {project}

    # Failed work is recorded too, and the error is not swallowed.
    with pytest.raises(RuntimeError):
        async with log.recording("claim", project_id=project):
            record("strong", 300, 30)
            raise RuntimeError("the model failed")
    assert len(await events(sessions)) == 3

    # Work without model calls writes nothing.
    async with log.recording("claim", project_id=project):
        pass
    assert len(await events(sessions)) == 3


async def test_a_failed_write_never_fails_the_work(
    sessions: Sessions, caplog: pytest.LogCaptureFixture
) -> None:
    _, project = await seed(sessions)
    async with UsageLog(sessions).recording(
        "claim", project_id=project, audit_run_id=uuid.uuid4()
    ):  # no such run: the foreign key refuses the row
        record("strong", 1, 1)
    assert await events(sessions) == []
    assert "could not record the token usage" in caplog.text
