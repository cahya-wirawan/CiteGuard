"""The agents' models, through the group's LiteLLM server (ADR 0001).

The model name is configuration (`MODEL_FAST`, `MODEL_STRONG`) and is passed
in; the `litellm_proxy/` prefix only selects LiteLLM's proxy transport. There is
no fallback model and no response cache (AGENTS.md, "Models").

Each call carries the ID of the user the current work is for in LiteLLM's
`user` field (TDD §8, "LiteLLM backstop"). The agents are built once per worker
and serve every user, so the field is added per call, by the client ADK's
`LiteLlm` sends its calls through, from `app.usage.tokens.current_user()`.
"""

from typing import Any

from google.adk.models.lite_llm import LiteLlm, LiteLLMClient

from app.usage import tokens


class UserTaggingClient(LiteLLMClient):
    """ADK's LiteLLM client, adding the current user to every call."""

    async def acompletion(self, model: Any, messages: Any, tools: Any, **kwargs: Any) -> Any:
        user = tokens.current_user()
        if user is not None and kwargs.get("user") is None:
            kwargs["user"] = user
        return await super().acompletion(model=model, messages=messages, tools=tools, **kwargs)


def litellm_model(name: str, base_url: str, api_key: str) -> LiteLlm:
    """The model `name` as the LiteLLM server at `base_url` exposes it."""
    if not name.strip():
        raise ValueError("the model name must not be empty")
    return LiteLlm(
        model=f"litellm_proxy/{name}",
        api_base=base_url,
        api_key=api_key,
        llm_client=UserTaggingClient(),
    )
