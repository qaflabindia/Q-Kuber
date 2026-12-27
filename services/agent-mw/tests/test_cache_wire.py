"""ACTG WP6 (T12, T25): what reaches the provider's HTTP layer, and how cached input is counted and priced. No network:
httpx.Client.send is replaced, so LiteLLM's own request building and usage parsing run unchanged."""
from __future__ import annotations

import json

import httpx
import pytest

from agentmw.app import create_app
from agentmw.limits import CACHE_READ_PRICE, CACHE_WRITE_PRICE, Limiter, input_cost
from agentmw.programs import PROGRAMS, run_program

from conftest import TODAY, Mw, make_settings, next_step_body
from test_prompt_cache import request

REPLY = ("[[ ## reasoning ## ]]\nThe profit is in the prior steps.\n\n[[ ## decision ## ]]\n"
         + json.dumps({"action": "final", "draft": "Net profit was ₹1,30,206.50."}) + "\n\n[[ ## completed ## ]]")


def _openai_reply(usage: dict) -> dict:
    return {"id": "chatcmpl-test", "object": "chat.completion", "created": 0, "model": "gpt-4.1",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": REPLY}}], "usage": usage}


@pytest.fixture(autouse=True)
def _offline(no_network):
    """Every test here is offline (conftest.no_network)."""


@pytest.fixture
def wire(monkeypatch):
    """Both of DSPy 3.4's HTTP routes, replaced at the last step before the socket: LiteLLM's (httpx) and DSPy's own
    lm15 client (its stdlib transport). Requests DSPy's client can express go to it; the rest go to LiteLLM."""
    from dspy._vendor.lm15.transports import StdlibTransport, TransportResponse

    sent: list[tuple[str, dict]] = []
    box = {"reply": None}                      # one reply for every call, or a list played in order

    def reply():
        return box["reply"].pop(0) if isinstance(box["reply"], list) else box["reply"]

    def send(self, req, **kw):
        if not req.content:                     # LiteLLM fetching its own settings, not a model call
            return httpx.Response(200, json={}, request=req)
        sent.append(("litellm", json.loads(req.content or b"{}")))
        return httpx.Response(200, json=reply(), request=req)

    def stream(self, req):
        sent.append(("lm15", json.loads(req.body or b"{}")))
        body = json.dumps(reply()).encode()
        return TransportResponse(status=200, reason="OK", headers=[("content-type", "application/json"), ("content-length", str(len(body)))],
                                 http_version="HTTP/1.1", chunks=iter([body]), release=lambda consumed=True: None)

    monkeypatch.setattr(httpx.Client, "send", send)
    monkeypatch.setattr(StdlibTransport, "stream", stream)
    return sent, box


def test_an_openai_request_carries_plain_text_and_counts_cached_input_once(tmp_path, wire):
    from agentmw.lm import build_lm

    sent, box = wire
    box["reply"] = _openai_reply({"prompt_tokens": 6100, "completion_tokens": 60, "total_tokens": 6160,
                                  "prompt_tokens_details": {"cached_tokens": 5000}})
    lm = build_lm(make_settings(tmp_path, model="openai/gpt-4.1"), api_key="sk-offline-test-0000")
    spec = PROGRAMS["next_step"]
    pred, used = run_program(spec.module(), spec, request(steps=2), lm)
    assert sent, "no request reached the HTTP layer"
    route, body = sent[-1]
    assert route == "lm15"                              # DSPy 3.4 sends a plain-text request through its own client
    for m in body["messages"]:
        assert isinstance(m["content"], str), "non-Anthropic models get no cache blocks"
        assert "cache_control" not in json.dumps(m)
    assert used.cache_read == 5000 and used.cache_write == 0
    assert used.tokens_in == 6100, route                # OpenAI's prompt_tokens already includes the cached part
    assert spec.check(request(steps=2), pred)["action"] == "final"


def test_input_cost_prices_cache_reads_and_writes_by_kind():
    # 400 uncached + 5000 read + 700 written, at $3 per million input tokens.
    assert input_cost(6100, 5000, 700, 3.0) == pytest.approx((400 + CACHE_READ_PRICE * 5000 + CACHE_WRITE_PRICE * 700) * 3 / 1e6)
    assert input_cost(6100, 0, 0, 3.0) == pytest.approx(6100 * 3 / 1e6)
    assert input_cost(100, 500, 0, 3.0) == pytest.approx(0.1 * 500 * 3 / 1e6)   # inconsistent figures never go negative


def test_the_allowance_counts_logical_input_once_and_the_cost_prices_it(tmp_path):
    lim = Limiter(60, 1_000_000, 3.0, 15.0)
    res = lim.admit("t", 50_000)
    day = lim.record(res, "next_step", "ok", 6100, 60, 0, cache_read=5000, cache_write=700)
    assert day == 6160                                  # cache reads are still input the allowance counts, once
    u = lim.snapshot()["t"]
    assert u.tokens_in == 6100
    assert u.cost_usd == pytest.approx(input_cost(6100, 5000, 700, 3.0) + 60 * 15 / 1e6)
    assert u.cost_usd < 6100 * 3 / 1e6 + 60 * 15 / 1e6  # cheaper than pricing all input in full


def _anthropic_reply(text: str) -> dict:
    return {"id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5", "stop_reason": "end_turn",
            "stop_sequence": None, "content": [{"type": "text", "text": text}], "usage": {"input_tokens": 100, "output_tokens": 20}}


def _openai_text(text: str) -> dict:
    out = _openai_reply({"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120})
    out["choices"][0]["message"]["content"] = text
    return out


@pytest.mark.parametrize("model,wrap", [("anthropic/claude-sonnet-5-5", _anthropic_reply), ("openai/gpt-4.1", _openai_text)])
def test_an_unreadable_reply_is_corrected_with_its_reason_and_full_arguments(tmp_path, wire, model, wrap):
    """Task 50e1b4db (12 Dec 2026): the second try's output schema allowed only an empty `args`, so each was refused."""
    from agentmw.lm import build_lm

    sent, box = wire
    args = {"from": "2025-04-01", "to": "2026-03-31"}
    good = "[[ ## decision ## ]]\n" + json.dumps({"action": "tool", "tool": "kuber_pnl", "args": args})
    box["reply"] = [wrap("I will look at the profit now."), wrap(good)]
    spec, req = PROGRAMS["next_step"], request(steps=1)
    pred, used = run_program(spec.module(), spec, req, build_lm(make_settings(tmp_path, model=model), api_key="sk-offline-test-0000"))
    assert len(sent) == 2 and used.lm_calls == 2
    first, second = sent[0][1], sent[1][1]
    assert not {"response_format", "output_format", "output_config", "tools"} & set(second), "the second try carries no output schema"
    assert second["messages"][:len(first["messages"])] == first["messages"], "same prompt start, so the provider's cache serves it"
    assert second.get("system") == first.get("system")
    tail = json.dumps(second["messages"][len(first["messages"]):])
    assert "I will look at the profit now." in tail and "Nothing ran" in tail
    assert spec.check(req, pred) == {"action": "tool", "tool": "kuber_pnl", "args": args}
    assert used.unreadable == ("no_decision: the reply has no decision JSON",)


@pytest.mark.parametrize("effort", [None, "medium"])
def test_step_effort_reaches_the_step_call_only_when_it_is_set(tmp_path, monkeypatch, wire, effort):
    """AGENT_MW_STEP_EFFORT: unset leaves the request as it was; set adds output_config.effort to a step call and leaves
    compose as it was."""
    sent, box = wire
    box["reply"] = {"id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-5-5",
                    "content": [{"type": "text", "text": REPLY}], "stop_reason": "end_turn",
                    "usage": {"input_tokens": 100, "output_tokens": 50}}
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-not-real")
    mw = Mw(create_app(make_settings(tmp_path, model="anthropic/claude-sonnet-5-5", step_effort=effort), today=TODAY))

    res = mw.post("/v1/next-step", next_step_body())
    assert res.status_code == 200, res.text
    assert sent[-1][1].get("output_config") == ({"effort": effort} if effort else None)

    before = len(sent)
    mw.post("/v1/compose", {"request": "profit?", "tool_outputs": []})
    assert len(sent) > before
    assert all("output_config" not in body for _, body in sent[before:])


def test_step_effort_is_read_from_the_environment_and_a_bad_value_is_ignored():
    from agentmw.config import Settings
    from agentmw.lm import takes_effort

    assert Settings.from_env({}).step_effort is None
    assert Settings.from_env({"AGENT_MW_STEP_EFFORT": " Medium "}).step_effort == "medium"
    assert Settings.from_env({"AGENT_MW_STEP_EFFORT": "fast"}).step_effort is None
    assert takes_effort("anthropic/claude-sonnet-5-5")
    for other in ("anthropic/claude-haiku-5-5", "openrouter/anthropic/claude-sonnet-5.5", "openai/gpt-4.1", None):
        assert not takes_effort(other), other
