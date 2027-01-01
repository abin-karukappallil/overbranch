"""One-use replies for the browser model, scoped to the authenticated agent run."""
import asyncio
import concurrent.futures
import uuid

from fastapi import HTTPException
from providers.responses import response_input

_pending = {}


def browser_payload(messages):
    payload = response_input(messages)
    system = messages[0] if messages and messages[0]["role"] == "system" else {}
    if not system.get("editor_tools"):
        return payload
    payload["tools"] = []
    for tool in system["editor_tools"]:
        properties = {
            name: {**spec, "items": {"type": "object"}} if spec["type"] == "array" else spec
            for name, spec in tool["parameters"].items()
        }
        payload["tools"].append({
            "type": "function", "name": tool["name"], "description": tool["description"],
            "strict": False,
            "parameters": {"type": "object", "properties": properties,
                           "required": tool.get("required", []), "additionalProperties": False},
        })
    if system.get("require_action"):
        payload["tool_choice"] = "required"
    return payload


class BrowserInference:
    def __init__(self, user, project, request_id, token, queue):
        self.owner = (user, project, request_id)
        self.token = token
        self.queue = queue
        self.loop = asyncio.get_running_loop()

    async def _call(self, messages):
        call_id = uuid.uuid4().hex
        reply = self.loop.create_future()
        _pending[call_id] = (self.owner, reply)
        try:
            await self.queue.put({"type": "codex_request", "id": call_id, "payload": browser_payload(messages)})
            # Allow the editor its 10-minute generation limit plus reply delivery.
            return await asyncio.wait_for(reply, 630)
        finally:
            _pending.pop(call_id, None)

    def chat(self, messages, model):
        pending = asyncio.run_coroutine_threadsafe(self._call(messages), self.loop)
        try:
            while not pending.done():
                self.token.check_cancelled()
                concurrent.futures.wait([pending], timeout=0.25)
            content = pending.result()
        finally:
            pending.cancel()
        if not content:
            raise RuntimeError("ChatGPT request failed. Check your connection or Codex allowance.")
        return dict(content=content, provider="chatgpt", model_used=model,
                    finish_reason="stop", usage={}, is_fallback=False, attempts=[])


def deliver(call_id, owner, content):
    item = _pending.get(call_id)
    if not item or item[0] != owner or item[1].done():
        raise HTTPException(404, "No pending browser request")
    item[1].set_result(content)
