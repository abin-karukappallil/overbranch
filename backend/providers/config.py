"""Server-side configuration for the primary model and optional fallback."""

import os
from dataclasses import dataclass, field
from typing import List


@dataclass(frozen=True)
class ProviderConfig:
    name: str
    base_url: str
    api_key: str = field(repr=False)
    model: str
    reasoning_effort: str = ""

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)


def get_provider_configs() -> List[ProviderConfig]:
    """Keep each endpoint's URL, credential and model together, primary first."""
    return [
        ProviderConfig(
            name=name,
            base_url=os.getenv(f"{prefix}_BASE_URL", "").strip().rstrip("/"),
            api_key=os.getenv(f"{prefix}_API_KEY", "").strip(),
            model=os.getenv(f"{prefix}_MODEL", "").strip(),
            reasoning_effort=os.getenv(f"{prefix}_REASONING_EFFORT", "").strip().lower(),
        )
        for name, prefix in (("primary", "LLM"), ("fallback", "LLM_FALLBACK"))
    ]


def get_primary_model() -> str:
    configs = get_provider_configs()
    return next((c.model for c in configs if c.configured), configs[0].model)


def providers_configured() -> bool:
    return any(c.configured for c in get_provider_configs())


def get_chain_cycles() -> int:
    """One primary/fallback pass by default; deployments can opt into retries."""
    try:
        return max(1, int(os.getenv("LLM_CHAIN_CYCLES", "1")))
    except ValueError:
        return 1


def get_primary_attempts() -> int:
    """Total primary attempts, including the initial request, before failover."""
    try:
        return max(1, int(os.getenv("LLM_PRIMARY_ATTEMPTS", "5")))
    except ValueError:
        return 5
