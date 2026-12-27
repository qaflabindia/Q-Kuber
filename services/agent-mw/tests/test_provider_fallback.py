"""Provider failover is transport recovery, not a way around output checks."""
import asyncio

import pytest

from agentmw.lm import run_with_fallback
from conftest import make_settings


class ProviderError(Exception):
    def __init__(self, status):
        self.status_code = status


def test_primary_success_does_not_call_fallback(tmp_path):
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    result, model = asyncio.run(run_with_fallback(s, "primary", lambda _: pytest.fail("fallback called"), lambda lm: lm))
    assert (result, model) == ("primary", "openai/test")


@pytest.mark.parametrize("status", [408, 429, 500, 503])
def test_provider_error_uses_fallback_and_reports_model(tmp_path, status):
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    seen = []
    def run(lm):
        seen.append(lm)
        if lm == "primary":
            raise ProviderError(status)
        return "answer"
    result, model = asyncio.run(run_with_fallback(s, "primary", lambda cfg: cfg.model, run))
    assert (result, model) == ("answer", "anthropic/test")
    assert seen == ["primary", "anthropic/test"]


@pytest.mark.parametrize("error", [ProviderError(400), ValueError("invalid output")])
def test_invalid_input_or_output_does_not_failover(tmp_path, error):
    s = make_settings(tmp_path, fallback_model="anthropic/test")
    def run(_):
        raise error
    with pytest.raises(type(error)):
        asyncio.run(run_with_fallback(s, "primary", lambda _: pytest.fail("fallback called"), run))


def test_no_fallback_preserves_failure(tmp_path):
    s = make_settings(tmp_path)
    def run(_):
        raise ProviderError(503)
    with pytest.raises(ProviderError):
        asyncio.run(run_with_fallback(s, "primary", lambda _: pytest.fail("fallback called"), run))


def test_primary_timeout_leaves_budget_for_fallback(tmp_path):
    import time
    s = make_settings(tmp_path, fallback_model="anthropic/test", timeout_s=0.1)
    def run(lm):
        if lm == "primary":
            time.sleep(0.12)
        return lm
    result, model = asyncio.run(run_with_fallback(s, "primary", lambda _: "fallback", run))
    assert (result, model) == ("fallback", "anthropic/test")


@pytest.mark.parametrize("kind", ["LMRateLimitError", "LMServerError", "LMTimeoutError", "LMTransportError"])
def test_dspy_normalized_provider_errors_trigger_fallback(tmp_path, kind):
    import dspy.utils.exceptions as errors
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    def run(lm):
        if lm == "primary":
            raise getattr(errors, kind)("provider failed")
        return "answer"
    result, model = asyncio.run(run_with_fallback(s, "primary", lambda _: "fallback", run))
    assert (result, model) == ("answer", "anthropic/test")


@pytest.mark.parametrize("fallback,expected", [(None, 20), ("anthropic/test", 10)])
def test_primary_client_timeout_reserves_fallback_budget(tmp_path, monkeypatch, fallback, expected):
    import agentmw.lm as lm
    monkeypatch.setattr(lm.dspy, "LM", lambda model, **kwargs: kwargs)
    settings = make_settings(tmp_path, model="openai/test", fallback_model=fallback, timeout_s=20)
    options = lm.build_lm(settings)
    assert options["timeout"] == expected
    assert options["num_retries"] == 0

@pytest.mark.parametrize("model,expected", [("anthropic/claude-sonnet-4-5", {"anthropic-version": "2023-06-01"}), ("openai/gpt-4.1", None)])
def test_provider_request_contract_is_explicit(tmp_path, monkeypatch, model, expected):
    from agentmw import lm
    monkeypatch.setattr(lm.dspy, "LM", lambda model, **kwargs: kwargs)
    options = lm.build_lm(make_settings(tmp_path, model=model))
    assert options.get("extra_headers") == expected
    assert options["temperature"] == 0.0


# ACTG follow-up (laksh approved, 28 Nov 2026): a billing or authentication refusal needs a person (the provider account or
# the key), so it never fails over to the fallback model: that would bill another provider and hide a broken key.
class AuthError(Exception):
    def __init__(self, status, text="invalid x-api-key"):
        super().__init__(text)
        self.status_code = status


@pytest.mark.parametrize("error", [AuthError(401), AuthError(403), AuthError(400, "Your credit balance is too low to access the API"),
                                   AuthError(429, "You exceeded your current quota"), AuthError(402, "billing hard limit"),
                                   AuthError(400, "You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.")])
def test_auth_or_billing_refusal_does_not_failover(tmp_path, error):
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    def run(_):
        raise error
    with pytest.raises(AuthError):
        asyncio.run(run_with_fallback(s, "primary", lambda _: pytest.fail("fallback called"), run))


@pytest.mark.parametrize("kind", ["LMBillingError", "LMAuthError"])
def test_dspy_normalized_auth_or_billing_errors_do_not_failover(tmp_path, kind):
    import dspy.utils.exceptions as errors
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    def run(_):
        raise getattr(errors, kind)("provider refused")
    with pytest.raises(getattr(errors, kind)):
        asyncio.run(run_with_fallback(s, "primary", lambda _: pytest.fail("fallback called"), run))


def test_plain_rate_limit_still_fails_over(tmp_path):
    s = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    def run(lm):
        if lm == "primary":
            raise AuthError(429, "rate limit reached for requests per minute")
        return "answer"
    assert asyncio.run(run_with_fallback(s, "primary", lambda cfg: cfg.model, run)) == ("answer", "anthropic/test")


def test_billing_cooldown_skips_repeated_primary_calls(tmp_path):
    from agentmw.lm import ProviderAvailability, ProviderBillingBlocked
    from dspy.utils.exceptions import LMBillingError
    availability = ProviderAvailability()
    settings = make_settings(tmp_path, model="openai/test", fallback_model="anthropic/test")
    seen = []
    def run(lm):
        seen.append(lm)
        raise LMBillingError("offline billing fixture")
    with pytest.raises(LMBillingError):
        asyncio.run(run_with_fallback(settings, "primary", lambda _: pytest.fail("fallback called"), run, availability=availability))
    with pytest.raises(ProviderBillingBlocked):
        asyncio.run(run_with_fallback(settings, "primary", lambda _: pytest.fail("fallback called"), run, availability=availability))
    assert seen == ["primary"]
    assert availability.public()[0]["code"] == "provider_billing_unavailable"


def test_billing_cooldown_without_fallback_makes_no_second_model_call(tmp_path):
    from agentmw.lm import ProviderAvailability, ProviderBillingBlocked
    from dspy.utils.exceptions import LMBillingError
    availability = ProviderAvailability()
    settings = make_settings(tmp_path, model="openai/test", fallback_model=None)
    calls = []
    def run(lm):
        calls.append(lm)
        raise LMBillingError("offline billing fixture")
    with pytest.raises(LMBillingError):
        asyncio.run(run_with_fallback(settings, "primary", None, run, availability=availability))
    with pytest.raises(ProviderBillingBlocked):
        asyncio.run(run_with_fallback(settings, "primary", None, run, availability=availability))
    assert calls == ["primary"]


@pytest.mark.parametrize("model,accepts", [
    ("anthropic/claude-sonnet-4-5", True),
    ("openai/gpt-4.1", True),
    ("ollama_chat/llama3.1", True),          # unmapped local model keeps temperature=0
    ("anthropic/claude-sonnet-5", False),    # sampling parameters removed: temperature=0 is a 400
    ("anthropic/claude-opus-4-8", False),
    # The 27 Nov 2026 provider catalogue (packages/contracts/src/integrations.ts): no sampling parameters on these.
    ("anthropic/claude-sonnet-5-5", False),
    ("anthropic/claude-opus-5-5", False),
    ("anthropic/claude-haiku-5-5", False),
    ("anthropic/claude-fable-5-2", False),
    ("openai/gpt-6.2-sol", False),
    ("gemini/gemini-3.8-flash", False),
    ("openrouter/anthropic/claude-sonnet-5.5", False),  # judged by Anthropic's entry: LiteLLM has no OpenRouter row
    ("openrouter/anthropic/claude-fable-5.2", False),
    ("mistral/mistral-large-4-0", True),
    ("groq/openai/gpt-oss-120b", True),
    ("openrouter/acme/unknown-model", True),            # unknown everywhere keeps temperature=0
])
def test_temperature_zero_only_where_the_model_accepts_it(tmp_path, monkeypatch, model, accepts):
    from agentmw import lm
    assert lm.accepts_temperature_zero(model) is accepts
    monkeypatch.setattr(lm.dspy, "LM", lambda model, **kwargs: kwargs)
    options = lm.build_lm(make_settings(tmp_path, model=model))
    assert ("temperature" in options) is accepts
    if accepts:
        assert options["temperature"] == 0.0
