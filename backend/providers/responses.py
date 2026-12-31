"""Stateless Responses API requests and normalized text for the agent."""
from .base_provider import LLMProviderError
from .errors import FailureKind


def response_input(messages):
    """Keep the original messages intact for a Chat Completions fallback."""
    items = []
    payload = {"input": items, "store": False, "stream": True}
    for index, message in enumerate(messages):
        role, content = message["role"], message["content"]
        if index == 0 and role == "system" and isinstance(content, str):
            payload["instructions"] = content
            continue
        if isinstance(content, list):
            parts = []
            for part in content:
                if part["type"] == "image_url":
                    image = part["image_url"]
                    parts.append({"type": "input_image", "image_url": image["url"],
                                  "detail": image.get("detail", "auto")})
                elif part["type"] == "text":
                    parts.append({"type": "input_text", "text": part["text"]})
                else:
                    parts.append(part)
            content = parts
        items.append({"role": role, "content": content})
    return payload


def read_response(stream, model, cancel_token):
    text = []
    for event in stream:
        if cancel_token:
            cancel_token.check_cancelled()
        if event.type == "response.output_text.delta":
            text.append(event.delta)
        elif event.type in ("response.failed", "error"):
            error = getattr(getattr(event, "response", None), "error", None) or event
            code = getattr(error, "code", "")
            raise LLMProviderError("Responses API generation failed", provider="primary",
                                   status_code=429 if code == "rate_limit_exceeded" else 502)
        elif event.type in ("response.completed", "response.incomplete"):
            response = event.response
            stats = getattr(response, "usage", None)
            usage = {"prompt_tokens": getattr(stats, "input_tokens", 0),
                     "completion_tokens": getattr(stats, "output_tokens", 0),
                     "total_tokens": getattr(stats, "total_tokens", 0)}
            details = getattr(stats, "output_tokens_details", None)
            usage["reasoning_tokens"] = getattr(details, "reasoning_tokens", 0)
            content = "".join(text) or getattr(response, "output_text", "") or ""
            reason = getattr(getattr(response, "incomplete_details", None), "reason", None)
            limited = reason == "max_output_tokens"
            if not content.strip() or (event.type == "response.incomplete" and not limited):
                raise LLMProviderError(
                    f"Missing or incomplete model output (reasoning_tokens={usage['reasoning_tokens']})",
                    provider="primary", status_code=200,
                    kind=FailureKind.OUTPUT_LIMIT if limited else FailureKind.UNAVAILABLE)
            return {"content": content, "model_used": getattr(response, "model", None) or model,
                    "finish_reason": "length" if limited else "stop", "usage": usage,
                    "provider_name": "primary", "is_fallback": False}
    raise LLMProviderError("Responses stream interrupted before completion",
                           provider="primary", kind=FailureKind.UNAVAILABLE)
