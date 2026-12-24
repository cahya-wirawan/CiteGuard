"""The audit's model tokens, counted as an ADK plugin (TDD §8, "Counting usage").

`TokenMeterPlugin` sees every model response of the runner it is installed on and
reports its `usage_metadata` to the current meter (`app.usage.tokens.record`):
`claim_extractor`'s as `extraction`, every other agent's as `claim`, each under
the tier of the agent's model. Outside a recording it counts nothing.
"""

from collections.abc import Iterable, Mapping
from typing import Final

from google.adk.agents.callback_context import CallbackContext
from google.adk.agents.llm_agent import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin

from app.db.models import ModelTier, UsageKind
from app.usage import tokens

EXTRACTOR: Final = "claim_extractor"


def tiers_of(agents: Iterable[LlmAgent], fast: BaseLlm, strong: BaseLlm) -> dict[str, ModelTier]:
    """Each agent's tier, from the model object it was built with."""
    found: dict[str, ModelTier] = {}
    for agent in agents:
        if agent.model is strong:
            found[agent.name] = "strong"
        elif agent.model is fast:
            found[agent.name] = "fast"
    return found


class TokenMeterPlugin(BasePlugin):
    def __init__(self, tiers: Mapping[str, ModelTier]) -> None:
        super().__init__(name="citeguard_token_meter")
        self.tiers = dict(tiers)

    async def after_model_callback(
        self, *, callback_context: CallbackContext, llm_response: LlmResponse
    ) -> LlmResponse | None:
        usage = llm_response.usage_metadata
        tier = self.tiers.get(callback_context.agent_name)
        if usage is not None and tier is not None:
            kind: UsageKind = "extraction" if callback_context.agent_name == EXTRACTOR else "claim"
            tokens.record(tier, usage.prompt_token_count, usage.candidates_token_count, kind)
        return None
