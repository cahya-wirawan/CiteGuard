"""The LiteLLM backstop (TDD §8): every model call of a user's work names the
user in LiteLLM's `user` field, and a budget refusal is not retried."""

import json
import uuid
from typing import Any

import httpx
import pytest
from app.agents.models import UserTaggingClient, litellm_model
from app.db.models import Project, User
from app.embeddings import LiteLlmEmbedder
from app.llm import ChatError, LiteLlmChat
from app.usage.tokens import Meter, Metering, UsageLog, current_user, metering
from google.adk.models import lite_llm
from google.adk.models.llm_request import LlmRequest
from google.genai import types
from litellm import ModelResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

HELLO = [{"role": "user", "content": "hi"}]
USER = uuid.UUID("0190a3c4-0000-7000-8000-00000000abcd")


def as_user(user: uuid.UUID | None = USER) -> Any:
    return metering(Metering(Meter(), "claim", user))


def recording_server(bodies: list[dict[str, Any]], answer: dict[str, Any]) -> httpx.AsyncClient:
    def respond(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=answer)

    return httpx.AsyncClient(transport=httpx.MockTransport(respond))


async def test_the_chat_and_embedding_clients_name_the_user() -> None:
    bodies: list[dict[str, Any]] = []
    answer = {"choices": [{"message": {"content": "x"}}]}
    chat = LiteLlmChat("http://llm", "k", "m", recording_server(bodies, answer))
    embedder = LiteLlmEmbedder(
        "http://llm",
        "k",
        "e",
        recording_server(bodies, {"data": [{"index": 0, "embedding": [1.0] * 1024}]}),
    )
    with as_user():
        await chat.complete(HELLO)
        await embedder.embed(["a"])
    # Outside a user's work (the benchmark runners, `python -m app.audit`) no user is sent.
    await chat.complete(HELLO)
    with as_user(None):
        await embedder.embed(["a"])
    assert [body.get("user") for body in bodies] == [str(USER), str(USER), None, None]


async def test_a_used_up_budget_is_not_retried() -> None:
    calls: list[httpx.Request] = []

    def refuse(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(
            429,
            json={"error": {"message": "Budget has been exceeded", "type": "budget_exceeded"}},
        )

    chat = LiteLlmChat(
        "http://llm",
        "k",
        "m",
        httpx.AsyncClient(transport=httpx.MockTransport(refuse)),
        retry_delays=(0.0, 0.0),
    )
    with pytest.raises(ChatError, match="budget is used up"), as_user():
        await chat.complete(HELLO)
    assert len(calls) == 1

    # An ordinary 429 is still retried.
    calls.clear()

    def busy(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(429, json={"error": {"type": "rate_limit_error"}})

    chat = LiteLlmChat(
        "http://llm",
        "k",
        "m",
        httpx.AsyncClient(transport=httpx.MockTransport(busy)),
        retry_delays=(0.0, 0.0),
    )
    with pytest.raises(ChatError):
        await chat.complete(HELLO)
    assert len(calls) == 3


async def test_the_agents_model_names_the_user(monkeypatch: pytest.MonkeyPatch) -> None:
    """Through ADK's `LiteLlm` as the agents use it, up to LiteLLM's `acompletion`."""
    seen: list[dict[str, Any]] = []

    async def acompletion(**kwargs: Any) -> Any:
        seen.append(kwargs)
        return ModelResponse(
            choices=[{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]
        )

    lite_llm._ensure_litellm_imported()
    monkeypatch.setattr(lite_llm, "acompletion", acompletion)
    model = litellm_model("openai/gpt-6-luna", "http://litellm.invalid", "unused")
    assert isinstance(model.llm_client, UserTaggingClient)

    request = LlmRequest(
        model=model.model,
        contents=[types.Content(role="user", parts=[types.Part(text="hi")])],
    )
    with as_user():
        async for _ in model.generate_content_async(request):
            pass
    async for _ in model.generate_content_async(request):
        pass
    assert [kwargs.get("user") for kwargs in seen] == [str(USER), None]
    assert seen[0]["model"] == "litellm_proxy/openai/gpt-6-luna"


async def test_a_recording_knows_the_projects_owner(
    sessions: async_sessionmaker[AsyncSession],
) -> None:
    async with sessions() as session, session.begin():
        owner = User(email="owner@example.org", auth_provider="dev_local")
        session.add(owner)
        await session.flush()
        project = Project(owner_id=owner.id, title="Thesis", lightrag_workspace="ws-backstop")
        session.add(project)
    assert current_user() is None
    async with UsageLog(sessions).recording("claim", project_id=project.id):
        assert current_user() == str(owner.id)
    assert current_user() is None
