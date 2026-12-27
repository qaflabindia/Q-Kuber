"""ACTG WP5: DSPy's JSON-adapter second call is skipped for a reply cut off at its output limit."""
from types import SimpleNamespace

import pytest

from agentmw.prompt_cache import CachingChatAdapter, ReplyTruncated, last_reply_truncated


def lm_with(finish_reason):
    return SimpleNamespace(history=[{"response": SimpleNamespace(choices=[SimpleNamespace(finish_reason=finish_reason)])}])


def test_reads_the_last_reply_only():
    assert last_reply_truncated(lm_with("length"))
    assert not last_reply_truncated(lm_with("stop"))
    assert not last_reply_truncated(SimpleNamespace(history=[]))
    assert not last_reply_truncated(SimpleNamespace())


def test_truncated_reply_gets_no_second_call(monkeypatch):
    calls = []
    monkeypatch.setattr("dspy.adapters.chat_adapter.ChatAdapter._make_json_adapter_fallback",
                        lambda self: (lambda *a: calls.append(a) or "json"))
    run = CachingChatAdapter(None, False)._make_json_adapter_fallback()
    with pytest.raises(ReplyTruncated):
        run(lm_with("length"), {}, None, [], {})
    assert calls == []
    assert run(lm_with("stop"), {}, None, [], {}) == "json"
    assert len(calls) == 1
