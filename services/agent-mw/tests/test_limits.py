"""Per-tenant rate limit, token budget, cost accounting, /metrics and the bounded model call."""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from agentmw.app import create_app
from agentmw.config import MAX_TOKENS_CEILING, TIMEOUT_CEILING_S, Settings
from agentmw.limits import Limiter, Reservation, attempt_tokens
from conftest import TODAY, Mw, make_settings, next_step_body


def test_rate_limit_is_per_tenant(tmp_path, fake_lm):
    m = Mw(create_app(make_settings(tmp_path, rate_per_minute=2), lm=fake_lm, today=TODAY))
    assert [m.post("/v1/next-step", next_step_body(), tenant="t1").status_code for _ in range(3)] == [200, 200, 429]
    assert m.post("/v1/next-step", next_step_body(), tenant="t1").json()["error"] == "rate_limited"
    assert m.post("/v1/next-step", next_step_body(), tenant="t2").status_code == 200


def test_daily_token_budget(tmp_path, fake_lm):
    import json
    budget = attempt_tokens(len(json.dumps(next_step_body()).encode()), 0, make_settings(tmp_path).max_tokens) + 1
    m = Mw(create_app(make_settings(tmp_path, tokens_per_day=budget), lm=fake_lm, today=TODAY))
    codes = [m.post("/v1/next-step", next_step_body()).status_code for _ in range(6)]
    assert codes[0] == 200 and codes[-1] == 429


def test_limiter_window_slides():
    now = [1000.0]
    lim = Limiter(1, 10**9, 3, 15, clock=lambda: now[0])
    assert isinstance(lim.admit("t", 50), Reservation) and lim.admit("t", 50) == "rate_limited"
    now[0] += 61
    assert isinstance(lim.admit("t", 50), Reservation)


def test_budget_is_atomic_and_survives_new_workers(tmp_path):
    path = tmp_path / "shared.sqlite3"
    workers = [Limiter(60, 1000, 3, 15, database=path) for _ in range(2)]
    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(lambda i: workers[i % 2].admit("t", 250), range(12)))
    admitted = [value for value in outcomes if isinstance(value, Reservation)]
    assert len(admitted) == 4 and outcomes.count("budget_exhausted") == 8
    restarted = Limiter(60, 1000, 3, 15, database=path)
    assert restarted.admit("t", 250) == "budget_exhausted"
    restarted.record(admitted[0], "next_step", "timeout", 0, 0)
    assert restarted.admit("t", 200) == "budget_exhausted"
    workers[0].record(admitted[1], "next_step", "ok", 40, 10)
    assert isinstance(restarted.admit("t", 200), Reservation)


def test_record_returns_the_day_total_the_allowance_counts(tmp_path):
    lim = Limiter(60, 10_000, 3, 15, database=tmp_path / "day.sqlite3")
    a, b = lim.admit("t", 1000), lim.admit("t", 1000)
    # A timeout keeps its reservation; a settled call counts what it used.
    assert lim.record(a, "next_step", "timeout", 0, 0) == 2000
    assert lim.record(b, "next_step", "ok", 300, 50) == 1350


def test_answers_carry_the_day_total_and_allowance(tmp_path, fake_lm):
    # No deployment default since 12 Dec 2026: the limit shown is the workspace allowance, and null when none is set.
    m = Mw(create_app(make_settings(tmp_path), lm=fake_lm, today=TODAY))
    meta = m.post("/v1/next-step", next_step_body(), tenant="t-day").json()["meta"]
    assert meta["dayLimit"] is None and meta["dayTokens"] == meta["tokensIn"] + meta["tokensOut"]
    m = Mw(create_app(make_settings(tmp_path, tokens_per_day=5_000_000), lm=fake_lm, today=TODAY))
    assert m.post("/v1/next-step", next_step_body(), tenant="t-day2").json()["meta"]["dayLimit"] == 5_000_000


def test_metrics_counts_tokens_and_cost_per_tenant(mw, responder_box):
    mw.post("/v1/next-step", next_step_body(), tenant="t1")
    responder_box["fn"] = lambda m: {"reasoning": "", "decision": {"action": "tool", "tool": "nope", "args": {}}}
    mw.post("/v1/next-step", next_step_body(), tenant="t1")
    text = mw.get("/metrics").text
    assert 'agentmw_requests_total{tenant="t1",program="next_step",outcome="ok"} 1' in text
    assert 'agentmw_requests_total{tenant="t1",program="next_step",outcome="tool_not_in_catalogue"} 1' in text
    tin = int(next(l for l in text.splitlines() if l.startswith('agentmw_tokens_in_total{tenant="t1"}')).split()[-1])
    cost = float(next(l for l in text.splitlines() if l.startswith('agentmw_cost_usd_total{tenant="t1"}')).split()[-1])
    assert tin > 0 and cost > 0
    assert "agentmw_processing_approved 1" in text
    assert "Chart of accounts" not in text           # no request content in metrics


def test_model_call_times_out(tmp_path, fake_lm, responder_box):
    def slow(messages):
        time.sleep(1.5)
        return {"reasoning": "", "decision": {"action": "final", "draft": "late"}}
    responder_box["fn"] = slow
    m = Mw(create_app(make_settings(tmp_path, timeout_s=1.0), lm=fake_lm, today=TODAY))
    r = m.post("/v1/next-step", next_step_body())
    assert r.status_code == 504 and r.json()["error"] == "model_timeout"


def test_provider_error_is_502_without_detail(mw, responder_box):
    def boom(messages):
        raise RuntimeError("secret prompt text here")
    responder_box["fn"] = boom
    r = mw.post("/v1/next-step", next_step_body())
    assert r.status_code == 502 and "secret prompt" not in r.text


def test_bounds_cannot_be_raised_by_env():
    s = Settings.from_env({"AGENT_MW_MAX_TOKENS": "999999", "AGENT_MW_TIMEOUT_S": "9999"})
    assert s.max_tokens == MAX_TOKENS_CEILING and s.timeout_s == TIMEOUT_CEILING_S


def test_lm_is_configured_bounded(tmp_path):
    from agentmw.lm import build_lm
    lm = build_lm(make_settings(tmp_path, model="anthropic/claude-x", max_tokens=512, timeout_s=5.0))
    assert lm.model == "anthropic/claude-x" and lm.kwargs.get("max_tokens") == 512 and lm.kwargs.get("temperature") == 0.0
    assert build_lm(make_settings(tmp_path)) is None


def test_body_size_limit(mw):
    r = mw.post("/v1/next-step", b"x" * (600 * 1024))
    assert r.status_code == 413


def test_fake_model_refused_in_production(tmp_path, monkeypatch):
    import pytest
    from agentmw.lm import build_lm
    monkeypatch.setenv("AGENT_MW_ENV", "production")
    with pytest.raises(RuntimeError):
        build_lm(make_settings(tmp_path, model="fake"))
    monkeypatch.setenv("AGENT_MW_ENV", "development")
    assert build_lm(make_settings(tmp_path, model="fake")).model == "fake/deterministic"


def test_workspace_allowance_overrides_the_deployment_default():
    """AGT-37: a workspace's own allowance (set by its Admin, sent with its provider) replaces the default."""
    lim = Limiter(60, 1000, 3, 15)
    assert lim.admit("t", 900) is not None and lim.admit("t", 900) == "budget_exhausted"
    assert isinstance(lim.admit("t", 900, tokens_per_day=20_000), Reservation)
    assert lim.admit("u", 1500, tokens_per_day=None) == "budget_exhausted"


def test_provider_detail_keeps_the_reason_and_drops_quoted_text():
    from agentmw.app import provider_detail
    e = RuntimeError('You have reached your specified API usage limits. Prompt said "pay vendor 12,000"')
    e.status, e.provider_code = 400, "invalid_request_error"
    d = provider_detail(e)
    assert "status=400" in d and "invalid_request_error" in d and "usage limits" in d and "12,000" not in d


def test_provider_detail_reads_the_json_reason():
    from agentmw.app import provider_detail
    e = RuntimeError('[m] litellm.BadRequestError: AnthropicException - {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits."},"request_id":"req_1"}')
    e.status = 400
    d = provider_detail(e)
    assert "code=invalid_request_error" in d and "usage limits" in d


def test_a_low_credit_balance_is_a_billing_refusal():
    from dspy.utils.exceptions import LMInvalidRequestError
    from agentmw.lm import is_billing
    e = LMInvalidRequestError("AnthropicException - Your credit balance is too low to access the Anthropic API.", status=400)
    assert is_billing(e)
    assert not is_billing(LMInvalidRequestError("tools.3.input_schema: invalid", status=400))


def test_a_refused_call_returns_its_reservation(tmp_path):
    lim = Limiter(60, 10_000, 3, 15, database=tmp_path / "rel.sqlite3")
    a = lim.admit("t", 4000)
    lim.release(a, "next_step", "refused")
    b = lim.admit("t", 9000)
    assert isinstance(b, Reservation)


def test_only_provider_refusals_count_as_unused():
    from agentmw.app import refused_before_use
    from agentmw.lm import ProviderBillingBlocked
    e400 = RuntimeError("refused"); e400.status = 400
    e500 = RuntimeError("server"); e500.status = 500
    assert refused_before_use(ProviderBillingBlocked(), single_attempt=False)
    assert refused_before_use(e400, single_attempt=True)
    assert not refused_before_use(e400, single_attempt=False)
    assert not refused_before_use(e500, single_attempt=True)
    assert not refused_before_use(TimeoutError(), single_attempt=True)


def test_schema_rejection_says_where_and_why_without_the_value():
    import jsonschema
    from agentmw.programs import schema_problem
    schema = {"type": "object", "properties": {"objective": {"type": "string", "maxLength": 10}}}
    err = next(jsonschema.Draft202012Validator(schema).iter_errors({"objective": "x" * 400}))
    msg = schema_problem(err)
    assert msg.startswith("objective is longer than 10 characters") and "xxxx" not in msg


def test_an_unknown_call_holds_a_realistic_maximum_not_its_whole_reservation(tmp_path):
    lim = Limiter(60, 10_000_000, 3, 15, database=tmp_path / "hold.sqlite3")
    r = lim.admit("t", 600_000)
    assert lim.record(r, "next_step", "timeout", 0, 0, 150_000) == 150_000
    r2 = lim.admit("t", 600_000)
    assert lim.record(r2, "next_step", "error", 0, 0) == 750_000


def test_no_limit_unless_set(tmp_path, fake_lm):
    """12 Dec 2026: the deployment sets no daily or per-minute limit; only an Admin's workspace allowance limits a tenant."""
    from agentmw.config import Settings
    assert Settings.from_env({}).tokens_per_day is None and Settings.from_env({}).rate_per_minute is None
    assert Settings.from_env({"AGENT_MW_TOKENS_PER_DAY": "0", "AGENT_MW_RATE_PER_MINUTE": "0"}).tokens_per_day is None
    assert Settings.from_env({"AGENT_MW_TOKENS_PER_DAY": "5000000"}).tokens_per_day == 5_000_000
    lim = Limiter(None, None, 3, 15)
    assert all(isinstance(lim.admit("t", 10**9), Reservation) for _ in range(200))   # no budget, no rate limit
    assert lim.admit("u", 1500, tokens_per_day=1000) == "budget_exhausted"           # a workspace's own allowance still holds


def test_a_cache_read_is_priced_at_the_answering_models_ratio():
    from agentmw.limits import cache_read_price, input_cost

    for name in ("claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "openrouter/anthropic/claude-sonnet-5.5",
                 "anthropic/claude-opus-5-5"):
        assert cache_read_price(name) == 0.05, name
    for name in (None, "", "unknown", "anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5", "openai/gpt-4.1"):
        assert cache_read_price(name) == 0.1, name
    assert input_cost(1_000_000, 1_000_000, 0, 2.0, "anthropic/claude-sonnet-5-5") == pytest.approx(0.10)
    assert input_cost(1_000_000, 1_000_000, 0, 2.0) == pytest.approx(0.20)


def test_the_model_changes_the_reported_cost_and_nothing_the_allowance_counts():
    costs, days = [], []
    for model in (None, "anthropic/claude-sonnet-5-5"):
        lim = Limiter(None, 1_000_000, 2.0, 10.0)
        r = lim.admit("t1", 5_000)
        days.append(lim.record(r, "next_step", "ok", 4_000, 100, 0, 3_000, 0, model))
        costs.append(lim.snapshot()["t1"].cost_usd)
    assert days == [4_100, 4_100]
    assert costs[0] - costs[1] == pytest.approx(3_000 * 0.05 * 2.0 / 1e6)
