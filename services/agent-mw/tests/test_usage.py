"""Token plan, phase 1 (27 Nov 2026): usage per model call, with the prompt-cache figures providers report."""
from __future__ import annotations

from agentmw.programs import usage_totals


def test_anthropic_cache_fields_are_summed_per_call():
    t = usage_totals([
        {"prompt_tokens": 12000, "completion_tokens": 300, "cache_read_input_tokens": 9000, "cache_creation_input_tokens": 0},
        {"prompt_tokens": 13000, "completion_tokens": 200, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 8000},
    ])
    assert t == {"tokensIn": 25000, "tokensOut": 500, "cacheRead": 9000, "cacheWrite": 8000, "lmCalls": 2}


def test_openai_style_cached_tokens_and_missing_fields():
    t = usage_totals([{"prompt_tokens": 5000, "completion_tokens": 100, "prompt_tokens_details": {"cached_tokens": 4096}},
                      {"input_tokens": 10, "output_tokens": 2, "prompt_tokens_details": None}, "not a dict"])
    assert t == {"tokensIn": 5010, "tokensOut": 102, "cacheRead": 4096, "cacheWrite": 0, "lmCalls": 2}
