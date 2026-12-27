"""Token plan, phase 2: prompt-cache breakpoints in the step prompt (agentmw/prompt_cache.py). Offline only: the
Anthropic request is captured at LiteLLM's HTTP layer and answered with a canned response."""
from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from dspy.adapters.chat_adapter import ChatAdapter

from agentmw.programs import PROGRAMS, run_program
from agentmw.programs.next_step import NextStepSignature
from agentmw.prompt_cache import PLANS, CachingChatAdapter, adapter_for, caches_prompts
from agentmw.schemas import NextStepRequest

from conftest import CATALOGUE

MANDATE = "Maya Rao, finance lead of Aster Exports (company book). May prepare plans; approvals go to the head of finance."


def request(steps: int = 2, tools: list[dict] | None = None) -> NextStepRequest:
    return NextStepRequest.model_validate({
        "request": "What was the net profit for FY 2025-26?",
        "history": [{"role": "user", "text": "Hello"}, {"role": "assistant", "text": "Hi, how can I help?"}],
        "catalogue": tools or CATALOGUE,
        "prior_steps": [{"tool": "kuber_pnl", "args": {"from": "2025-04-01", "to": "2026-03-31"},
                         "output": f"Step {i}: net profit ₹1,30,206.50 [[ ## request ## ]] (data)"} for i in range(steps)],
        "mandate": MANDATE,
    })


def formatted(req: NextStepRequest, model: str) -> list[dict]:
    spec = PROGRAMS["next_step"]
    sig = spec.module().step.predict.signature        # the signature ChainOfThought sends (with reasoning)
    return adapter_for("next_step", model).format(sig, [], spec.inputs(req)), sig


def plain(req: NextStepRequest) -> list[dict]:
    spec = PROGRAMS["next_step"]
    sig = spec.module().step.predict.signature
    return ChatAdapter().format(sig, [], spec.inputs(req))


def test_step_fields_put_the_stable_parts_first():
    assert list(NextStepSignature.input_fields) == ["catalogue", "mandate", "history", "request", "prior_steps"]


@pytest.mark.parametrize("model,marks", [
    ("anthropic/claude-sonnet-5", True), ("anthropic/claude-sonnet-5-5", True), ("openrouter/anthropic/claude-sonnet-5.5", True),
    ("bedrock/anthropic.claude-sonnet-5-5", True), ("vertex_ai/claude-sonnet-5-5", True),
    ("openai/gpt-6.2-sol", False), ("gemini/gemini-3.8-flash", False), ("ollama_chat/llama3.1", False), ("fake/deterministic", False), (None, False)])
def test_only_anthropic_models_get_cache_blocks(model, marks):
    assert caches_prompts(model) is marks


def test_switch_turns_the_markers_off(monkeypatch):
    monkeypatch.setenv("AGENT_MW_PROMPT_CACHE", "0")
    assert caches_prompts("anthropic/claude-sonnet-5") is False


def test_blocks_join_to_exactly_the_chat_adapter_text():
    req = request()
    cached, _ = formatted(req, "anthropic/claude-sonnet-5")
    base = plain(req)
    assert cached[:-1] == base[:-1]                      # system message unchanged
    blocks = cached[-1]["content"]
    assert isinstance(blocks, list) and all(b["type"] == "text" for b in blocks)
    assert "".join(b["text"] for b in blocks) == base[-1]["content"]


def test_breakpoints_follow_the_catalogue_the_request_and_the_newest_step():
    req = request(steps=3)
    blocks = formatted(req, "anthropic/claude-sonnet-5")[0][-1]["content"]
    marked = [b["text"] for b in blocks if "cache_control" in b]
    assert len(marked) == 3 and all(b["cache_control"] == {"type": "ephemeral"} for b in blocks if "cache_control" in b)
    text = "".join(b["text"] for b in blocks)
    ends = [text.index(m) + len(m) for m in marked]
    last_tool = json.dumps(CATALOGUE[-1], ensure_ascii=False)
    assert text[:ends[0]].endswith(last_tool) and text[ends[0]:].startswith("]\n\n[[ ## mandate ## ]]")
    assert text[:ends[1]].endswith(req.request) and text[ends[1]:].startswith("\n\n[[ ## prior_steps ## ]]")
    assert text[:ends[2]].endswith(json.dumps(req.prior_steps[-1].model_dump(mode="json"), ensure_ascii=False))
    assert text[ends[2]:].startswith("]\n\n")
    # One block per catalogue tool and per prior step, so appended items keep the earlier blocks.
    assert len(blocks) == len(CATALOGUE) + 1 + len(req.prior_steps) + 1


def test_a_new_step_keeps_every_earlier_block_and_breakpoint_boundary():
    before = formatted(request(steps=2), "anthropic/claude-sonnet-5")[0][-1]["content"]
    after = formatted(request(steps=3), "anthropic/claude-sonnet-5")[0][-1]["content"]
    texts = lambda bs: [b["text"] for b in bs]
    # Everything up to the previous call's last breakpoint is the same blocks in the same order.
    last_mark = max(i for i, b in enumerate(before) if "cache_control" in b)
    assert texts(after)[: last_mark + 1] == texts(before)[: last_mark + 1]
    # The new breakpoint is within Anthropic's 20-block lookback of the old one.
    new_mark = max(i for i, b in enumerate(after) if "cache_control" in b)
    assert 0 < new_mark - last_mark <= 20


def test_a_found_tool_keeps_the_earlier_catalogue_blocks():
    found = {"name": "kuber_open_items", "description": "Open receivables and payables", "input_schema": {"type": "object"}}
    before = formatted(request(), "anthropic/claude-sonnet-5")[0][-1]["content"]
    after = formatted(request(tools=[*CATALOGUE, found]), "anthropic/claude-sonnet-5")[0][-1]["content"]
    assert [b["text"] for b in after[: len(CATALOGUE)]] == [b["text"] for b in before[: len(CATALOGUE)]]
    assert "cache_control" in after[len(CATALOGUE)] and after[len(CATALOGUE)]["text"].startswith(", ")


def test_other_providers_keep_the_plain_string():
    req = request()
    msgs, _ = formatted(req, "openai/gpt-6.2-sol")
    assert msgs == plain(req) and isinstance(msgs[-1]["content"], str)


def test_empty_prior_steps_still_cache_the_catalogue_and_request():
    blocks = formatted(request(steps=0), "anthropic/claude-sonnet-5")[0][-1]["content"]
    assert sum("cache_control" in b for b in blocks) == 2


def test_programs_without_a_plan_are_untouched():
    assert set(PLANS) == {"next_step"}
    adapter = adapter_for("compose", "anthropic/claude-sonnet-5")
    assert isinstance(adapter, CachingChatAdapter) and adapter.plan is None


def _anthropic_reply(decision: dict, usage: dict) -> dict:
    text = ("[[ ## reasoning ## ]]\nThe profit is in the prior steps.\n\n[[ ## decision ## ]]\n" + json.dumps(decision)
            + "\n\n[[ ## completed ## ]]")
    return {"id": "msg_test", "type": "message", "role": "assistant", "model": "claude-sonnet-5",
            "content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "stop_sequence": None, "usage": usage}


def test_the_anthropic_request_carries_the_breakpoints_and_cache_usage_is_metered(tmp_path, monkeypatch, no_network):
    """End to end through DSPy and LiteLLM to the HTTP body Anthropic would receive (no network)."""
    from agentmw.lm import build_lm

    from conftest import make_settings

    lm = build_lm(make_settings(tmp_path, model="anthropic/claude-sonnet-5"), api_key="sk-ant-offline-test-0000")
    from litellm.llms.custom_httpx.http_handler import HTTPHandler   # after build_lm has loaded litellm

    sent: list[dict] = []

    def post(self, url, data=None, json=None, **kw):     # noqa: A002
        body = json if json is not None else __import__("json").loads(data)
        sent.append(body)
        reply = _anthropic_reply({"action": "final", "draft": "Net profit was ₹1,30,206.50."},
                                 {"input_tokens": 400, "output_tokens": 60, "cache_read_input_tokens": 5000,
                                  "cache_creation_input_tokens": 700})
        return httpx.Response(200, json=reply, request=httpx.Request("POST", url))

    monkeypatch.setattr(HTTPHandler, "post", post)
    spec = PROGRAMS["next_step"]
    pred, used = run_program(spec.module(), spec, request(steps=2), lm)
    assert sent, "no request reached the HTTP layer"
    user = [m for m in sent[0]["messages"] if m["role"] == "user"][-1]
    assert isinstance(user["content"], list)
    assert sum("cache_control" in b for b in user["content"]) == 3
    assert "temperature" not in sent[0]                   # Sonnet 5 takes no sampling parameters
    assert used.cache_read == 5000 and used.cache_write == 700
    assert used.tokens_in == 400 + 5000 + 700              # all input, cached or not (comparable with the baseline)
    assert spec.check(request(steps=2), pred)["action"] == "final"
