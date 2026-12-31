"""A single OpenAI-compatible chat adapter for either configured endpoint."""

import logging
import os
from typing import Any, Dict, List, Optional

from cancellation import LLMOperationCancelled
from .base_provider import LLMProvider, LLMProviderError
from .config import ProviderConfig
from .responses import read_response, response_input
from .errors import FailureKind, classify_exception
from .multimodal import has_image_parts, strip_image_parts

logger = logging.getLogger("model_provider")


class ModelProvider(LLMProvider):
    supports_images = True

    def __init__(self, config: ProviderConfig):
        self.config = config
        self.base_url = config.base_url
        self.default_model = config.model
        self._clients: Dict[Any, Any] = {}
        self._images_unsupported = False

    @staticmethod
    def idle_timeout() -> float:
        try:
            return max(1.0, float(os.getenv("LLM_IDLE_TIMEOUT", "120")))
        except ValueError:
            return 120.0

    def _get_client_for_key(self, api_key: str, base_url: Optional[str] = None):
        from openai import OpenAI

        idle = self.idle_timeout()
        target_base = base_url or self.base_url
        cache_key = (api_key, target_base, idle)
        if cache_key not in self._clients:
            # Both httpx and httpx2 accept (connect, read, write, pool).
            timeout = (min(10.0, idle), idle, 30.0, 30.0)
            self._clients[cache_key] = OpenAI(
                api_key=api_key,
                base_url=target_base,
                timeout=timeout,
                max_retries=0,  # The router owns retries and failover.
            )
        return self._clients[cache_key]

    def get_provider_name(self) -> str:
        return self.config.name

    def get_available_models(self) -> List[Dict[str, Any]]:
        return [{"id": self.default_model, "label": self.default_model, "default": True}]

    def reset_image_support(self) -> None:
        self._images_unsupported = False

    def chat(
        self,
        messages: List[Dict[str, Any]],
        model: str,
        temperature: float = 0.1,
        max_tokens: int = 4096,
        api_keys: Optional[Dict[str, str]] = None,
        cancel_token: Optional[Any] = None,
    ) -> Dict[str, Any]:
        args = (temperature, max_tokens, api_keys, cancel_token)
        if not has_image_parts(messages):
            return self._chat_once(messages, *args)
        if not self._images_unsupported:
            try:
                return self._chat_once(messages, *args)
            except LLMProviderError as exc:
                if exc.status_code not in (400, 413, 415, 422):
                    raise
                logger.warning("%s rejected image input; retrying with extracted text", self.config.name)
                self._images_unsupported = True
        return {**self._chat_once(strip_image_parts(messages), *args), "images_dropped": True}

    def _chat_once(self, messages, temperature, max_tokens, api_keys, cancel_token) -> Dict[str, Any]:
        if cancel_token:
            cancel_token.check_cancelled()
        # Overrides stay paired with their endpoint, including on failover.
        api_key = str((api_keys or {}).get(self.config.name) or "").strip() or self.config.api_key
        if not (self.base_url and api_key and self.default_model):
            raise LLMProviderError(
                "Configure the endpoint's base URL, API key and model in .env.",
                provider=self.config.name, kind=FailureKind.UNAVAILABLE,
            )
        stream = None
        try:
            client = self._get_client_for_key(api_key, self.base_url)
            if self.config.name == "primary":
                payload = response_input(messages)
                if self.config.reasoning_effort:
                    payload["reasoning"] = {"effort": self.config.reasoning_effort}
                stream = client.responses.create(model=self.default_model, max_output_tokens=max_tokens, **payload)
                if cancel_token:
                    cancel_token.register_resource(stream)
                return read_response(stream, self.default_model, cancel_token)

            options = {}
            if self.config.reasoning_effort:
                options["extra_body"] = {"reasoning_effort": self.config.reasoning_effort}
            stream = client.chat.completions.create(
                model=self.default_model, messages=messages, temperature=temperature,
                max_tokens=max_tokens, stream=True, **options,
            )
            if cancel_token:
                cancel_token.register_resource(stream)
            content = []
            usage = {}
            actual_model = self.default_model
            finish_reason = None
            saw_reasoning = False
            chunks = 0
            for chunk in stream:
                chunks += 1
                if cancel_token:
                    cancel_token.check_cancelled()
                actual_model = getattr(chunk, "model", None) or actual_model
                if chunk.choices:
                    choice = chunk.choices[0]
                    delta = getattr(choice, "delta", None)
                    # Count reasoning separately. Only final content can be used as an answer.
                    if not saw_reasoning and delta is not None:
                        saw_reasoning = bool(getattr(delta, "reasoning", None)
                                             or getattr(delta, "reasoning_content", None)
                                             or getattr(delta, "reasoning_details", None))
                    text = getattr(delta, "content", None)
                    if text:
                        content.append(text)
                    finish_reason = getattr(choice, "finish_reason", None) or finish_reason
                stats = getattr(chunk, "usage", None)
                if stats:
                    usage = {key: getattr(stats, key, 0) for key in
                             ("prompt_tokens", "completion_tokens", "total_tokens")}
                    details = getattr(stats, "completion_tokens_details", None)
                    reasoning_tokens = getattr(details, "reasoning_tokens", None)
                    if reasoning_tokens is not None:
                        usage["reasoning_tokens"] = reasoning_tokens
                        saw_reasoning |= reasoning_tokens > 0
            if cancel_token:
                cancel_token.check_cancelled()
            text = "".join(content)
            if not text.strip():
                exhausted = finish_reason in ("length", "max_tokens") or (
                    saw_reasoning and (usage.get("completion_tokens") or 0) >= max_tokens
                )
                reason = "Output limit reached before final text" if exhausted else "Stream ended without final text"
                raise LLMProviderError(
                    f"{reason} (model={actual_model}, finish={finish_reason or 'missing'}, "
                    f"max_tokens={max_tokens}, completion_tokens={usage.get('completion_tokens')}, "
                    f"reasoning_tokens={usage.get('reasoning_tokens')}, reasoning_seen={saw_reasoning}, chunks={chunks})",
                    status_code=getattr(getattr(stream, "response", None), "status_code", None),
                    provider=self.config.name,
                    kind=FailureKind.OUTPUT_LIMIT if exhausted else FailureKind.UNAVAILABLE,
                )
            return {
                "content": text, "model_used": actual_model,
                "finish_reason": finish_reason or "stop", "usage": usage,
                "provider_name": self.config.name, "is_fallback": False,
            }
        except LLMOperationCancelled:
            raise
        except Exception as exc:
            if cancel_token:
                cancel_token.check_cancelled()
            if isinstance(exc, LLMProviderError):
                raise
            kind, retry_after = classify_exception(exc)
            raise LLMProviderError(
                str(exc), status_code=getattr(exc, "status_code", None),
                provider=self.config.name, kind=kind, retry_after=retry_after,
            ) from exc
        finally:
            if stream is not None:
                try:
                    if hasattr(stream, "close"):
                        stream.close()
                except Exception:
                    logger.debug("Could not close model stream", exc_info=True)
                finally:
                    if cancel_token:
                        cancel_token.unregister_resource(stream)
