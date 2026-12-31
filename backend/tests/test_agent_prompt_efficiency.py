"""Lossless prompt reductions: source coverage and tool contracts stay intact."""

import json
import re

import pytest

from agent.agent_loop import _tool_observation
from agent.context_builder import build_targeted_context
from agent.shadow_workspace import ShadowWorkspace
from agent.tools import get_tools_prompt_block, prompt_tool_definitions


def test_overlapping_target_windows_send_each_source_line_once():
    code = "\n".join([
        r"\documentclass{article}", r"\begin{document}",
        r"\section{Alpha}", "Alpha sentence.",
        r"\section{Beta}", "Beta sentence.",
        r"\section{Gamma}", "Gamma sentence.", r"\end{document}",
    ])
    text, info = build_targeted_context(ShadowWorkspace(code), "Reword Alpha and Beta")
    numbered = re.findall(r"^(\d+): (.*)$", text, re.MULTILINE)
    numbers = [int(n) for n, _ in numbered]
    assert len(info["nodes"]) == 2
    assert len(numbers) == len(set(numbers))
    assert set(numbers) == set(range(1, len(code.splitlines()) + 1))
    for number, line in numbered:
        assert line == code.splitlines()[int(number) - 1]


@pytest.mark.parametrize("batch", [False, True])
def test_compact_results_preserve_nested_data_and_latex(batch):
    result = {"success": True, "content": "λ\n" + r"\textbf{Keep  spaces}",
              "nodes": [{"id": str(i), "line": i, "labels": []} for i in range(40)]}
    observed = _tool_observation("get_block", result, batch=batch)
    assert json.loads(observed) == result
    assert len(observed) < len(json.dumps(result, ensure_ascii=False))


def test_visual_observation_keeps_valid_json_and_coverage_when_shortened():
    result = {"success": True, "issues": [{"source": "Large source " * 100} for _ in range(20)],
              "scan_complete": False, "pages_not_scanned": 10,
              "image_labels_attached": ["page 3"], "issue_total": 20}
    observed = _tool_observation("view_rendered_pages", result, batch=True)
    parsed = json.loads(observed)
    assert len(observed) <= 3500
    assert parsed["issues"] and parsed["issues_omitted_from_prompt"] > 0
    assert parsed["scan_complete"] is False and parsed["pages_not_scanned"] == 10
    assert parsed["image_labels_attached"] == ["page 3"]
    assert len(result["issues"]) == 20


@pytest.mark.parametrize("mode", ["edit", "ask"])
def test_compact_tool_reference_retains_every_parameter_and_description(mode):
    block = get_tools_prompt_block(mode)
    old_lines = ["AVAILABLE TOOLS:"]
    for i, tool in enumerate(prompt_tool_definitions(mode), 1):
        assert f"`{tool['name']}`" in block
        assert tool["description"] in block
        params = []
        for name, spec in tool.get("parameters", {}).items():
            required = name in tool.get("required", [])
            assert f"{name}{'' if required else '?'}:{spec.get('type', 'string')}" in block
            assert spec.get("description", "") in block
            params.append(f"    - {name}: {spec.get('type', 'string')}"
                          f"{' (REQUIRED)' if required else ' (optional)'} — {spec.get('description', '')}")
        old_lines.extend([f"\n{i}. `{tool['name']}`", f"   {tool['description']}",
                          "   Parameters:\n" + ("\n".join(params) or "    (no parameters)")])
    assert len(block) < len("\n".join(old_lines)) * 0.95


def test_worklist_tools_are_documented_only_when_needed():
    for name in ("insert_into_chunk", "rewrite_chunk"):
        assert f"`{name}`" in get_tools_prompt_block("edit", worklist=True)
        assert f"`{name}`" not in get_tools_prompt_block("ask", worklist=True)
        assert f"`{name}`" not in get_tools_prompt_block("edit")


def test_ask_stays_read_only_after_inspecting_source(scripted_llm):
    from conftest import run_agent
    llm = scripted_llm([
        {"tool_call": {"name":"inspect_document", "arguments":{}}},
        {"done":True, "explanation":"An article."},
    ])
    run_agent("What class is used in this file?", r"\documentclass{article}\begin{document}Hello\end{document}", mode="ask")
    assert len(llm.calls) == 2
    assert "ASK MODE" in llm.calls[0][0]["content"]
    assert "replace_text" not in llm.calls[0][0]["content"]
    assert "Keep the workspace unchanged" in llm.calls[1][-1]["content"]
