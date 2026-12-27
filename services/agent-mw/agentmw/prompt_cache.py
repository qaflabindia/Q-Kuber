"""Token plan, phase 2: prompt caching for the step program (27 Nov 2026).

The baseline benchmark showed every step resending its whole prompt at full price: on average 18.8K input tokens per
step call, most of it the same tool catalogue, mandate and request on every step, check and revision of a round. This
module puts Anthropic prompt-cache breakpoints into the user message so those parts are billed once per five minutes
and read back at a tenth of the price.

How it stays safe:
- The text the model sees is exactly what DSPy's ChatAdapter writes. The user message is only cut into consecutive
  text blocks at exact character offsets; joined, the blocks equal the ChatAdapter's content character for character.
  When a field cannot be located exactly, it is left uncut.
- Breakpoints sit where the prompt stops being shared: after the last catalogue tool (shared by every step, check and
  revision that offers the same tools), after the request (shared by the steps of one turn) and after the newest prior
  step. List fields are cut one item per block, so when the core appends a found tool or a new step, the earlier
  blocks still match and Anthropic's lookback finds the previous breakpoint (it checks up to 20 blocks back).
- Only Anthropic models get blocks and markers. Other providers keep the plain string; the stable-first field order
  still helps their automatic prefix caching.
- AGENT_MW_PROMPT_CACHE=0 turns the markers off (for an A/B comparison); the field order stays.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any

from dspy.adapters.chat_adapter import ChatAdapter
from dspy.adapters.utils import format_field_value, serialize_for_json
from dspy.utils.exceptions import AdapterParseError

EPHEMERAL = {"type": "ephemeral"}
MAX_BREAKPOINTS = 4     # Anthropic's limit per request


@dataclass(frozen=True)
class CachePlan:
    """Which input fields are cut one item per block, and after which fields a breakpoint goes. For a cut list field
    the breakpoint follows its last item, before the closing bracket, so the next call's appended item still matches."""
    itemized: tuple[str, ...] = ()
    breakpoints: tuple[str, ...] = ()


PLANS: dict[str, CachePlan] = {
    "next_step": CachePlan(itemized=("catalogue", "prior_steps"), breakpoints=("catalogue", "request", "prior_steps")),
}


def caches_prompts(model: str | None) -> bool:
    """Models that take Anthropic cache_control blocks: Anthropic itself and Claude through OpenRouter, Bedrock or Vertex."""
    if os.environ.get("AGENT_MW_PROMPT_CACHE", "1").strip().lower() in ("0", "false", "off", "no"):
        return False
    m = (model or "").lower()
    return (m.startswith("anthropic/") or m.startswith("openrouter/anthropic/")
            or (m.startswith("bedrock/") and "anthropic." in m) or (m.startswith("vertex_ai/") and "claude" in m))


def _items(field_info: Any, value: Any, rendered: str) -> list[str] | None:
    """The rendered JSON of each list item, when the field renders exactly as "[" + ", ".join(items) + "]"."""
    if not isinstance(value, list) or not value or not rendered.startswith("["):
        return None
    jsonable = serialize_for_json(value)
    if not isinstance(jsonable, list) or len(jsonable) != len(value):
        return None
    items = [json.dumps(x, ensure_ascii=False) for x in jsonable]
    return items if "[" + ", ".join(items) + "]" == rendered else None


def cut_points(signature: Any, inputs: dict[str, Any], content: str, plan: CachePlan) -> tuple[list[int], set[int]]:
    """Offsets where the content is cut into blocks, and which of those offsets end a block that carries a breakpoint."""
    cuts: set[int] = set()
    marks: set[int] = set()
    cursor = 0
    for name, info in signature.input_fields.items():
        if name not in inputs:
            continue
        rendered = format_field_value(field_info=info, value=inputs[name])
        head = f"[[ ## {name} ## ]]\n"
        at = content.find(head + rendered, cursor)
        if at < 0:
            continue                      # not located exactly: leave it whole
        start = at + len(head)
        end = start + len(rendered)
        cursor = end
        items = _items(info, inputs[name], rendered) if name in plan.itemized else None
        if items:
            o = start + 1
            for i, item in enumerate(items):
                o += len(item) + (2 if i else 0)
                cuts.add(o)
            if name in plan.breakpoints:
                marks.add(o)              # after the last item, before "]"
        elif name in plan.breakpoints and name not in plan.itemized:   # an empty list ("[]") never matches the next call
            cuts.add(end)
            marks.add(end)
    cuts = {c for c in cuts if 0 < c < len(content)}
    marks &= cuts
    if len(marks) > MAX_BREAKPOINTS:      # keep the last ones: they cover the longest prefixes
        marks = set(sorted(marks)[-MAX_BREAKPOINTS:])
    return sorted(cuts), marks


def blocks(content: str, cuts: list[int], marks: set[int]) -> list[dict[str, Any]]:
    out, prev = [], 0
    for c in [*cuts, len(content)]:
        if c <= prev:
            continue
        block: dict[str, Any] = {"type": "text", "text": content[prev:c]}
        if c in marks:
            block["cache_control"] = dict(EPHEMERAL)
        out.append(block)
        prev = c
    return out


class CachingChatAdapter(ChatAdapter):
    """DSPy's ChatAdapter with the last user message cut into cache blocks (see the module docstring).

    With `read` (the next-step program's decision_reader.read_decision) the reply is read exactly instead of repaired,
    and a reply that cannot be read gets one correction: the same prompt, the model's reply, and what was wrong with it.
    DSPy's own second try uses a strict output schema, in which LiteLLM turns `args: dict[str, Any]` into an object that
    allows no keys, so the model could only send empty arguments (task 50e1b4db, 12 Dec 2026). The correction has no
    schema, and its prompt starts like the first one, so the provider's cache serves most of it.
    `problems` holds why each reply was unreadable (safe to log)."""

    def __init__(self, plan: CachePlan | None, mark: bool, read: Any = None, **kwargs: Any):
        super().__init__(**kwargs)
        self.plan, self.mark, self.read = plan, mark, read
        self.problems: list[Any] = []
        self._raw = ""                          # the unreadable reply, for the correction only
        self._correct: tuple[str, str] | None = None

    def parse(self, signature: Any, completion: str) -> dict[str, Any]:
        if self.read is None:
            return super().parse(signature, completion)
        try:
            reasoning, decision = self.read(completion)
        except ValueError as e:
            self.problems.append(e)
            self._raw = completion
            # Without the reply's text: DSPy puts lm_response in the message, and messages reach logs.
            raise AdapterParseError(adapter_name="DecisionReader", signature=signature, lm_response="(not shown)", message=str(e)) from None
        return {k: v for k, v in {"reasoning": reasoning, "decision": decision}.items() if k in signature.output_fields}

    def _correction(self) -> "CachingChatAdapter":
        again = CachingChatAdapter(self.plan, self.mark, self.read, use_json_adapter_fallback=False,
                                   use_native_function_calling=self.use_native_function_calling, parallel_tool_calls=self.parallel_tool_calls)
        again.problems = self.problems
        again._correct = (self._raw, getattr(self.problems[-1], "detail", "it could not be read"))
        return again

    def format(self, signature: Any, demos: list[dict[str, Any]], inputs: dict[str, Any]) -> list[dict[str, Any]]:
        messages = self._marked(signature, demos, inputs)
        if self._correct is None:
            return messages
        raw, why = self._correct
        return [*messages, *([{"role": "assistant", "content": raw.strip()}] if raw.strip() else []),
                {"role": "user", "content": f"Nothing ran: {why}. Send the whole decision again in the format asked for, with complete arguments."}]

    def _marked(self, signature: Any, demos: list[dict[str, Any]], inputs: dict[str, Any]) -> list[dict[str, Any]]:
        messages = super().format(signature, demos, inputs)
        if not (self.mark and self.plan and messages) or messages[-1].get("role") != "user":
            return messages
        content = messages[-1].get("content")
        if not isinstance(content, str):
            return messages
        cuts, marks = cut_points(signature, inputs, content, self.plan)
        if not marks:
            return messages
        return [*messages[:-1], {**messages[-1], "content": blocks(content, cuts, marks)}]

    def _make_json_adapter_fallback(self) -> Any:
        """ACTG WP5: DSPy asks again through its JSON adapter when a reply cannot be parsed. A reply cut off at its output
        limit is cut off again under the same limit, so that second call is not made (run_program reports it as
        output_truncated). Any other unreadable reply keeps its one repair."""
        fallback = super()._make_json_adapter_fallback() if self.read is None else self._correction()

        def run(lm: Any, lm_kwargs: dict[str, Any], signature: Any, demos: list[dict[str, Any]], inputs: dict[str, Any]) -> Any:
            if last_reply_truncated(lm):
                raise ReplyTruncated("the reply reached its output limit")
            return fallback(lm, lm_kwargs, signature, demos, inputs)
        return run


class ReplyTruncated(Exception):
    """The last reply stopped at its output limit (finish_reason "length")."""


def last_reply_truncated(lm: Any) -> bool:
    history = getattr(lm, "history", None) or []
    if not history:
        return False
    try:
        choices = history[-1]["response"].choices
    except (KeyError, TypeError, AttributeError):
        return False
    return any(getattr(c, "finish_reason", None) == "length" for c in choices or [])


def adapter_for(program: str, model: str | None) -> ChatAdapter:
    read = None
    if program == "next_step":
        from .decision_reader import read_decision as read      # imported late: it needs the programs package
    return CachingChatAdapter(PLANS.get(program), caches_prompts(model), read)
