"""view_rendered_pages: finding the page, measuring what a reader sees, and images in the agent loop."""

import shutil

import pymupdf
import pytest

from latex_layout.visual import (ELEMENT_OVERLAP, LOW_CONTRAST, OFF_PAGE, TEXT_OVERLAP, contrast_ratio,
                                 detect_visual_issues)
from agent import layout_tools
from agent.agent_loop import (_IMAGES_GONE_NOTE, _compact_conversation_history, _content_text,
                                 _with_budget_note)
from agent.shadow_workspace import ShadowWorkspace
from agent.tools import execute_tool
from agent.visual_tools import pages_for_text, parse_pages, thumbnail_data_url
from providers.multimodal import has_image_parts, image_part, text_part

from attachment_fixtures import png_bytes, text_pdf
from conftest import result_event, run_agent

HAS_TEX = shutil.which("pdflatex") is not None


def page_pdf(draw) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page(width=400, height=300)
    draw(page)
    return doc.tobytes()


def kinds(pdf: bytes):
    return [i.type for i in detect_visual_issues(pdf, [1])]


# ---------------------------------------------------------------------------
# Which page
# ---------------------------------------------------------------------------

def test_parse_pages():
    assert parse_pages(3, 10) == [3]
    assert parse_pages("2-4", 10) == [2, 3, 4]
    assert parse_pages("1, 3; 3", 10) == [1, 3]
    assert parse_pages([2, "5-6"], 10) == [2, 5, 6]
    assert parse_pages("9-12", 10) == [9, 10]
    assert parse_pages(None, 10) == [] and parse_pages("", 10) == [] and parse_pages(0, 10) == []


def test_page_ranges_are_bounded_and_accept_spaces():
    assert parse_pages("2 to 4, 6 – 8", 10) == [2, 3, 4, 6, 7, 8]
    assert parse_pages("1-999999999999", 3) == [1, 2, 3]
    assert parse_pages(1.5, 3) == []
    assert parse_pages(float("inf"), 3) == []
    assert parse_pages(True, 3) == []


def test_image_labels_stay_adjacent_to_images():
    from agent.agent_loop import _labeled_image_parts
    parts = _labeled_image_parts([
        {"data": png_bytes(), "label": "page 7"},
        {"data": png_bytes(), "label": "figure 2"},
    ])
    assert [p["type"] for p in parts] == ["text", "image_url", "text", "image_url"]
    assert parts[0]["text"] == "page 7" and parts[2]["text"] == "figure 2"


def test_large_page_render_is_bounded_before_rasterization():
    from latex_layout.vision import render_pages
    with pymupdf.open() as doc:
        doc.new_page(width=5000, height=3000)
        pdf = doc.tobytes()
    [(page, png)] = render_pages(pdf, [1], dpi=110, max_px=1600)
    pix = pymupdf.Pixmap(png)
    assert page == 1 and max(pix.width, pix.height) <= 1600
    assert pix.width / pix.height == pytest.approx(5 / 3, rel=0.01)


def test_a_block_is_found_on_the_page_it_was_typeset_on():
    pdf = text_pdf(4)
    assert pages_for_text(pdf, "\\section{Methodology and training setup}\nThis is the body of page 2.") == [2]
    assert pages_for_text(pdf, "Results and discussion of accuracy") == [3]
    assert pages_for_text(pdf, "\\textbf{Conclusion} and future work") == [4]
    assert pages_for_text(pdf, "words that appear nowhere in this document at all") == []


# ---------------------------------------------------------------------------
# What is wrong with it
# ---------------------------------------------------------------------------

def test_a_clean_page_has_no_issues():
    def draw(page):
        page.insert_text((40, 60), "A heading", fontsize=18)
        page.insert_text((40, 100), "A line of ordinary body text.", fontsize=11)
        page.insert_text((40, 116), "Another line set at normal leading.", fontsize=11)
    assert kinds(page_pdf(draw)) == []


def test_text_printed_over_text():
    def draw(page):
        page.insert_text((40, 80), "Overprinted heading here", fontsize=16)
        page.insert_text((46, 84), "Another heading collides", fontsize=16)
    (issue,) = [i for i in detect_visual_issues(page_pdf(draw), [1]) if i.type == TEXT_OVERLAP]
    assert issue.severity == "high"
    assert issue.text == "Overprinted heading here" and issue.evidence["other_text"] == "Another heading collides"


def test_faked_bold_is_not_an_overlap():
    def draw(page):
        page.insert_text((40, 80), "Bold by overprint", fontsize=14)
        page.insert_text((40.3, 80), "Bold by overprint", fontsize=14)
    assert TEXT_OVERLAP not in kinds(page_pdf(draw))


def test_low_contrast_is_measured_from_the_rendered_pixels():
    def draw(page):
        page.insert_text((40, 80), "This sentence is almost invisible", fontsize=12, color=(0.93, 0.93, 0.9))
        page.insert_text((40, 120), "This one is fine", fontsize=12)
    (issue,) = [i for i in detect_visual_issues(page_pdf(draw), [1]) if i.type == LOW_CONTRAST]
    assert issue.text == "This sentence is almost invisible" and issue.severity == "high"
    assert issue.evidence["contrast"] < 1.6 and issue.evidence["background"] == "#FFFFFF"


def test_light_text_on_a_dark_panel_is_readable():
    def draw(page):
        page.draw_rect(pymupdf.Rect(20, 50, 380, 110), color=None, fill=(0.05, 0.1, 0.3))
        page.insert_text((40, 85), "White text on a navy banner", fontsize=14, color=(1, 1, 1))
    assert LOW_CONTRAST not in kinds(page_pdf(draw))


def test_dark_text_on_a_dark_panel_is_not():
    def draw(page):
        page.draw_rect(pymupdf.Rect(20, 50, 380, 110), color=None, fill=(0.05, 0.1, 0.3))
        page.insert_text((40, 85), "Black text on a navy banner", fontsize=14, color=(0, 0, 0))
    (issue,) = [i for i in detect_visual_issues(page_pdf(draw), [1]) if i.type == LOW_CONTRAST]
    assert issue.evidence["text_color"] == "#000000"


def test_text_crossing_the_edge_of_an_image_but_not_a_caption_on_it():
    img = pymupdf.Pixmap(png_bytes(200, 120))

    def crossing(page):
        page.insert_image(pymupdf.Rect(150, 60, 350, 180), pixmap=img)
        page.insert_text((60, 120), "A title that runs into the picture", fontsize=14)

    def on_top(page):
        page.insert_image(pymupdf.Rect(50, 60, 350, 240), pixmap=img)
        page.insert_text((80, 120), "Caption on the image", fontsize=12, color=(1, 1, 1))

    (issue,) = [i for i in detect_visual_issues(page_pdf(crossing), [1]) if i.type == ELEMENT_OVERLAP]
    assert "crosses the edge of an image" in issue.description
    assert ELEMENT_OVERLAP not in kinds(page_pdf(on_top))


def test_two_images_overlapping_and_an_image_off_the_page():
    img = pymupdf.Pixmap(png_bytes(200, 120))

    def overlapping(page):
        page.insert_image(pymupdf.Rect(40, 60, 200, 180), pixmap=img)
        page.insert_image(pymupdf.Rect(160, 100, 320, 220), pixmap=img)

    def off_page(page):
        page.insert_image(pymupdf.Rect(300, 60, 460, 180), pixmap=img)

    assert ELEMENT_OVERLAP in kinds(page_pdf(overlapping))
    (issue,) = [i for i in detect_visual_issues(page_pdf(off_page), [1]) if i.type == OFF_PAGE]
    assert issue.evidence["by_pt"] == pytest.approx(60, abs=1)


def test_contrast_ratio_matches_wcag():
    assert contrast_ratio((0, 0, 0), (255, 255, 255)) == pytest.approx(21.0, abs=0.01)
    assert contrast_ratio((255, 255, 255), (255, 255, 255)) == pytest.approx(1.0)
    assert contrast_ratio((119, 119, 119), (255, 255, 255)) == pytest.approx(4.48, abs=0.05)


# ---------------------------------------------------------------------------
# The tool
# ---------------------------------------------------------------------------

DOC = ("\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nOverprinted heading here\n\n"
       "Another heading collides\n\n\\section{Next}\nSecond page text here.\n\\end{document}\n")


@pytest.fixture
def rendered(monkeypatch):
    """The shadow compile replaced by a fixed two-page PDF with one overlap on page 1."""
    doc = pymupdf.open()
    p1 = doc.new_page(width=400, height=300)
    p1.insert_text((40, 80), "Overprinted heading here", fontsize=16)
    p1.insert_text((46, 84), "Another heading collides", fontsize=16)
    p2 = doc.new_page(width=400, height=300)
    p2.insert_text((40, 80), "Second page text here.", fontsize=12)
    pdf = doc.tobytes()
    monkeypatch.setattr(layout_tools, "_compile",
                        lambda ws: {"pdf": pdf, "infra": False, "log": "", "overfull": [], "new_errors": []})
    monkeypatch.setattr(layout_tools, "_geometry", lambda ws, code: None)
    return pdf


def test_tool_returns_the_page_image_and_the_measured_defects(rendered):
    ws = ShadowWorkspace(original_code=DOC, project_id="p", session_id="p")
    out = execute_tool("view_rendered_pages", {"text": "Overprinted heading here"}, ws)
    assert out["success"] and out["pages"] == [1] and out["page_count"] == 2
    (issue,) = [i for i in out["issues"] if i["type"] == "TEXT_OVERLAP"]
    assert issue["source_lines"] == [4, 4] and issue["source"] == "4: Overprinted heading here"
    assert issue["other_source_lines"] == [6, 6]
    assert [i["label"] for i in out["_images"]] == ["page 1"]
    assert out["_images"][0]["data"].startswith(b"\x89PNG")


def test_tool_targets(rendered):
    ws = ShadowWorkspace(original_code=DOC, project_id="p", session_id="p")
    assert execute_tool("view_rendered_pages", {"pages": "2"}, ws)["pages"] == [2]
    assert execute_tool("view_rendered_pages", {"node_id": "sec:next"}, ws)["pages"] == [2]
    # No target: the tool goes to the page where it measures a defect, not to page 1 by habit.
    untargeted = execute_tool("view_rendered_pages", {}, ws)
    assert untargeted["pages"] == [1] and "measured defects" in untargeted["resolved_from"]
    assert execute_tool("view_rendered_pages", {"node_id": "sec:nope"}, ws)["success"] is False
    missing = execute_tool("view_rendered_pages", {"text": "words found on no page whatsoever"}, ws)
    assert missing["success"] is False and "pages=<number>" in missing["error"]


def test_invalid_page_does_not_fall_back_to_an_unrelated_page(rendered):
    out = execute_tool("view_rendered_pages", {"pages": 999}, ShadowWorkspace(DOC))
    assert out["success"] is False
    assert "No valid pages" in out["error"] and "_images" not in out


def test_render_failure_keeps_measurements_and_reports_missing_image(rendered, monkeypatch):
    from latex_layout import vision
    monkeypatch.setattr(vision, "render_pages", lambda *a, **kw: [])
    out = execute_tool("view_rendered_pages", {"pages": 1}, ShadowWorkspace(DOC))
    assert out["success"] and out["issues"]
    assert out["render_failed_pages"] == [1] and out["rendered_pages"] == []
    assert not out["_images"] and "could not be rendered" in out["note"]


def test_document_scan_reports_its_coverage_limit(rendered, monkeypatch):
    from agent import visual_tools
    monkeypatch.setattr(visual_tools, "SCAN_PAGES", 1)
    out = execute_tool("view_rendered_pages", {"scan": "document"}, ShadowWorkspace(DOC))
    assert out["scan_complete"] is False and out["pages_not_scanned"] == 1
    assert out["scanned_pages"] == 1 and "first 1 of 2" in out["resolved_from"]


def test_tool_without_a_pdf_says_so(monkeypatch):
    monkeypatch.setattr(layout_tools, "_compile", lambda ws: {"pdf": None, "infra": True, "new_errors": []})
    out = execute_tool("view_rendered_pages", {"pages": 1}, ShadowWorkspace(original_code=DOC))
    assert out["success"] is False and out["skipped"] is True


def test_thumbnail_is_a_small_jpeg_data_url():
    big = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 1400, 900))
    big.clear_with(255)
    url = thumbnail_data_url(big.tobytes("png"))
    assert url.startswith("data:image/jpeg;base64,") and len(url) < 40_000


@pytest.mark.skipif(not HAS_TEX, reason="needs pdflatex")
def test_real_slide_with_an_overlap_and_invisible_text():
    deck = r"""\documentclass[aspectratio=169]{beamer}
\usepackage{tikz}
\definecolor{pale}{RGB}{238,238,230}
\begin{document}
\begin{frame}{Introduction}
  \begin{itemize}
    \item A first point about the system
  \end{itemize}
\end{frame}
\begin{frame}{Results and Discussion}
  \begin{tikzpicture}[remember picture,overlay]
    \node[anchor=north west] at ([xshift=1cm,yshift=-2.2cm]current page.north west) {\Large Overprinted heading here};
    \node[anchor=north west] at ([xshift=1.2cm,yshift=-2.3cm]current page.north west) {\Large Another heading collides};
  \end{tikzpicture}
  \vspace{2.5cm}
  {\color{pale} This sentence is almost invisible on white.}

  Normal readable sentence at the bottom.
\end{frame}
\end{document}
"""
    ws = ShadowWorkspace(original_code=deck)
    out = execute_tool("view_rendered_pages", {"node_id": "frame:results-and-discussion"}, ws)
    assert out["success"], out
    assert out["pages"] == [2]
    by_type = {i["type"]: i for i in out["issues"]}
    assert by_type["TEXT_OVERLAP"]["source_lines"] == [12, 12]
    assert by_type["TEXT_OVERLAP"]["other_source_lines"] == [13, 13]
    assert by_type["LOW_CONTRAST"]["source_lines"] == [16, 16]
    assert by_type["LOW_CONTRAST"]["evidence"]["text_color"] == "#EEEEE6"
    # The clean slide reports nothing.
    clean = execute_tool("view_rendered_pages", {"pages": 1}, ws)
    assert clean["issues"] == [] and "No overlap" in clean["summary"]


# ---------------------------------------------------------------------------
# Images in the agent loop
# ---------------------------------------------------------------------------

def test_budget_note_and_compaction_understand_image_messages():
    msg = {"role": "user", "content": [text_part("TOOL RESULT from `view_rendered_pages`:\n{}"),
                                       image_part(png_bytes())]}
    noted = _with_budget_note(msg, 2, 8, True)
    assert has_image_parts([noted]) and "[Step 2/8" in _content_text(noted["content"])
    again = _with_budget_note(noted, 3, 8, True)
    assert _content_text(again["content"]).count("[Step ") == 1   # replaced, not accumulated

    history = [{"role": "system", "content": "s"}, {"role": "user", "content": "u"},
               {"role": "assistant", "content": "{}"}, msg,
               {"role": "assistant", "content": "{}"}, {"role": "user", "content": "next"}]
    compact = _compact_conversation_history(history)
    assert not has_image_parts(compact)
    assert _IMAGES_GONE_NOTE in compact[3]["content"]
    # The newest message keeps its images.
    assert has_image_parts(_compact_conversation_history(history[:4]))


def test_the_model_is_shown_the_page_once_and_the_client_never_gets_the_bytes(rendered, scripted_llm, stub_compiler):
    seen = {}

    def after_view(messages):
        seen["with_image"] = has_image_parts(messages)
        seen["text"] = _content_text(messages[-1]["content"])
        return {"thought": "move the second heading down", "tool_call": {"name": "replace_text", "arguments": {
            "old_str": "Another heading collides", "new_str": "\\bigskip Another heading collides"}}}

    def after_edit(messages):
        seen["later_has_image"] = has_image_parts(messages)
        return {"thought": "done", "done": True, "explanation": "Moved the heading."}

    scripted_llm([
        {"thought": "classify", "scope": "TARGETED_EDIT"},
        {"thought": "look first", "tool_call": {"name": "view_rendered_pages",
                                                "arguments": {"text": "Overprinted heading here"}}},
        after_view,
        after_edit,
    ])
    events = run_agent("the two headings overlap on the first page, fix it", DOC)
    assert seen["with_image"] is True
    assert "TEXT_OVERLAP" in seen["text"] and "page image(s) accompany this message" in seen["text"]
    assert seen["later_has_image"] is False
    assert "\\bigskip Another heading collides" in result_event(events)["proposed_code"]

    tool_results = [e for e in events if e.get("type") == "tool_result" and e["tool"] == "view_rendered_pages"]
    assert tool_results and "_images" not in tool_results[0]["result"]
    assert tool_results[0]["result"]["images_attached"] == 1
    snaps = [e for e in events if e.get("type") == "page_snapshot"]
    assert snaps and snaps[0]["label"] == "page 1" and snaps[0]["image"].startswith("data:image/")
    import json
    json.dumps([e for e in events if e.get("type") != "final_diff"], default=str)   # nothing unserialisable


def test_router_strips_images_for_a_provider_that_cannot_see(monkeypatch):
    from providers.base_provider import LLMProvider
    from providers.router import ProviderRouter

    class Blind(LLMProvider):
        def __init__(self):
            self.got = None

        def get_provider_name(self):
            return "blind"

        def get_available_models(self):
            return []

        def chat(self, messages, model, **_):
            self.got = messages
            return {"content": "ok", "model_used": model, "finish_reason": "stop", "usage": {}}

    class Sighted(Blind):
        supports_images = True

    messages = [{"role": "user", "content": [text_part("look"), image_part(png_bytes())]}]
    for provider, expect_images in ((Blind(), False), (Sighted(), True)):
        router = ProviderRouter()
        monkeypatch.setattr(router, "fallback_chain", lambda *a, _p=provider, **k: [("x", _p, "m")])
        router.chat(messages, model="m")
        assert has_image_parts(provider.got) is expect_images
        if not expect_images:
            assert provider.got[0]["content"].startswith("look\n\n[1 image(s) that accompanied this message were omitted")
    assert has_image_parts(messages)   # the caller's messages are not modified


# ---------------------------------------------------------------------------
# An edit changes what it edits
# ---------------------------------------------------------------------------

def test_an_edit_to_a_tikz_document_does_not_add_libraries_the_document_already_lacked():
    """
    The healer wants \\usetikzlibrary{calc,…} in any document that uses TikZ. That is a
    need the user's document had before the edit, so a one-line change elsewhere must
    not put it in the preamble (it showed up as an extra change block in the review).
    """
    from agent.edit_guard import scoped_heal

    base = ("\\documentclass{beamer}\n\\usepackage{tikz}\n\\begin{document}\n\\begin{frame}{A}\n"
            "\\begin{tikzpicture}\n\\node at (0,0) {old};\n\\end{tikzpicture}\n\n"
            "Some text here.\n\\end{frame}\n\\end{document}\n")
    edited = base.replace("Some text here.", "Some better text here.")
    healed, _fixes, _trimmed = scoped_heal(base, edited)
    assert healed == edited

    ws = ShadowWorkspace(original_code=base)
    out = ws.str_replace("Some text here.", "Some better text here.")
    assert out["success"] and "usetikzlibrary" not in ws.get_buffer()
    # …while an edit that itself introduces the need still gets it.
    needs = base.replace("Some text here.", "\\begin{tikzpicture}\\draw ($(0,0)+(1,1)$) -- (2,2);\\end{tikzpicture}")
    healed2, fixes2, _ = scoped_heal(base.replace("\\usepackage{tikz}\n", "").replace(
        "\\begin{tikzpicture}\n\\node at (0,0) {old};\n\\end{tikzpicture}\n\n", ""), needs.replace(
        "\\usepackage{tikz}\n", "").replace("\\begin{tikzpicture}\n\\node at (0,0) {old};\n\\end{tikzpicture}\n\n", ""))
    assert "\\usepackage{tikz}" in healed2 and fixes2


# ---------------------------------------------------------------------------
# Visual requests: the loop looks first, and measures again after the edit
# ---------------------------------------------------------------------------

def test_which_requests_are_about_appearance():
    from agent.visual_tools import is_visual_request

    for text in ("the title overlaps the image on slide 3",
                 "The Results slide looks broken when I compile it",
                 "text is cut off at the bottom of the page",
                 "I can't read the caption, it is almost invisible",
                 "fix the alignment of the two columns",
                 "the table goes off the page",
                 "check how it renders and fix what is visually wrong"):
        assert is_visual_request(text), text
    for text in ("add a slide about related work",
                 "change jacob to tims ittus",
                 "add a visualisation of the pipeline as a tikz figure",
                 "render the results table as a figure environment",
                 "fix this LaTeX compilation error: Undefined control sequence",
                 "make the introduction longer"):
        assert not is_visual_request(text), text


def test_the_block_a_request_names_becomes_the_target():
    from agent.visual_tools import auto_target

    deck = ("\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}{Introduction}\nx\n\\end{frame}\n"
            "\\begin{frame}{Results and Discussion}\ny\n\\end{frame}\n\\end{document}\n")
    ws = ShadowWorkspace(original_code=deck)
    assert auto_target(ws, "the Results and Discussion slide looks broken") == {"node_id": "frame:results-and-discussion"}
    assert auto_target(ws, "fix the overlap on slide 1") == {"node_id": "frame:introduction"}
    assert auto_target(ws, "something overlaps somewhere") == {}


@pytest.fixture
def rendered_by_buffer(monkeypatch):
    """A compile whose page shows the overlap until the buffer contains \\bigskip."""
    def compile_ws(ws):
        fixed = "\\bigskip" in ws.get_buffer()
        doc = pymupdf.open()
        page = doc.new_page(width=400, height=300)
        page.insert_text((40, 80), "Overprinted heading here", fontsize=16)
        page.insert_text((46, 140 if fixed else 84), "Another heading collides", fontsize=16)
        return {"pdf": doc.tobytes(), "infra": False, "log": "", "overfull": [], "new_errors": []}

    monkeypatch.setattr(layout_tools, "_compile", compile_ws)
    monkeypatch.setattr(layout_tools, "_geometry", lambda ws, code: None)


def _targeted_scope(user_instruction, current_code, model=None, api_keys=None):
    """Scope classification without an LLM call, so a scripted reply list starts at the agent's first turn."""
    from scope_classifier import classify_scope
    from providers.router import provider_router

    def refuse(*_a, **_k):
        raise RuntimeError("no LLM for classification in this test")

    original = provider_router.chat
    provider_router.chat = refuse
    try:
        return classify_scope(user_instruction=user_instruction, current_code=current_code, model=model, api_keys=api_keys)
    finally:
        provider_router.chat = original


FIX = {"thought": "move the second heading", "tool_call": {"name": "replace_text", "arguments": {
    "old_str": "Another heading collides", "new_str": "\\bigskip Another heading collides"}}}
NOT_A_FIX = {"thought": "reword", "tool_call": {"name": "replace_text", "arguments": {
    "old_str": "Second page text here.", "new_str": "Second page text, reworded."}}}
DONE = {"thought": "done", "done": True, "explanation": "Fixed the overlap."}


def test_a_visual_request_starts_by_looking_without_asking_the_model(rendered_by_buffer, scripted_llm, stub_compiler, monkeypatch):
    first = {}

    def edit(messages):
        # The agent's first turn (a scope-classification call, when one is made, comes before it).
        first["text"] = "\n".join(_content_text(m["content"]) for m in messages)
        first["images"] = has_image_parts(messages)
        return FIX

    llm = scripted_llm([edit, DONE])
    monkeypatch.setattr("agent.agent_loop.classify_scope", _targeted_scope)
    events = run_agent("the two headings overlap each other, fix it", DOC)

    # The look happened before the model's first turn, and its result is in that turn.
    kinds_in_order = [(e["type"], e.get("tool")) for e in events if e.get("type") in ("tool_call", "tool_result")]
    assert kinds_in_order[0] == ("tool_call", "view_rendered_pages")
    assert "TOOL RESULT from `view_rendered_pages`" in first["text"] and "TEXT_OVERLAP" in first["text"]
    assert "4: Overprinted heading here" in first["text"]
    assert first["images"] is True
    data = result_event(events)
    assert "\\bigskip Another heading collides" in data["proposed_code"]
    assert "✓ Render check, page 1: no overlap" in data["explanation"]
    assert "(1 measured before the edit)" in data["explanation"]
    assert len([c for c in llm.calls if "TOOL RESULT" in str(c)]) >= 1


def test_defects_still_measured_after_the_edit_go_back_to_the_model_once(rendered_by_buffer, scripted_llm, stub_compiler):
    seen = []

    def second_try(messages):
        seen.append(_content_text(messages[-1]["content"]))
        return FIX

    scripted_llm([{"thought": "classify", "scope": "TARGETED_EDIT"}, NOT_A_FIX, DONE, second_try, DONE])
    events = run_agent("the two headings overlap each other, fix it", DOC)
    assert seen and "RENDER CHECK after your edit" in seen[0] and "TEXT_OVERLAP" in seen[0]
    data = result_event(events)
    assert "\\bigskip" in data["proposed_code"]
    assert "✓ Render check, page 1" in data["explanation"]


def test_an_unfixed_defect_is_reported_not_hidden(rendered_by_buffer, scripted_llm, stub_compiler):
    scripted_llm([{"thought": "classify", "scope": "TARGETED_EDIT"}, NOT_A_FIX, DONE,
                  {"thought": "nothing more", "done": True, "explanation": "Reworded the text."}])
    events = run_agent("the two headings overlap each other, fix it", DOC)
    data = result_event(events)
    assert data["has_changes"] is True           # the edit compiles, so it is delivered…
    assert "Render check, page 1: 1 issue(s) still measured (was 1)" in data["explanation"]   # …with the truth
    assert "✓ Render check" not in data["explanation"]


def test_an_ordinary_request_does_not_render_anything(rendered_by_buffer, scripted_llm, stub_compiler):
    scripted_llm([{"thought": "classify", "scope": "TARGETED_EDIT"}, NOT_A_FIX, DONE])
    events = run_agent("reword the sentence on the second page", DOC)
    assert not [e for e in events if e.get("tool") == "view_rendered_pages"]
    assert "Render check" not in result_event(events)["explanation"]


# ---------------------------------------------------------------------------
# Page furniture is not body text
# ---------------------------------------------------------------------------

def _deck_pdf(pages: int = 4, overflow_on: int = 0) -> bytes:
    """Slides with a page number in the footline, right of the text area — as Beamer themes place it."""
    doc = pymupdf.open()
    for i in range(1, pages + 1):
        page = doc.new_page(width=453.5, height=255.1)
        page.insert_text((30, 60), f"Slide title {i}", fontsize=14)
        page.insert_text((30, 100), "A line of body text on the slide.", fontsize=10)
        number = f"{i} / {pages}"
        page.insert_text((440 - pymupdf.get_text_length(number, fontsize=8), 244), number, fontsize=8)   # right-aligned
        if i == overflow_on:
            page.insert_text((300, 120), "A body line that really runs past the margin", fontsize=10)
    return doc.tobytes()


def test_a_page_number_outside_the_text_width_is_not_a_margin_violation():
    from latex_layout.issues import detect_layout_issues, page_furniture

    geometry = {"left": 28.3, "top": 0.0, "right": 425.2, "bottom": 251.1}
    pdf = _deck_pdf(12, overflow_on=3)      # "9 / 12" and "10 / 12" start at different x: one running line
    assert [text for _y, text in page_furniture(pdf).lines] == ["# / #"]
    issues = detect_layout_issues(pdf, geometry=geometry)
    # The footline number is on every slide and reported on none; the real overflow still is.
    assert [(i.page, i.type) for i in issues] == [(3, "MARGIN_VIOLATION")]
    assert "really runs past" in issues[0].text
    # Scanning one page still knows the line recurs on the others.
    assert detect_layout_issues(pdf, geometry=geometry, pages=[2]) == []


def test_a_single_page_has_no_running_lines():
    from latex_layout.issues import page_furniture

    assert page_furniture(_deck_pdf(1)).lines == set()


# ---------------------------------------------------------------------------
# A newly created document is checked for what is wrong in any document
# ---------------------------------------------------------------------------

def test_only_clipping_and_overlap_count_as_unambiguous():
    from latex_layout.issues import LayoutIssue
    from agent.visual_tools import is_unambiguous

    off_paper = LayoutIssue(page=1, type="MARGIN_VIOLATION", description="", evidence={"x1": 457.0, "page_width": 453.5})
    past_margin = LayoutIssue(page=1, type="MARGIN_VIOLATION", description="", evidence={"x1": 440.0, "right_edge": 425.0})
    assert is_unambiguous(off_paper) and not is_unambiguous(past_margin)
    assert is_unambiguous({"type": "TEXT_OVERLAP"}) and is_unambiguous({"type": "OFF_PAGE"})
    # Real on some pages, a theme's design on others: reported when asked, never acted on unasked.
    for kind in ("LOW_CONTRAST", "TABLE_WIDTH", "TABLE_CELL_OVERFLOW", "VERTICAL_OVERFLOW"):
        assert not is_unambiguous({"type": kind})


@pytest.fixture
def rendered_title(monkeypatch):
    """A compile whose title runs off the right edge of the slide until the buffer says \\parbox."""
    def compile_ws(ws):
        doc = pymupdf.open()
        for i in range(3):
            page = doc.new_page(width=453.5, height=255.1)
            page.insert_text((30, 60), f"Slide {i + 1}", fontsize=12)
            if i == 0:
                x = 120 if "\\parbox" in ws.get_buffer() else 300
                page.insert_text((x, 120), "A Very Long Title That Needs Room", fontsize=16)
        return {"pdf": doc.tobytes(), "infra": False, "log": "", "overfull": [], "new_errors": []}

    monkeypatch.setattr(layout_tools, "_compile", compile_ws)
    monkeypatch.setattr(layout_tools, "_geometry", lambda ws, code: None)


NEW_DECK = ("\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}\n"
            "A Very Long Title That Needs Room\n\\end{frame}\n\\end{document}\n")


def test_a_created_deck_with_a_clipped_title_goes_back_once(rendered_title, scripted_llm, stub_compiler, monkeypatch):
    monkeypatch.setattr("agent.agent_loop.classify_scope", _targeted_scope)
    told = []

    def fix(messages):
        told.append(_content_text(messages[-1]["content"]))
        return {"thought": "give the title a width", "tool_call": {"name": "replace_text", "arguments": {
            "old_str": "A Very Long Title That Needs Room",
            "new_str": "\\parbox{8cm}{A Very Long Title That Needs Room}"}}}

    scripted_llm([
        {"thought": "write", "tool_call": {"name": "replace_text", "arguments": {"old_str": "", "new_str": NEW_DECK}}},
        {"thought": "done", "done": True, "explanation": "Created the deck."},
        fix,
        {"thought": "done", "done": True, "explanation": "Created the deck."}])
    events = run_agent("create a presentation about systems", "")
    assert len(told) == 1 and "RENDER CHECK after your edit" in told[0] and "off the page edge" in told[0]
    data = result_event(events)
    assert "\\parbox{8cm}" in data["proposed_code"]
    assert "✓ Render check: nothing is cut off at the page edge and nothing overlaps on any of the 3 page(s)." in data["explanation"]


def test_a_created_deck_that_renders_fine_takes_no_extra_turn(rendered_title, scripted_llm, stub_compiler, monkeypatch):
    monkeypatch.setattr("agent.agent_loop.classify_scope", _targeted_scope)
    llm = scripted_llm([
        {"thought": "write", "tool_call": {"name": "replace_text", "arguments": {
            "old_str": "", "new_str": NEW_DECK.replace("A Very Long Title That Needs Room",
                                                         "\\parbox{8cm}{A Very Long Title That Needs Room}")}}},
        {"thought": "done", "done": True, "explanation": "Created the deck."}])
    events = run_agent("create a presentation about systems", "")
    assert not [c for c in llm.calls if "RENDER CHECK" in str(c)]
    assert "✓ Render check: nothing is cut off" in result_event(events)["explanation"]
