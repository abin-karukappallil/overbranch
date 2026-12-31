"""Primary/fallback inference, cancellation, deadlines, and shared caller contracts.

No external services: endpoints are stubs or local HTTP streaming servers.
"""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

import pytest

from conftest import result_event, run_agent

from cancellation import CancellationToken, LLMOperationCancelled
from providers.base_provider import LLMProvider, LLMProviderError
from providers.errors import OUTAGE_MESSAGE, FailureKind, classify, classify_exception, outage_retrying
from providers.router import CYCLE_BACKOFF_SECONDS, DEFAULT_MODEL, ProviderRouter

PRIMARY_URL = "https://primary.example/v1"
FALLBACK_URL = "https://fallback.example/v1"
# A larger pinned test chain exercises retry/cooldown accounting independently
# of the two deployment endpoints.
NAMES = ["G1", "G2", "G3", "G4", "G5", "MODEL", "OVERMODEL"]


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for prefix in ("LLM", "LLM_FALLBACK"):
        for suffix in ("BASE_URL", "API_KEY", "MODEL", "REASONING_EFFORT"):
            monkeypatch.delenv(f"{prefix}_{suffix}", raising=False)
    for var in ("LLM_ATTEMPT_WALL_CAP", "LLM_GATEWAY_COOLDOWN", "LLM_IDLE_TIMEOUT"):
        monkeypatch.delenv(var, raising=False)
    # Stress the existing optional cycle behavior; deployment default is one.
    monkeypatch.setenv("LLM_CHAIN_CYCLES", "12")
    monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", "1")


def configure(monkeypatch, primary=PRIMARY_URL, fallback=FALLBACK_URL):
    for prefix, url, key, model in (
        ("LLM", primary, "primary-key", "primary-model"),
        ("LLM_FALLBACK", fallback, "fallback-key", "fallback-model"),
    ):
        monkeypatch.setenv(f"{prefix}_BASE_URL", url)
        monkeypatch.setenv(f"{prefix}_API_KEY", key)
        monkeypatch.setenv(f"{prefix}_MODEL", model)


def err(status: Optional[int], msg: str = "boom", kind: Optional[FailureKind] = None) -> LLMProviderError:
    return LLMProviderError(msg, status_code=status, provider="stub", kind=kind)


class StubGateway(LLMProvider):
    """Answers, or raises, according to ``outcomes`` (the last one repeats)."""

    supports_images = True

    def __init__(self, name: str, log: List[str], outcomes: Optional[List[Any]] = None):
        self.name = name
        self.log = log
        self.outcomes = outcomes if outcomes is not None else [None]
        self.calls = 0

    def get_provider_name(self) -> str:
        return self.name

    def get_available_models(self):
        return []

    def chat(self, messages, model, temperature=0.1, max_tokens=4096, api_keys=None, cancel_token=None):
        self.log.append(self.name)
        outcome = self.outcomes[min(self.calls, len(self.outcomes) - 1)]
        self.calls += 1
        if isinstance(outcome, BaseException):
            raise outcome
        if callable(outcome):
            return outcome(self, messages, model)
        return {"content": f"answer from {self.name}", "model_used": model, "finish_reason": "stop", "usage": {}}


class Harness:
    def __init__(self, router: ProviderRouter, gateways: List[StubGateway], log: List[str]):
        self.router, self.gateways, self.log = router, gateways, log
        self.sleeps: List[float] = []
        self.now = 1000.0

    def chat(self, **kw):
        kw.setdefault("messages", [{"role": "user", "content": "hi"}])
        kw.setdefault("model", DEFAULT_MODEL)
        return self.router.chat(**kw)


def make(outcomes: Optional[Dict[str, List[Any]]] = None, names: List[str] = NAMES) -> Harness:
    outcomes = outcomes or {}
    log: List[str] = []
    gateways = [StubGateway(n, log, outcomes.get(n)) for n in names]
    router = ProviderRouter()
    router.set_gateway_chain([(g.name, g) for g in gateways])
    h = Harness(router, gateways, log)
    router._clock = lambda: h.now

    def fake_sleep(seconds: float) -> None:
        h.sleeps.append(seconds)
        h.now += seconds

    router._sleep = fake_sleep
    return h


def all_down(status: int = 503) -> Dict[str, List[Any]]:
    return {n: [err(status)] for n in NAMES}


@pytest.fixture
def primary_retries(monkeypatch):
    monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", "5")
    monkeypatch.setenv("LLM_CHAIN_CYCLES", "1")

    def build(outcomes=None):
        h = make(outcomes, names=["primary", "fallback"])
        for provider in h.gateways:
            provider.default_model = provider.name + "-model"
        return h

    return build


@pytest.mark.parametrize("failure", [err(503), err(504, "timed out"),
                                    err(None, "Model returned an empty response.")])
def test_five_primary_attempts_precede_fallback(primary_retries, failure):
    seen = []

    def fail(gateway, messages, model):
        seen.append((messages, model))
        raise failure

    h = primary_retries({"primary": [fail]})
    observer = []
    messages = [{"role": "user", "content": "Create a diagram"}]
    response = h.chat(messages=messages, observer=observer.append)
    assert h.log == ["primary"] * 5 + ["fallback"]
    assert seen == [(messages, "primary-model")] * 5
    assert response["provider"] == "fallback" and response["model_used"] == "fallback-model"
    assert response["is_fallback"] is True
    assert sum(h.sleeps) == pytest.approx(1 + 2 + 4 + 8)
    assert [attempt["attempt"] for attempt in observer] == list(range(1, 7))
    assert {attempt["total"] for attempt in observer} == {6}
    assert [attempt["will_retry"] for attempt in observer] == [True] * 5 + [False]


@pytest.mark.parametrize("successful_attempt", [1, 3, 5])
def test_successful_primary_retry_stops_without_using_fallback(primary_retries, successful_attempt):
    h = primary_retries({"primary": [err(503)] * (successful_attempt - 1) + [None]})
    response = h.chat()
    assert h.log == ["primary"] * successful_attempt
    assert response["provider"] == "primary" and response["is_fallback"] is False
    assert h.gateways[1].calls == 0


def test_new_requests_keep_full_retry_budget_despite_previous_failures(primary_retries):
    h = primary_retries({"primary": [err(503)], "fallback": [err(503)]})
    for _ in range(2):
        h.log.clear()
        with pytest.raises(LLMProviderError) as caught:
            h.chat()
        assert h.log == ["primary"] * 5 + ["fallback"]
        assert len(caught.value.attempts) == 6
        assert caught.value.attempts[-1]["will_retry"] is False


def test_cancellation_during_primary_retry_stops_before_next_request(primary_retries):
    h = primary_retries({"primary": [err(503)]})
    token = CancellationToken("primary-retry")
    h.router._sleep = lambda seconds: token.cancel("user stop")
    with pytest.raises(LLMOperationCancelled):
        h.chat(cancel_token=token)
    assert h.log == ["primary"]


def test_diagram_generation_uses_primary_retry_budget(primary_retries, monkeypatch):
    from agent import diagram_tools
    from providers.router import provider_router

    tikz = r"\begin{tikzpicture}\node {Climate};\end{tikzpicture}"
    h = primary_retries({"primary": [err(503)] * 4 + [
        lambda gateway, messages, model: {"content": tikz, "model_used": model},
    ]})
    monkeypatch.setattr(provider_router, "chat", h.router.chat)
    monkeypatch.setattr(diagram_tools, "_verify_tikz", lambda latex: (True, []))
    result = diagram_tools.build_diagram_llm("Climate system", "block", "horizontal", None)
    assert result["verified"] is True
    assert "tikzpicture" in result["latex"]
    assert h.log == ["primary"] * 5


@pytest.mark.parametrize("value,expected", [(None, 5), ("invalid", 5), ("3", 3), ("0", 1)])
def test_primary_retry_configuration(monkeypatch, value, expected):
    from providers.config import get_primary_attempts

    if value is None:
        monkeypatch.delenv("LLM_PRIMARY_ATTEMPTS")
    else:
        monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", value)
    assert get_primary_attempts() == expected


# --- configuration ------------------------------------------------------------

def test_endpoints_keep_urls_keys_and_models_paired(monkeypatch):
    configure(monkeypatch)
    router = ProviderRouter()
    chain = router.fallback_chain(router.get_default_model())
    assert [(name, p.base_url, p.config.api_key, model) for name, p, model in chain] == [
        ("primary", PRIMARY_URL, "primary-key", "primary-model"),
        ("fallback", FALLBACK_URL, "fallback-key", "fallback-model"),
    ]
    assert router.get_fast_model() == router.get_strong_model() == "primary-model"


@pytest.mark.parametrize("field", ["BASE_URL", "API_KEY", "MODEL"])
def test_incomplete_fallback_is_disabled(monkeypatch, field):
    configure(monkeypatch)
    monkeypatch.setenv(f"LLM_FALLBACK_{field}", " ")
    assert [name for name, _, _ in ProviderRouter().fallback_chain("")] == ["primary"]


def test_fallback_only_works_when_primary_is_unavailable(monkeypatch):
    configure(monkeypatch)
    monkeypatch.delenv("LLM_API_KEY")
    router = ProviderRouter()
    assert router.get_default_model() == "fallback-model"
    assert [name for name, _, _ in router.fallback_chain("")] == ["fallback"]


def test_unconfigured_catalog_is_empty_and_request_reports_outage():
    router = ProviderRouter()
    assert router.get_available_models() == {"providers": [], "default_model": ""}
    with pytest.raises(LLMProviderError, match=OUTAGE_MESSAGE):
        router.chat([{"role": "user", "content": "hi"}], "")


def test_catalog_lists_only_configured_models(monkeypatch):
    configure(monkeypatch)
    data = ProviderRouter().get_available_models()
    assert data["default_model"] == "primary-model"
    assert data["providers"] == [{"name": "Configured models", "models": [
        {"id": "primary-model", "label": "primary-model", "default": True},
        {"id": "fallback-model", "label": "fallback-model", "default": False},
    ]}]


def test_duplicate_model_ids_are_listed_once_but_keep_both_endpoints(monkeypatch):
    configure(monkeypatch)
    monkeypatch.setenv("LLM_FALLBACK_MODEL", "primary-model")
    router = ProviderRouter()
    assert len(router.get_available_models()["providers"][0]["models"]) == 1
    assert len(router.fallback_chain("primary-model")) == 2


def test_stale_model_selections_use_configured_endpoint_models(monkeypatch):
    configure(monkeypatch)
    router = ProviderRouter()
    for requested in ("", "old-vendor/model", "auto:smart", "primary-model"):
        assert [model for _, _, model in router.fallback_chain(requested)] == ["primary-model", "fallback-model"]


def test_fallback_model_selection_does_not_bypass_primary(monkeypatch):
    configure(monkeypatch)
    assert [(name, model) for name, _, model in ProviderRouter().fallback_chain("fallback-model")] == [
        ("primary", "primary-model"), ("fallback", "fallback-model"),
    ]


@pytest.mark.parametrize("field,value", [("BASE_URL", "https://changed.example/v1"),
                                          ("API_KEY", "new-key"), ("MODEL", "new-model")])
def test_endpoint_changes_rebuild_the_provider(monkeypatch, field, value):
    configure(monkeypatch)
    router = ProviderRouter()
    first = router.fallback_chain("")[0][1]
    monkeypatch.setenv(f"LLM_{field}", value)
    second = router.fallback_chain("")[0][1]
    assert second is not first
    assert router.fallback_chain("")[1][1].config.api_key == "fallback-key"


@pytest.mark.parametrize("overrides,expected_keys", [
    (None, ("primary-key", "fallback-key")),
    ({"primary": "user-primary"}, ("user-primary", "fallback-key")),
    ({"fallback": "user-fallback"}, ("primary-key", "user-fallback")),
])
@pytest.mark.parametrize("requested_model", ["primary-model", "fallback-model"])
def test_sdk_requests_use_each_endpoints_own_credentials_and_model(monkeypatch, overrides, expected_keys, requested_model):
    from types import SimpleNamespace
    from providers.model_provider import ModelProvider

    configure(monkeypatch)
    requests = []

    def client_for_key(provider, key, base_url=None):
        def create(**kwargs):
            requests.append((base_url, key, kwargs["model"]))
            if base_url == PRIMARY_URL:
                raise LLMProviderError("down", status_code=503)
            return iter([SimpleNamespace(choices=[SimpleNamespace(
                delta=SimpleNamespace(content="ok"), finish_reason="stop",
            )])])
        return SimpleNamespace(responses=SimpleNamespace(create=create), chat=SimpleNamespace(completions=SimpleNamespace(create=create)))

    monkeypatch.setattr(ModelProvider, "_get_client_for_key", client_for_key)
    router = ProviderRouter()
    response = router.chat([{"role": "user", "content": "hi"}], requested_model,
                           api_keys=overrides, allow_fallback=False)
    assert requests == [
        (PRIMARY_URL, expected_keys[0], "primary-model"),
        (FALLBACK_URL, expected_keys[1], "fallback-model"),
    ]
    assert response["model_used"] == "fallback-model" and response["is_fallback"]


def test_default_is_one_pass_and_invalid_cycles_use_default(monkeypatch):
    from providers.config import get_chain_cycles
    monkeypatch.delenv("LLM_CHAIN_CYCLES")
    assert get_chain_cycles() == 1
    monkeypatch.setenv("LLM_CHAIN_CYCLES", "invalid")
    assert get_chain_cycles() == 1


@pytest.mark.parametrize("value,expected", [("32000", 32000), ("invalid", 120000),
                                           ("0", 120000), ("-1", 120000)])
def test_context_budget_is_configurable_for_arbitrary_models(monkeypatch, value, expected):
    from context_strategy import get_available_input_tokens, get_model_context_window

    monkeypatch.setenv("LLM_CONTEXT_WINDOW", value)
    assert get_model_context_window("any-model-name") == expected
    assert get_available_input_tokens("any-model-name") == int(expected * 0.75)


@pytest.mark.parametrize("path,status,visible", [
    ("/api/collab/presence", 200, False),
    ("/api/collab/presence?project_id=test", 204, False),
    ("/api/collab/presence", 401, True),
    ("/api/collab/presence", 403, True),
    ("/api/collab/presence", 500, True),
    ("/api/agent/run", 200, True),
])
def test_presence_logging_keeps_failures_and_other_requests(monkeypatch, path, status, visible):
    import logging
    from logging_config import PresenceAccessFilter

    monkeypatch.setenv("COLLAB_DEBUG", "0")
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0,
                               '%s - "%s %s HTTP/%s" %d',
                               ("127.0.0.1", "POST", path, "1.1", status), None)
    assert PresenceAccessFilter().filter(record) is visible
    monkeypatch.setenv("COLLAB_DEBUG", "1")
    assert PresenceAccessFilter().filter(record) is True


@pytest.mark.parametrize("configured,show_info", [("WARNING", False), ("INFO", True)])
def test_http_logging_can_be_enabled_without_hiding_warnings(monkeypatch, caplog, configured, show_info):
    import logging
    from logging_config import configure_logging

    clients = [logging.getLogger(name) for name in ("httpx", "httpx2", "httpcore")]
    previous = [client.level for client in clients]
    monkeypatch.setenv("HTTP_LOG_LEVEL", configured)
    try:
        configure_logging()
        for client in clients:
            client.info("Routine HTTP request")
            client.warning("HTTP request failed")
        assert sum(record.message == "Routine HTTP request" for record in caplog.records) == (3 if show_info else 0)
        assert sum(record.message == "HTTP request failed" for record in caplog.records) == 3
    finally:
        for client, level in zip(clients, previous):
            client.setLevel(level)


# --- order, cycles, backoff ----------------------------------------------------

def test_first_gateway_answers_and_nothing_else_is_called():
    h = make()
    resp = h.chat()
    assert resp["content"] == "answer from G1" and resp["provider"] == "G1"
    assert resp["is_fallback"] is False
    assert h.log == ["G1"]


def test_gateways_are_tried_in_order_until_one_answers():
    h = make({n: [err(503)] for n in NAMES[:5]})
    resp = h.chat()
    assert h.log == NAMES[:6]
    assert resp["provider"] == "MODEL" and resp["is_fallback"] is True
    assert [a["ok"] for a in resp["attempts"]] == [False] * 5 + [True]
    assert [a["provider"] for a in resp["attempts"]] == NAMES[:6]


def test_last_gateway_is_the_last_resort():
    h = make({n: [err(504)] for n in NAMES[:-1]})
    assert h.chat()["provider"] == "OVERMODEL"
    assert h.log == NAMES


def test_whole_chain_is_cycled_twelve_times_then_outage():
    h = make(all_down(503))
    with pytest.raises(LLMProviderError) as ei:
        h.chat()
    assert len(h.log) == 7 * 12
    # strictly g1..overmodel, repeated
    assert h.log == NAMES * 12
    assert str(ei.value) == OUTAGE_MESSAGE == "Model outage — please retry."
    assert len(ei.value.attempts) == 84
    assert list(CYCLE_BACKOFF_SECONDS) == [1.0, 2.0, 4.0, 8.0, 15.0]


def test_backoff_between_cycles_is_1_2_4_8_15_then_15():
    h = make(all_down(503))
    waits: List[float] = []

    def record_wait(seconds: float, cancel_token) -> None:
        waits.append(seconds)
        h.now += seconds

    h.router._wait = record_wait
    with pytest.raises(LLMProviderError):
        h.chat()
    assert waits == [1.0, 2.0, 4.0, 8.0] + [15.0] * 7  # 11 gaps between 12 cycles


def test_real_wait_is_sliced_so_cancellation_is_noticed():
    h = make()
    slices: List[float] = []
    h.router._sleep = slices.append
    h.router._wait(1.0, None)
    assert slices == [0.25] * 4


def test_cycles_follow_llm_chain_cycles(monkeypatch):
    monkeypatch.setenv("LLM_CHAIN_CYCLES", "3")
    h = make(all_down(503))
    with pytest.raises(LLMProviderError):
        h.chat()
    assert h.log == NAMES * 3


def test_a_later_cycle_can_still_succeed():
    # G1 fails the first cycle only; every other gateway is always down.
    outcomes = {n: [err(503)] for n in NAMES}
    outcomes["G1"] = [err(503), None]
    h = make(outcomes)
    resp = h.chat()
    assert h.log == NAMES + ["G1"]
    assert resp["provider"] == "G1" and resp["is_fallback"] is True
    assert h.sleeps and sum(h.sleeps) == pytest.approx(1.0)


def test_allow_fallback_false_is_a_single_pass_without_backoff():
    h = make(all_down(503))
    with pytest.raises(LLMProviderError) as ei:
        h.chat(allow_fallback=False)
    assert h.log == NAMES
    assert h.sleeps == []
    assert str(ei.value) == OUTAGE_MESSAGE


def test_observer_gets_attempt_numbers_for_the_retry_status_line():
    h = make({"G1": [err(503)]})
    seen: List[Dict[str, Any]] = []
    h.chat(observer=seen.append)
    first = seen[0]
    assert first["ok"] is False and first["will_retry"] is True
    assert first["attempt"] == 1 and first["total"] == 84 and first["cycles"] == 12
    assert outage_retrying(first["attempt"] + 1, first["total"]) == "Model outage — retrying (2/84)…"
    assert seen[-1]["ok"] is True and seen[-1]["will_retry"] is False


def test_final_failed_attempt_is_not_marked_will_retry():
    h = make(all_down(503))
    seen: List[Dict[str, Any]] = []
    with pytest.raises(LLMProviderError):
        h.chat(observer=seen.append)
    assert [a["will_retry"] for a in seen[:-1]] == [True] * 83
    assert seen[-1]["will_retry"] is False


def test_chat_json_and_fast_tier_use_the_same_chain():
    h = make({"G1": [err(503)]})
    assert h.router.chat_fast_tier([{"role": "user", "content": "x"}])["provider"] == "G2"

    ok = '{"a": 1}'
    h2 = make({"G1": [lambda g, m, mod: {"content": ok, "model_used": mod, "finish_reason": "stop", "usage": {}}]})
    from providers.router import TaskType
    assert h2.router.chat_json_with_retry([{"role": "user", "content": "x"}], TaskType.TASK_CLASSIFICATION, ["a"]) == {"a": 1}
    assert h2.log == ["G1"]


# --- 30s cooldown --------------------------------------------------------------

def test_a_gateway_that_timed_out_is_skipped_for_30_seconds():
    h = make({"G1": [err(504, "timed out", FailureKind.TIMEOUT), None]})
    first = h.chat()
    assert first["provider"] == "G2"
    assert h.log == ["G1", "G2"]

    h.log.clear()
    h.now += 10  # still cooling
    second = h.chat()
    assert second["provider"] == "G2"
    assert h.log == ["G2"], "G1 must be skipped while cooling"

    h.log.clear()
    h.now += 25  # 35s after the failure: cooled down
    third = h.chat()
    assert h.log == ["G1"] and third["provider"] == "G1"


def test_5xx_starts_a_cooldown_but_429_does_not():
    h = make({"G1": [err(500)], "G2": [err(429)]})
    h.chat()
    h.log.clear()
    h.chat()
    assert h.log[0] == "G2"  # G1 cooling, G2 (429) is not


def test_when_every_gateway_is_cooling_all_of_them_are_tried():
    h = make(all_down(503))
    with pytest.raises(LLMProviderError):
        h.chat(allow_fallback=False)
    assert h.log == NAMES
    h.log.clear()
    # all seven are cooling now; a new call must still walk the full chain, in order
    with pytest.raises(LLMProviderError):
        h.chat(allow_fallback=False)
    assert h.log == NAMES


def test_cooldown_does_not_skip_in_the_first_cycle_of_a_fresh_request_when_all_are_healthy():
    h = make()
    h.chat()
    h.chat()
    assert h.log == ["G1", "G1"]


def test_success_clears_a_cooldown():
    h = make({"G1": [err(503), None]})
    h.chat()
    h.now += 31
    h.log.clear()
    assert h.chat()["provider"] == "G1"
    h.log.clear()
    assert h.chat()["provider"] == "G1"  # healthy again, no residual cooldown


# --- 400 -----------------------------------------------------------------------

def test_bad_request_advances_but_stops_cycling_after_one_pass():
    h = make({n: [err(400, "invalid messages")] for n in NAMES})
    with pytest.raises(LLMProviderError) as ei:
        h.chat()
    assert h.log == NAMES, "one full pass, then stop"
    assert h.sleeps == []
    assert str(ei.value) == OUTAGE_MESSAGE
    assert ei.value.kind == FailureKind.BAD_REQUEST


def test_bad_request_on_one_gateway_still_lets_the_next_answer():
    h = make({"G1": [err(400, "nope")]})
    assert h.chat()["provider"] == "G2"


def test_a_400_mid_pass_ends_the_run_after_that_pass():
    outcomes = {n: [err(503)] for n in NAMES}
    outcomes["G3"] = [err(400)]
    h = make(outcomes)
    with pytest.raises(LLMProviderError):
        h.chat()
    assert h.log == NAMES


# --- cancellation --------------------------------------------------------------

def test_cancellation_is_raised_immediately():
    h = make({"G1": [LLMOperationCancelled()]})
    with pytest.raises(LLMOperationCancelled):
        h.chat()
    assert h.log == ["G1"]


def test_cancelled_token_stops_before_any_call():
    h = make()
    tok = CancellationToken("t")
    tok.cancel("stop")
    with pytest.raises(LLMOperationCancelled):
        h.chat(cancel_token=tok)
    assert h.log == []


def test_cancellation_during_the_backoff_is_honoured():
    h = make(all_down(503))
    tok = CancellationToken("t")
    real_sleep = h.router._sleep

    def sleep_then_cancel(seconds: float) -> None:
        real_sleep(seconds)
        tok.cancel("user stop")

    h.router._sleep = sleep_then_cancel
    with pytest.raises(LLMOperationCancelled):
        h.chat(cancel_token=tok)
    assert h.log == NAMES  # one cycle, then cancelled in the first back-off


# --- timeouts: liveness, not deadlines -------------------------------------------

def test_an_attempt_is_capped_by_the_wall_clock(monkeypatch):
    monkeypatch.setenv("LLM_ATTEMPT_WALL_CAP", "0.2")
    release = threading.Event()
    seen_tokens: List[Any] = []

    def hang(gw, messages, model):
        release.wait(5)
        return {"content": "late", "model_used": model, "finish_reason": "stop", "usage": {}}

    class Tracking(StubGateway):
        def chat(self, messages, model, temperature=0.1, max_tokens=4096, api_keys=None, cancel_token=None):
            seen_tokens.append(cancel_token)
            return super().chat(messages, model, temperature, max_tokens, api_keys, cancel_token)

    log: List[str] = []
    g1, g2 = Tracking("G1", log, [hang]), StubGateway("G2", log)
    router = ProviderRouter()
    router.set_gateway_chain([("G1", g1), ("G2", g2)])
    try:
        resp = router.chat([{"role": "user", "content": "x"}], DEFAULT_MODEL)
    finally:
        release.set()
    assert resp["provider"] == "G2"
    assert resp["attempts"][0]["failure"] == FailureKind.TIMEOUT.value
    # the abandoned attempt was told to stop
    assert seen_tokens[0].is_cancelled()


def test_final_attempt_is_bounded_too(monkeypatch):
    monkeypatch.setenv("LLM_ATTEMPT_WALL_CAP", "0.2")
    release = threading.Event()

    def hang(gw, messages, model):
        release.wait(5)

    log: List[str] = []
    router = ProviderRouter()
    router.set_gateway_chain([("G1", StubGateway("G1", log, [hang]))])
    router._sleep = lambda s: None
    monkeypatch.setenv("LLM_CHAIN_CYCLES", "1")
    t0 = time.time()
    try:
        with pytest.raises(LLMProviderError) as ei:
            router.chat([{"role": "user", "content": "x"}], DEFAULT_MODEL)
    finally:
        release.set()
    assert time.time() - t0 < 3
    assert str(ei.value) == OUTAGE_MESSAGE


class _GatewayServer:
    """A local OpenAI-style streaming endpoint with a scripted behaviour."""

    def __init__(self, behaviour: str):
        self.behaviour = behaviour
        self.requests = 0
        self.payloads = []
        self.paths = []
        self.stop = threading.Event()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):  # quiet
                pass

            def do_POST(self):
                outer.requests += 1
                outer.paths.append(self.path)
                length = int(self.headers.get("Content-Length") or 0)
                outer.payloads.append(json.loads(self.rfile.read(length)))
                if outer.behaviour == "503":
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error": "down"}')
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()

                def chunk(text, finish=None, reasoning=None):
                    if self.path == "/v1/responses":
                        def emit(kind, **fields):
                            event = {"type":kind, **fields}
                            self.wfile.write(f"event: {kind}\ndata: {json.dumps(event)}\n\n".encode())
                            self.wfile.flush()
                        if reasoning:
                            emit("response.reasoning_summary_text.delta", delta=reasoning)
                        if text:
                            emit("response.output_text.delta", delta=text)
                        if finish:
                            limited = finish == "length"
                            limit = outer.payloads[-1]["max_output_tokens"] if limited else 1
                            status = "incomplete" if limited else "completed"
                            emit("response." + status, response={
                                "status":status, "model":"test-model", "output":[],
                                "incomplete_details":{"reason":"max_output_tokens"} if limited else None,
                                "usage":{"input_tokens":304, "output_tokens":limit, "total_tokens":304+limit,
                                         "output_tokens_details":{"reasoning_tokens":limit if limited else 0}},
                            })
                        return
                    delta = {"content": text} if text else {}
                    if reasoning:
                        delta["reasoning"] = reasoning
                    payload = {"id": "c", "object": "chat.completion.chunk", "created": 0,
                               "model": "test-model",
                               "choices": [{"index": 0, "delta": delta,
                                            "finish_reason": finish}]}
                    self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                    self.wfile.flush()

                if outer.behaviour == "empty":
                    chunk("", "stop")
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                if outer.behaviour in ("limited", "recovers"):
                    chunk("", reasoning="private-placeholder")
                    if outer.behaviour == "limited" or outer.requests == 1:
                        chunk("", "length")
                        if self.path == "/v1/responses":
                            return
                        limit = outer.payloads[-1]["max_tokens"]
                        usage = {"prompt_tokens": 304, "completion_tokens": limit, "total_tokens": limit + 304,
                                 "completion_tokens_details": {"reasoning_tokens": limit}}
                        stats = {"choices": [], "usage": usage, "model": "test-model",
                                 "id": "c", "object": "chat.completion.chunk", "created": 0}
                        self.wfile.write(f"data: {json.dumps(stats)}\n\ndata: [DONE]\n\n".encode())
                        return
                if outer.behaviour == "stall":
                    chunk("par")
                    outer.stop.wait(10)  # then silence: an idle stream
                    return
                if outer.behaviour == "slow":
                    for word in ["one ", "two ", "three ", "four ", "five "]:
                        chunk(word)
                        time.sleep(0.3)  # every gap < idle timeout, whole answer > idle timeout
                    chunk("", "stop")
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                chunk("ok")
                chunk("", "stop")
                self.wfile.write(b"data: [DONE]\n\n")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}/v1"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.stop.set()
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def servers():
    made: List[_GatewayServer] = []

    def make_server(behaviour: str) -> _GatewayServer:
        s = _GatewayServer(behaviour)
        made.append(s)
        return s

    yield make_server
    for s in made:
        s.close()


def test_reasoning_only_limit_recovers_on_same_primary(monkeypatch, servers, caplog):
    from trace import AgentTrace

    primary, fallback = servers("recovers"), servers("ok")
    configure(monkeypatch, primary.url, fallback.url)
    monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", "5")
    monkeypatch.setenv("LLM_REASONING_EFFORT", "none")
    router = ProviderRouter()
    router._sleep = lambda _: None
    trace = AgentTrace()
    reply = router.chat([{"role": "user", "content": "diagram"}], "primary-model",
                        max_tokens=2400, observer=trace.record_llm_attempt)
    assert reply["content"] == "ok" and not trace.fallback_used
    assert [body["max_output_tokens"] for body in primary.payloads] == [2400, 4800]
    assert all(body["reasoning"]["effort"] == "none" for body in primary.payloads)
    assert fallback.requests == 0
    assert trace.llm_attempts[0]["failure"] == "output_limit"
    assert trace.llm_attempts[0]["status_code"] == 200
    assert "reasoning_tokens=2400" in caplog.text
    assert "private-placeholder" not in caplog.text


def test_retry_limit_and_effort_stay_local_to_primary(monkeypatch, servers):
    primary, fallback = servers("limited"), servers("ok")
    configure(monkeypatch, primary.url, fallback.url)
    monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", "5")
    monkeypatch.setenv("LLM_FALLBACK_REASONING_EFFORT", "low")
    router = ProviderRouter()
    router._sleep = lambda _: None
    reply = router.chat([{"role": "user", "content": "diagram"}], "primary-model", max_tokens=2400)
    assert [body["max_output_tokens"] for body in primary.payloads] == [2400, 4800, 8192, 8192, 8192]
    assert all("reasoning" not in body for body in primary.payloads)
    assert reply["is_fallback"] and fallback.requests == 1
    assert fallback.payloads[0]["max_tokens"] == 2400
    assert fallback.payloads[0]["reasoning_effort"] == "low"


def test_empty_stream_without_length_does_not_increase_budget(monkeypatch, servers):
    primary, fallback = servers("empty"), servers("ok")
    configure(monkeypatch, primary.url, fallback.url)
    monkeypatch.setenv("LLM_PRIMARY_ATTEMPTS", "2")
    router = ProviderRouter()
    router._sleep = lambda _: None
    reply = router.chat([{"role": "user", "content": "diagram"}], "primary-model", max_tokens=2400)
    assert [body["max_output_tokens"] for body in primary.payloads] == [2400, 2400]
    assert reply["attempts"][0]["failure"] == "unavailable"
    assert reply["is_fallback"]


def test_an_idle_stream_fails_over_to_the_next_gateway(monkeypatch, servers):
    stalled, healthy = servers("stall"), servers("ok")
    configure(monkeypatch, stalled.url, healthy.url)
    monkeypatch.setenv("LLM_IDLE_TIMEOUT", "1")
    router = ProviderRouter()
    import openai  # noqa: F401 — the SDK's first import is slow; keep it out of the timing below
    t0 = time.time()
    resp = router.chat([{"role": "user", "content": "hi"}], DEFAULT_MODEL)
    assert resp["content"] == "ok"
    assert resp["attempts"][0]["ok"] is False
    assert resp["attempts"][0]["failure"] == FailureKind.TIMEOUT.value
    assert resp["is_fallback"] is True
    assert time.time() - t0 < 6, "the stalled gateway must be given up on at the idle timeout, not waited out"
    assert stalled.requests == 1 and healthy.requests == 1


def test_a_slow_but_streaming_answer_is_not_cut_off(monkeypatch, servers):
    slow, healthy = servers("slow"), servers("ok")
    configure(monkeypatch, slow.url, healthy.url)
    monkeypatch.setenv("LLM_IDLE_TIMEOUT", "1")  # whole answer takes ~1.5s+, each gap is 0.3s
    router = ProviderRouter()
    resp = router.chat([{"role": "user", "content": "hi"}], DEFAULT_MODEL)
    assert resp["content"] == "one two three four five "
    assert resp["is_fallback"] is False
    assert healthy.requests == 0


def test_http_5xx_from_a_real_gateway_falls_over_and_cools_down(monkeypatch, servers):
    down, healthy = servers("503"), servers("ok")
    configure(monkeypatch, down.url, healthy.url)
    router = ProviderRouter()
    assert router.chat([{"role": "user", "content": "hi"}], DEFAULT_MODEL)["content"] == "ok"
    assert down.requests == 1
    router.chat([{"role": "user", "content": "hi"}], DEFAULT_MODEL)
    assert down.requests == 1, "cooling gateway is skipped"
    assert healthy.requests == 2


# --- failure classification -------------------------------------------------------

def test_classify_text_and_status():
    assert classify(None, "Resource_Exhausted")[0] == FailureKind.RATE_LIMIT
    assert classify(404, "model not found")[0] == FailureKind.MODEL_UNAVAILABLE
    assert classify(429, '{"retry_after": 12}') == (FailureKind.RATE_LIMIT, 12.0)


def test_transport_errors_are_classified_without_relying_on_text():
    import httpx

    assert classify_exception(httpx.ReadTimeout(""))[0] == FailureKind.TIMEOUT
    assert classify_exception(httpx.ConnectError("[Errno 111]"))[0] == FailureKind.UNAVAILABLE
    assert classify_exception(TimeoutError())[0] == FailureKind.TIMEOUT


# --- callers go through the chain ---------------------------------------------------

def test_pdf2latex_uses_the_full_chain(monkeypatch):
    """allow_fallback=True is the contract: a page call walks and cycles the whole chain."""
    from pdf2latex.llm import _chat
    from providers.router import provider_router

    captured_kwargs: Dict[str, Any] = {}

    def fake_chat(*args, **kwargs):
        captured_kwargs.update(kwargs)
        return {"content": "latex body"}

    monkeypatch.setattr(provider_router, "chat", fake_chat)
    res = _chat([{"role": "user", "content": "test"}], max_tokens=1000, token=CancellationToken("test"))
    assert res == "latex body"
    assert captured_kwargs.get("allow_fallback") is True
    assert captured_kwargs.get("model") == provider_router.get_default_model()


def test_pdf2latex_llm_available_follows_the_gateway_config(monkeypatch):
    from pdf2latex.llm import llm_available

    assert llm_available() is False
    monkeypatch.setenv("LLM_BASE_URL", PRIMARY_URL)
    assert llm_available() is False  # URL alone is incomplete
    monkeypatch.setenv("LLM_API_KEY", "k")
    assert llm_available() is False  # Model is also required
    monkeypatch.setenv("LLM_MODEL", "primary-model")
    assert llm_available() is True


def test_pdf2latex_does_not_nest_retries_on_top_of_the_chain(monkeypatch):
    import asyncio

    from pdf2latex import llm
    from providers.router import provider_router

    configure(monkeypatch)
    calls = {"n": 0}

    def failing(messages, max_tokens, token):
        calls["n"] += 1
        raise LLMProviderError(OUTAGE_MESSAGE)

    monkeypatch.setattr(llm, "_chat", failing)
    with pytest.raises(llm.LLMCallFailed):
        asyncio.run(llm.complete("sys", "user", timeout=30, retries=2, concurrency=1))
    assert provider_router.chain_active()
    assert calls["n"] == 1


def test_file_analyzer_streams_through_the_chain_and_keeps_its_sse_shape(monkeypatch, tmp_path):
    import file_analyzer
    from providers.router import provider_router

    seen: Dict[str, Any] = {}

    def fake_chat(messages, model, **kw):
        seen["model"] = model
        seen["kw"] = kw
        return {"content": "x" * 900, "usage": {"prompt_tokens": 3}, "provider": "G2"}

    monkeypatch.setattr(provider_router, "chat", fake_chat)
    f = tmp_path / "a.txt"
    f.write_text("hello")
    provider = file_analyzer.FileAnalysisProvider()
    events = [e for e in provider.analyze_file_stream(str(f), "a.txt", "text/plain", "what is this?")
              if e.startswith("data: ")]
    payloads = [json.loads(e[6:]) for e in events]
    assert [p.get("chunk") for p in payloads[:-1]] == ["x" * 400, "x" * 400, "x" * 100]
    assert payloads[-1] == {"done": True, "filename": "a.txt", "mimeType": "text/plain"}
    assert seen["model"] == provider_router.get_default_model()

    result = provider.analyze_file(str(f), "a.txt", "text/plain", "what is this?")
    assert result.analysis == "x" * 900 and result.usage["promptTokens"] == 3


def test_file_analyzer_reports_only_the_outage_message(monkeypatch, tmp_path):
    import file_analyzer
    from fastapi import HTTPException
    from providers.router import provider_router

    def boom(*a, **kw):
        raise LLMProviderError("G1 HTTP 503 secret detail", status_code=503)

    monkeypatch.setattr(provider_router, "chat", boom)
    f = tmp_path / "a.txt"
    f.write_text("hello")
    provider = file_analyzer.FileAnalysisProvider()
    events = [json.loads(e[6:]) for e in provider.analyze_file_stream(str(f), "a.txt", "text/plain", "q")
              if e.startswith("data: ")]
    assert events == [{"error": True, "detail": OUTAGE_MESSAGE}]
    with pytest.raises(HTTPException) as ei:
        provider.analyze_file(str(f), "a.txt", "text/plain", "q")
    assert ei.value.detail == OUTAGE_MESSAGE


def test_file_analysis_upload_uses_shared_router(monkeypatch):
    import asyncio
    import io
    import file_analyzer
    from fastapi import Request, UploadFile
    from providers.router import provider_router

    seen = []

    def fake_chat(messages, model, **kwargs):
        seen.append((messages, model))
        return {"content": "Document summary", "provider": "fallback"}

    monkeypatch.setattr(provider_router, "chat", fake_chat)
    result = asyncio.run(file_analyzer.analyze_file_endpoint(
        request=Request({"type": "http"}),
        file=UploadFile(filename="notes.txt", file=io.BytesIO(b"Research notes")),
        prompt="Summarize these notes", model=None, stream=False, auth_info={},
    ))
    assert result.analysis == "Document summary" and result.provider == "fallback"
    assert "Research notes" in seen[0][0][1]["content"]


def test_agent_failure_wording_is_the_outage_message():
    from agent.agent_loop import _friendly_llm_error

    for e in (err(429), err(504, "timed out"), err(400), err(None, "weird"), RuntimeError("x")):
        e.attempts = [{"provider": "G1", "failure": "timeout"}]
        assert _friendly_llm_error(e) == OUTAGE_MESSAGE


# --- responding model attribution in chat -------------------------------------

CHAT_DOC = "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nOriginal text.\n\\end{document}\n"


@pytest.mark.parametrize("mode", ["ask", "edit"])
def test_chat_reports_actual_fallback_model(mode, scripted_llm, stub_compiler, monkeypatch):
    replies = [{"done": True, "explanation": "Here is my reply."}]
    if mode == "edit":
        replies.insert(0, {"thought": "edit", "tool_call": {"name": "replace_text", "arguments": {
            "old_str": "Original text.", "new_str": "Updated text.",
        }}})
    llm = scripted_llm(replies)

    def chat(*args, observer=None, **kwargs):
        response = llm(*args, **kwargs)
        response.update(model_used="fallback-actual-model", provider="fallback", is_fallback=True)
        if observer:
            observer({"provider": "primary", "model": "requested-model", "ok": False})
            observer({"provider": "fallback", "model": "fallback-actual-model", "ok": True})
        return response

    from providers.router import provider_router
    monkeypatch.setattr(provider_router, "chat", chat)
    data = result_event(run_agent("In the Intro section, change Original text to Updated text.", CHAT_DOC,
                                  mode=mode, model="requested-model"))
    assert data["model_used"] == "fallback-actual-model"
    assert data["is_fallback"] is True
    assert data["has_changes"] is (mode == "edit")


def test_chat_does_not_attribute_an_outage_to_the_requested_model(scripted_llm, stub_compiler):
    scripted_llm([LLMProviderError("Model outage", status_code=503)])
    data = result_event(run_agent("Explain this document.", CHAT_DOC, mode="ask", model="requested-model"))
    assert data["model_used"] is None

def test_responses_images_history_and_fallback_are_isolated(monkeypatch, servers):
    primary, fallback = servers("503"), servers("ok")
    configure(monkeypatch, primary.url, fallback.url)
    messages = [
        {"role":"system", "content":"Inspect a figure."},
        {"role":"assistant", "content":"Which one?"},
        {"role":"user", "content":[{"type":"text", "text":"This one"},
                                   {"type":"image_url", "image_url":{"url":"data:image/png;base64,YQ=="}}]},
    ]
    reply = ProviderRouter().chat(messages, DEFAULT_MODEL)
    assert reply["is_fallback"]
    assert primary.paths == ["/v1/responses"]
    assert fallback.paths == ["/v1/chat/completions"]
    request = primary.payloads[0]
    assert request["store"] is False and request["stream"] is True
    assert request["instructions"] == messages[0]["content"]
    assert request["input"][0] == messages[1]
    assert request["input"][1]["content"] == [
        {"type":"input_text", "text":"This one"},
        {"type":"input_image", "image_url":"data:image/png;base64,YQ==", "detail":"auto"},
    ]
    assert "messages" not in request and "max_tokens" not in request
    assert fallback.payloads[0]["messages"] == messages
    assert messages[-1]["content"][-1]["type"] == "image_url"
