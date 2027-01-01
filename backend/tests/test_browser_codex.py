import asyncio
import json

import pytest
from fastapi import HTTPException

from browser_inference import BrowserInference, deliver
from cancellation import CancellationToken, LLMOperationCancelled
from conftest import run_agent, final_buffer
from providers.router import provider_router


@pytest.mark.parametrize("mode", ["ask", "edit", "slides"])
@pytest.mark.asyncio
async def test_agent_browser_roundtrip(mode, stub_compiler, monkeypatch):
    token = CancellationToken("run")
    queue = asyncio.Queue()
    owner = ("alice", "test-project", "run")
    token.browser_inference = BrowserInference(*owner, token, queue)
    monkeypatch.setattr(provider_router, "fallback_chain", lambda *a, **kw: pytest.fail("Fallback"))
    doc = "\\documentclass{article}\n\\begin{document}\nOriginal text.\n\\end{document}\n"
    prompt = "Replace Original text with Revised text" if mode == "edit" else "Explain this document"
    slides = mode == "slides"
    if slides:
        mode, doc, prompt = "edit", "", "Create a PPT for cyber threats"
        deck = (r"\documentclass{beamer}" "\n" r"\begin{document}" "\n"
                r"\begin{frame}{Cyber threats}Phishing\end{frame}" "\n" r"\end{document}")
    run = asyncio.create_task(asyncio.to_thread(run_agent, prompt, doc, mode=mode,
                                               model="chatgpt:gpt-6-luna-medium", cancel_token=token))
    calls = 0
    try:
        while not run.done():
            try:
                event = await asyncio.wait_for(queue.get(), 0.3)
            except asyncio.TimeoutError:
                continue
            calls += 1
            assert calls < 6
            tools = {tool["name"] for tool in event["payload"]["tools"]}
            assert ("replace_text" in tools) == (mode == "edit")
            if slides:
                assert (event["payload"].get("tool_choice") == "required") == (calls == 1)
            assert event["payload"]["input"]
            assert event["payload"]["store"] is False
            assert event["payload"]["instructions"]
            with pytest.raises(HTTPException):
                deliver(event["id"], ("eve", *owner[1:]), "wrong account")
            reply = {"thought":"done","done":True,"explanation":"A short article."}
            if mode == "edit" and calls == 1:
                reply = {"thought":"edit","tool_call":{"name":"replace_text","arguments":{
                    "old_str":"Original text.", "new_str":"Revised text."}}}
            if slides and calls == 1:
                reply = {"tool_calls": [{"name": "replace_text", "arguments": {
                    "old_str": "", "new_str": deck}}]}
            deliver(event["id"], owner, json.dumps(reply))
            with pytest.raises(HTTPException):
                deliver(event["id"], owner, "replay")
        events = await run
        assert calls
        result = next(event for event in events if event["type"] == "result")
        assert result.get("data", result)["model_used"] == "chatgpt:gpt-6-luna-medium"
        if slides:
            assert deck in final_buffer(events, doc)
        elif mode == "edit":
            assert "Revised text." in final_buffer(events, doc)
        else:
            assert "A short article." in str(events)
    finally:
        token.cancel()


@pytest.mark.asyncio
async def test_cancel_browser():
    token = CancellationToken("run")
    queue = asyncio.Queue()
    bridge = BrowserInference("alice", "project", "run", token, queue)
    job = asyncio.create_task(asyncio.to_thread(bridge.chat, [], "chatgpt:test"))
    await asyncio.wait_for(queue.get(), 2)
    token.cancel()
    with pytest.raises(LLMOperationCancelled):
        await asyncio.wait_for(job, 2)
