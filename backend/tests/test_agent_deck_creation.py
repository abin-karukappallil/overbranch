from conftest import final_buffer, result_event, run_agent

REQUEST = "create a ppt for cyber threat"
CLAIM = "The eight-slide cyberthreats Beamer deck is in main.tex. Compilation has not been verified."
DECK = "\\documentclass{beamer}\n\\begin{document}\n" + "".join(
    f"\\begin{{frame}}{{{topic}}}\n{action}\n\\end{{frame}}\n"
    for topic, action in [
        ("Cyberthreats", "Protect accounts, devices and backups."),
        ("Phishing", "Verify unexpected requests through a separate channel."),
        ("Account theft", "Enable passkeys where available."),
        ("Ransomware", "Test restores from offline backups."),
        ("Unpatched software", "Enable automatic security updates."),
        ("Data exposure", "Review access to shared folders."),
        ("Incident response", "Report suspicious activity promptly."),
        ("Next steps", "Schedule a recovery exercise."),
    ]
) + "\\end{document}\n"


def test_no_write_cannot_claim_deck_exists(scripted_llm, stub_compiler):
    llm = scripted_llm([{"done": True, "explanation": CLAIM}] * 6)
    result = result_event(run_agent(REQUEST, ""))
    assert result["has_changes"] is False
    assert CLAIM not in result["explanation"]
    assert result["failure"]["document_unchanged"]
    assert len(llm.calls) <= 3


def test_complete_legacy_deck_uses_editor_tool(scripted_llm, stub_compiler):
    scripted_llm([{"proposed_code": DECK, "explanation": CLAIM}])
    events = run_agent(REQUEST, "")
    assert final_buffer(events, "").strip() == DECK.strip()
    assert any(e.get("tool") == "replace_text" for e in events)
    assert result_event(events)["compile_verified"]
    assert stub_compiler["calls"]


def test_retry_requests_real_write(scripted_llm, stub_compiler):
    llm = scripted_llm([{"done": True, "explanation": CLAIM},
                        {"tool_call": {"name": "replace_text", "arguments": {"old_str": "", "new_str": DECK}}}])
    events = run_agent(REQUEST, "")
    assert '"old_str":""' in llm.calls[1][-1]["content"]
    assert final_buffer(events, "").strip() == DECK.strip()


def test_direct_deck_never_overwrites_existing_source(scripted_llm, stub_compiler):
    original = "% Existing project notes"
    scripted_llm([{"proposed_code": DECK, "explanation": CLAIM}])
    events = run_agent(REQUEST, original)
    assert final_buffer(events, original) == original
    assert result_event(events)["failure"]["document_unchanged"]


def test_ask_mode_does_not_write_direct_deck(scripted_llm, stub_compiler):
    scripted_llm([{"proposed_code": DECK, "explanation": "Example only."}])
    events = run_agent(REQUEST, "", mode="ask")
    assert not result_event(events)["has_changes"]
    assert not any(e.get("tool") == "replace_text" for e in events)
