"""
Token efficiency: a targeted edit sends the blocks it concerns, not the whole
document, so the prompt does not grow with document length; unchanged lines
are not re-sent; a one-step edit costs one LLM call.
"""

import json

import pytest

from conftest import final_buffer, result_event, run_agent

from agent.context_builder import ContextLedger, build_targeted_context, match_nodes
from agent.shadow_workspace import ShadowWorkspace
from context_strategy import get_agent_max_tokens
from document_index import index_nodes
from providers.router import provider_router


def make_doc(sections: int, lines_per_section: int = 20) -> str:
    parts = ["\\documentclass{article}", "\\usepackage{xcolor}", "\\definecolor{brand}{HTML}{1F4E79}",
             "\\title{\\textcolor{brand}{A Long Report}}", "\\begin{document}", "\\maketitle"]
    for s in range(1, sections + 1):
        parts.append(f"\\section{{Topic {s}}}")
        parts += [f"Sentence {k} of topic {s} discusses detail number {k} at some length." for k in range(lines_per_section)]
    parts.append("\\section{Conclusion}")
    parts.append("The conclusion summarises the findings.")
    parts.append("\\end{document}")
    return "\n".join(parts) + "\n"


EDIT = {"thought": "edit", "tool_call": {"name": "replace_text", "arguments": {
    "old_str": "The conclusion summarises the findings.", "new_str": "The conclusion restates the findings.",
    "node_id": "sec:conclusion"}}, "done": True, "explanation": "Reworded."}


def test_prompt_size_does_not_scale_with_document_length(scripted_llm, stub_compiler):
    sizes = {}
    for n_sections in (3, 250):  # ~70 lines vs ~5,300 lines
        doc = make_doc(n_sections)
        llm = scripted_llm([dict(EDIT)])
        events = run_agent("Reword the sentence in the Conclusion section", doc)
        assert "restates the findings" in final_buffer(events, doc)
        sizes[n_sections] = llm.prompt_chars[0]
    small, large = sizes[3], sizes[250]
    large_doc = len(make_doc(250))
    assert large < 2 * small, sizes
    assert large < large_doc / 5, (large, large_doc)


def test_one_step_targeted_edit_uses_one_llm_call(scripted_llm, stub_compiler):
    doc = make_doc(40)
    llm = scripted_llm([dict(EDIT)])
    events = run_agent("Reword the sentence in the Conclusion section", doc)
    trace = result_event(events)["trace"]
    assert len(llm.calls) == 1
    assert trace["llm_invocations"] == 1
    assert trace["context"]["strategy"] == "targeted"
    assert trace["context"]["nodes"] == ["sec:conclusion"]
    assert trace["edits"][0]["method"] == "exact"


def test_title_request_retrieves_title_and_its_styling():
    ws = ShadowWorkspace(make_doc(30))
    text, info = build_targeted_context(ws, "Make the title bigger")
    assert "meta:title" in info["nodes"]
    assert "\\title{" in text
    assert "\\definecolor{brand}" in text          # level 4: the colour the title uses
    assert "Sentence 3 of topic 17" not in text     # nothing unrelated


def test_slide_ordinal_and_quoted_text_are_matched():
    deck = "\\documentclass{beamer}\n\\begin{document}\n" + "\n".join(
        f"\\begin{{frame}}{{Slide {i}}}\nContent of slide number {i}.\n\\end{{frame}}" for i in range(1, 8)
    ) + "\n\\end{document}\n"
    nodes = index_nodes(deck)
    assert [n.node_id for n, _ in match_nodes(deck, nodes, "fix the typo on slide 3")] == ["frame:slide-3"]
    picked = match_nodes(deck, nodes, 'change "Content of slide number 5." to something better')
    assert picked[0][0].node_id == "frame:slide-5"


def test_ledger_does_not_resend_visible_unchanged_lines():
    ledger = ContextLedger()
    first = "\n".join(f"{i}: line {i}" for i in range(1, 11))
    ledger.mark_permanent(first)
    again = ledger.filter("\n".join(f"{i}: line {i}" for i in range(1, 13)))
    assert "[lines 1-10 unchanged" in again
    assert "11: line 11" in again and "12: line 12" in again
    changed = ledger.filter("5: line five (edited)")
    assert changed == "5: line five (edited)"


# Large authoring responses through the real agent and shadow workspace.
DOC = "\\documentclass{article}\n\\begin{document}\n\\section{Conclusion}\nOriginal.\n\\end{document}\n"
EDIT_INSTRUCTION = "Reword the sentence in the Conclusion section"


def _edit(old, new):
    return json.dumps({"tool_call": {"name": "replace_text", "arguments": {
        "old_str": old, "new_str": new}}, "done": True, "explanation": "Updated."})


def _stream_parts(monkeypatch, parts):
    calls = []
    replies = iter(parts)

    def respond(messages, max_tokens, **kwargs):
        calls.append((messages, max_tokens))
        content, finish = next(replies, ('{"done":true,"explanation":"Done."}', "stop"))
        return {"content": content, "finish_reason": finish, "usage": {"completion_tokens": 5}}

    monkeypatch.setattr(provider_router, "chat", respond)
    return calls


def test_long_creation_preserves_every_part(monkeypatch, stub_compiler):
    monkeypatch.setenv("LLM_AGENT_MAX_TOKENS", "32768")
    monkeypatch.setenv("LLM_CONTEXT_WINDOW", "120000")
    sections = "".join(
        f"\\section{{Topic {i}}}\n" +
        "".join(f"Observation {n} of topic {i} gives $x^2 + y^2 = {n+i}$.\n" for n in range(50))
        for i in range(1, 61)
    )
    doc = "\\documentclass{article}\n\\begin{document}\n" + sections + "\\end{document}\n"
    reply = _edit("", doc)
    # Split inside a JSON escape and immediately before meaningful whitespace.
    first = reply.index(r"\\section{Topic 21}") + 1
    second = reply.index(" of topic 42")
    calls = _stream_parts(monkeypatch, [(reply[:first], "length"), (reply[first:second], "max_tokens"),
                                        (reply[second:], "stop")])
    events = run_agent("Create a document with 60 sections", "")
    assert final_buffer(events, "") == doc
    assert calls[1][0][-2]["content"] == reply[:first]
    assert calls[2][0][-2]["content"] == reply[:second]
    assert [limit for _, limit in calls[:3]] == [32768] * 3
    assert result_event(events)["trace"]["llm_invocations"] == len(calls)


def test_edit_larger_than_replay_window_keeps_full_latex(monkeypatch, stub_compiler):
    monkeypatch.setenv("LLM_CONTEXT_WINDOW", "48000")
    monkeypatch.setenv("LLM_AGENT_MAX_TOKENS", "16384")
    new = "\n".join(f"Observation {i} reports a measurement of $x^{i}$." for i in range(2500))
    reply = _edit("Original.", new)
    split = reply.index("Observation 2300")
    calls = _stream_parts(monkeypatch, [(reply[:split], "length"), (reply[split:], "stop")])
    events = run_agent(EDIT_INSTRUCTION, DOC)
    assert final_buffer(events, DOC) == DOC.replace("Original.", new)
    replay = calls[1][0][-2]["content"]
    assert len(replay) < split and replay.endswith(reply[split - 100:split])
    assert calls[1][1] == 16384


def test_complete_edit_at_limit_needs_no_continuation(monkeypatch, stub_compiler):
    calls = _stream_parts(monkeypatch, [(_edit("Original.", "Updated."), "length")])
    events = run_agent(EDIT_INSTRUCTION, DOC)
    assert final_buffer(events, DOC) == DOC.replace("Original.", "Updated.")
    assert len(calls) == 1


def test_unfinished_batch_never_executes_partial_edits(monkeypatch, stub_compiler):
    from agent import agent_loop
    monkeypatch.setattr(agent_loop, "MAX_CONTINUATIONS", 1)
    first = json.loads(_edit("Original.", "Unsafe."))["tool_call"]
    calls = _stream_parts(monkeypatch, [('{"tool_calls":[' + json.dumps(first), "length"),
                                        (',{"name":"replace_text"', "length"),
                                        (_edit("Original.", "Updated."), "stop")])
    events = run_agent(EDIT_INSTRUCTION, DOC)
    assert final_buffer(events, DOC) == DOC.replace("Original.", "Updated.")
    assert "incomplete JSON" in calls[2][0][-1]["content"]


@pytest.mark.parametrize("setting,expected", [("bad", 32768), ("0", 32768), ("8192", 8192),
                                              ("999999", 60000)])
def test_shared_output_budget(monkeypatch, setting, expected):
    monkeypatch.setenv("LLM_CONTEXT_WINDOW", "120000")
    monkeypatch.setenv("LLM_AGENT_MAX_TOKENS", setting)
    assert get_agent_max_tokens("test") == expected


@pytest.mark.parametrize("batch", [True, False])
def test_generated_diagrams_are_not_clipped_in_tool_results(batch):
    from agent.agent_loop import _tool_observation
    latex = "\\begin{tikzpicture}\n" + "\\draw (0,0) -- (1,1);\n" * 250 + "\\end{tikzpicture}"
    observation = _tool_observation("generate_diagram", {"success": True, "latex": latex}, batch=batch)
    assert json.loads(observation)["latex"] == latex


def test_oversized_template_uses_outline_even_with_few_lines(monkeypatch):
    from context_strategy import ContextStrategy, resolve_context_strategy
    from document_analyzer import analyze_document
    monkeypatch.setenv("LLM_CONTEXT_WINDOW", "48000")
    analysis = analyze_document(DOC.replace("Original.", "A long paragraph. " * 15000))
    decision = resolve_context_strategy(analysis, "TARGETED_EDIT", "test", "create report", is_creation=True)
    assert decision.strategy == ContextStrategy.SUMMARY_FIRST
    assert decision.available_tokens + decision.step_max_tokens <= 48000
