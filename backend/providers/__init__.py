from pathlib import Path
from dotenv import load_dotenv

# Ensure .env is loaded from workspace root and backend directory
_root_env = Path(__file__).resolve().parent.parent.parent / ".env"
_backend_env = Path(__file__).resolve().parent.parent / ".env"
if _root_env.exists():
    load_dotenv(dotenv_path=_root_env, override=False)
if _backend_env.exists():
    load_dotenv(dotenv_path=_backend_env, override=False)
load_dotenv(override=False)

from .base_provider import LLMProvider, LLMProviderError
from .model_provider import ModelProvider
from .router import ProviderRouter, provider_router
from cancellation import LLMOperationCancelled

__all__ = [
    "LLMProvider",
    "LLMProviderError",
    "LLMOperationCancelled",
    "ModelProvider",
    "ProviderRouter",
    "provider_router",
]
