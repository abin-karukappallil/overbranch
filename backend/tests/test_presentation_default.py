"""Presentation prompts honour user design preferences without a fixed theme."""
import os
import sys

import pytest

BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND not in sys.path:
    sys.path.insert(0, BACKEND)

from conftest import final_buffer, run_agent


def _creation_message(llm) -> str:
    """The user message of the agent's document-creation turn."""
    for call in llm.calls:
        for m in call:
            c = str(m.get("content", ""))
            if "USER REQUEST (DOCUMENT CREATION" in c:
                return c
    return ""


def _done(explanation="done"):
    return {"thought": "done", "done": True, "explanation": explanation}


def test_default_ppt_uses_adaptive_design(scripted_llm, stub_compiler):
    llm = scripted_llm([_done()])
    run_agent("create a presentation about neural networks", "")
    msg = _creation_message(llm)
    assert msg, "expected a document-creation turn"
    assert "ADAPTIVE DESIGN" in msg
    assert "User preferences take priority" in msg
    assert "An outline slide is optional" in msg
    assert "OverBranch Standard" not in msg
    assert "Use this preamble EXACTLY" not in msg
    assert "\\definecolor{accent}" not in msg


def test_default_ppt_mentions_the_diagram_tool(scripted_llm, stub_compiler):
    llm = scripted_llm([_done()])
    run_agent("make a seminar ppt on graph theory", "")
    assert "generate_diagram" in _creation_message(llm)


def test_named_template_routes_to_get_template_theme_exactly(scripted_llm, stub_compiler):
    llm = scripted_llm([_done()])
    run_agent("create a presentation about neural networks using the nordlight template", "")
    msg = _creation_message(llm)
    assert "nordlight template" in msg
    assert "Fetch a template" in msg and "nordlight" in msg
    assert "user-requested adaptations immediately" in msg
    assert "OverBranch Standard" not in msg       # a template was asked for


def test_regalia_is_still_available_when_named(scripted_llm, stub_compiler):
    llm = scripted_llm([_done()])
    run_agent("create a ppt about compilers with the regalia theme", "")
    msg = _creation_message(llm)
    assert "regalia theme" in msg and "Fetch a template" in msg


DECK = (
    "\\documentclass[aspectratio=169]{beamer}\n\\usepackage{tikz}\n\\usetikzlibrary{calc}\n"
    "\\begin{document}\n\\begin{frame}{Architecture}\n\\end{frame}\n\\end{document}\n"
)


@pytest.mark.parametrize("instruction", [
    "create a dark minimalist presentation with 4 slides and no outline",
    "create a ppt using nordlight but change the colours to purple and use 3 slides",
    "redesign this presentation in a modern editorial style and reorder its slides",
])
def test_preferences_are_not_overridden_by_fixed_design_rules(instruction, scripted_llm, stub_compiler):
    llm = scripted_llm([_done()] * 6)
    run_agent(instruction, DECK if instruction.startswith("redesign") else "")
    prompts = "\n".join(str(m.get("content", "")) for call in llm.calls for m in call)
    assert instruction in prompts
    assert "No fixed presentation design" in prompts
    assert "reorder, split or combine frames" in prompts
    for obsolete in ("DEFAULT = OVERBRANCH STANDARD", "Never a dark title page",
                     "MANDATORY TOOL CALL ON DESIGN", "YOU MUST MAKE A TOOL CALL TO `get_template_theme`",
                     "Reproduce the template's preamble EXACTLY"):
        assert obsolete not in prompts


def test_template_catalog_has_no_fixed_ppt_default():
    from agent.template_registry import get_template_theme, list_available_themes

    themes = list_available_themes("ppt")
    assert themes
    assert not any(t["is_default"] for t in themes)
    assert "available_themes" in get_template_theme("ppt", "default")
    assert get_template_theme("ppt", "regalia").get("theme_name")


def test_generate_diagram_is_reachable_and_inserts(scripted_llm, stub_compiler):
    call = {"thought": "diagram", "tool_call": {"name": "generate_diagram", "arguments": {
        "nodes": [{"id": "a", "label": "Input", "shape": "io"},
                  {"id": "b", "label": "Model", "shape": "process"},
                  {"id": "c", "label": "Output", "shape": "terminal"}],
        "edges": [{"from": "a", "to": "b"}, {"from": "b", "to": "c"}],
        "node_id": "frame:architecture"}}}
    # Dispatch so a (possible) scope-classifier LLM call doesn't consume the diagram turn.
    state = {"turn": 0}

    def responder(messages):
        if "scope classifier" in str(messages[0].get("content", "")).lower():
            return {"scope": "TARGETED_EDIT", "confidence": 0.9, "reason": "targeted"}
        state["turn"] += 1
        return call if state["turn"] == 1 else _done("added diagram")

    scripted_llm([responder] * 8)
    events = run_agent("add a block diagram of the architecture to the architecture slide", DECK)
    buf = final_buffer(events, DECK)
    assert "\\begin{tikzpicture}" in buf
    assert "shapes.geometric" in buf


def test_repeated_topic_gets_distinct_designs(scripted_llm, stub_compiler):
    directions = set()
    for _ in range(4):
        llm = scripted_llm([_done()])
        run_agent("create a ppt about cyber threats", "")
        message = _creation_message(llm)
        direction = message.split("follow this deck direction: ")[1].split(" Adapt visuals")[0]
        directions.add(direction)
    assert len(directions) == 4
