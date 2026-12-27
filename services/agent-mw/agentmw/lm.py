"""Provider-agnostic model configuration through DSPy's LM (LiteLLM model strings):

    AGENT_MW_MODEL=anthropic/claude-sonnet-5-5 | openai/gpt-6.2-sol | gemini/gemini-3.8-flash | ollama_chat/llama3.1 | ...

Platform keys are read by the provider client from the environment (ANTHROPIC_API_KEY, OPENAI_API_KEY,
...). ORG-08: a request signed by the core may carry the workspace's own provider (model, key, endpoint),
used for that call only; nothing else (the model's output, an unsigned caller) can choose one. AGENT_MW_API_BASE optionally
points at a local server (ollama). Temperature is 0 where the model accepts it (models without sampling
parameters run at their fixed default), responses are not cached, and max tokens and the
client timeout are bounded by config.py.
"""
from __future__ import annotations

import os
import asyncio
import re
import time
from dataclasses import replace

import dspy
from dspy.utils.exceptions import (LMAuthError, LMBillingError, LMRateLimitError, LMServerError, LMTimeoutError, LMTransportError)

from .config import Settings


def build_lm(settings: Settings, api_key: str | None = None, api_base: str | None = None) -> dspy.LM | None:
    """`api_key`/`api_base` (ORG-08): a workspace's own provider for this LM; otherwise the environment's."""
    if not settings.model:
        return None
    if settings.model == "fake":
        # Offline deterministic stand-in for local end-to-end runs; never in production.
        if os.environ.get("AGENT_MW_ENV", "production") == "production":
            raise RuntimeError("AGENT_MW_MODEL=fake is refused when AGENT_MW_ENV=production")
        from .fake_lm import FakeLM, heuristic_responder
        return FakeLM(heuristic_responder)
    kwargs: dict = {}
    if settings.model.startswith("anthropic/"):
        # Pin the API version explicitly; sampling parameters are decided per model below.
        kwargs["extra_headers"] = {"anthropic-version": "2023-06-01"}
    base = api_base or (None if api_key else os.environ.get("AGENT_MW_API_BASE"))
    if base:
        kwargs["api_base"] = base
    if api_key:
        kwargs["api_key"] = api_key
    if accepts_temperature_zero(settings.model):
        kwargs["temperature"] = 0.0
    # else: the model has removed sampling parameters (e.g. Claude Sonnet 5, Opus 4.7+, OpenAI reasoning
    # models) and rejects temperature=0 with a 400; omit it and let the provider use its fixed default.
    return dspy.LM(settings.model, max_tokens=settings.max_tokens, cache=False,
                   num_retries=0, timeout=settings.timeout_s / 2 if settings.fallback_model else settings.timeout_s, **kwargs)


# Anthropic's own models known to take output_config.effort. Others, and other providers, are sent nothing.
_EFFORT_MODELS = {"claude-sonnet-5-5", "claude-sonnet-5", "claude-opus-5-5", "claude-opus-5"}


def takes_effort(model: str | None) -> bool:
    provider, _, name = str(model or "").partition("/")
    return provider == "anthropic" and name in _EFFORT_MODELS


def accepts_temperature_zero(model: str) -> bool:
    """Ask LiteLLM, which enforces each provider's sampling-parameter rules, whether `model` takes temperature=0.

    Only a definite "unsupported" answer omits the parameter; an unknown model or provider (a local server, a
    workspace's custom endpoint) keeps the deterministic temperature=0 the programs were written for."""
    import litellm
    model = _underlying(model, litellm.model_cost)
    try:
        name, provider, _, _ = litellm.get_llm_provider(model)
        litellm.get_optional_params(model=name, custom_llm_provider=provider, temperature=0.0)
    except litellm.UnsupportedParamsError:
        return False
    except Exception:
        return True
    return True


# OpenRouter names a model "<vendor>/<model>" with dots in Anthropic's versions (anthropic/claude-sonnet-5.5). LiteLLM's
# OpenRouter rows lag behind the vendors' (some are missing; anthropic/claude-fable-5.2 lets temperature through where
# Anthropic's own row does not), so an OpenRouter model is judged by the vendor's own row when LiteLLM has one.
_OPENROUTER_VENDORS = {"google": "gemini"}


def _underlying(model: str, known) -> str:
    if not model.startswith("openrouter/"):
        return model
    vendor, _, name = model.removeprefix("openrouter/").partition("/")
    if not name:
        return model
    if vendor == "anthropic":
        name = name.replace(".", "-")
    direct = f"{_OPENROUTER_VENDORS.get(vendor, vendor)}/{name}"
    return direct if direct in known or name in known else model


# 28 Nov 2026 live check: Anthropic words a workspace spend limit as "You have reached your specified workspace API usage
# limits"; the old pattern missed the word "workspace", so 63 refusals were treated as model errors and retried.
_BILLING = re.compile(r"credit balance is too low|specified (?:workspace )?API usage limits|insufficient_quota|exceeded your current quota|billing", re.I)


def is_billing(error: BaseException) -> bool:
    """A billing or credit refusal. Anthropic reports a low credit balance or a spend limit as a 400 invalid request,
    not a billing error (supervised run DG2, 19 Nov 2026: 15 retries, then "tell the agent what to try")."""
    if isinstance(error, LMBillingError):
        return True
    status = getattr(error, "status", None) or getattr(error, "status_code", None)
    return status in (400, 402, 403, 429) and bool(_BILLING.search(str(error)))


def is_auth(error: BaseException) -> bool:
    """The provider refused the key itself (401/403, not a billing refusal): someone must fix the key."""
    if isinstance(error, LMAuthError):
        return True
    status = getattr(error, "status", None) or getattr(error, "status_code", None)
    return status in (401, 403) and not is_billing(error)


def may_fallback(error: Exception) -> bool:
    """Fail over on outages only: rate limits, server errors, timeouts and broken connections. Never on invalid input or
    rejected output, and (ACTG follow-up, laksh approved 28 Nov 2026) never on a billing or authentication refusal: those
    need a person to fix the account or the key, and a silent switch would bill another provider and hide a broken key."""
    if is_billing(error) or is_auth(error) or isinstance(error, (ProviderBillingBlocked, LMBillingError)):
        return False
    if isinstance(error, (LMRateLimitError, LMServerError, LMTimeoutError, LMTransportError)):
        return True
    status = getattr(error, "status_code", None)
    return (isinstance(status, int) and (status in (408, 429) or status >= 500)) or isinstance(
        error, (TimeoutError, ConnectionError)) or type(error).__name__ in ("APIConnectionError", "APITimeoutError", "Timeout")


class ProviderBillingBlocked(Exception):
    """A known billing failure is cooling down; do not spend another request probing it."""


class ProviderAvailability:
    def __init__(self):
        self.failures = {}

    def check(self, model):
        failure = self.failures.get(model)
        if failure and time.monotonic() < failure[0]:
            raise ProviderBillingBlocked()

    def failed(self, model, error):
        if is_billing(error):
            self.failures[model] = (time.monotonic() + 300, time.time())

    def succeeded(self, model):
        self.failures.pop(model, None)

    def public(self):
        return [{"model": model, "code": "provider_billing_unavailable", "observedAt": observed,
                 "retryAfterSeconds": max(0, int(until - time.monotonic()))}
                for model, (until, observed) in self.failures.items()]


async def run_with_fallback(settings: Settings, primary, fallback_factory, run, availability=None):
    """One deadline and at most two attempts. Return the actual serving model with the result."""
    async def attempt(model, lm, timeout):
        if availability:
            availability.check(model)
        try:
            result = await asyncio.wait_for(asyncio.to_thread(run, lm), timeout)
            if availability:
                availability.succeeded(model)
            return result
        except Exception as error:
            if availability:
                availability.failed(model, error)
            raise

    started = time.monotonic()
    budget = settings.timeout_s
    first_budget = budget / 2 if settings.fallback_model else budget
    try:
        result = await attempt(settings.model, primary, first_budget)
        return result, settings.model or getattr(primary, "model", "unconfigured")
    except Exception as error:
        if not settings.fallback_model or not may_fallback(error):
            raise
    remaining = budget - (time.monotonic() - started)
    if remaining <= 0:
        raise TimeoutError()
    fallback = fallback_factory(replace(settings, model=settings.fallback_model, fallback_model=None,
                                       timeout_s=remaining))
    result = await attempt(settings.fallback_model, fallback, remaining)
    return result, settings.fallback_model
