"""The three reasoning programs, each a DSPy Signature + Module with typed Pydantic I/O, and the checks
the middleware applies to their outputs before anything is returned to the core."""
from __future__ import annotations

import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import dspy
import jsonschema
from pydantic import BaseModel

from ..grounding import check_grounding
from dspy.utils.exceptions import AdapterParseError

from ..prompt_cache import adapter_for
from ..schemas import (FORBIDDEN_TOOLS, ClassifyRequest, ComposeRequest, NextStepRequest)
from .classify import ClassifyFallback, ClassifySignature
from .compose import ComposeAnswer, ComposeSignature
from .next_step import Decision, NextStep, NextStepSignature


class ProgramRejected(Exception):
    """The model's output failed a check; nothing it proposed is returned (422)."""

    def __init__(self, code: str, detail: str, extra: dict[str, Any] | None = None):
        super().__init__(detail)
        self.code, self.detail, self.extra = code, detail, extra or {}


def _field(pred: Any, name: str, default: Any = None) -> Any:
    return getattr(pred, name, default) if not isinstance(pred, dict) else pred.get(name, default)


# ------------------------------------------------------------------------------------ next_step
def next_step_inputs(req: NextStepRequest) -> dict[str, Any]:
    return {"catalogue": req.catalogue, "mandate": req.mandate, "history": req.history, "request": req.request,
            "prior_steps": req.prior_steps}


def next_step_check(req: NextStepRequest, pred: Any) -> dict[str, Any]:
    d = _field(pred, "decision")
    if isinstance(d, dict):
        d = Decision.model_validate(d)
    if not isinstance(d, Decision):
        raise ProgramRejected("malformed_output", "the model did not return a decision")
    if d.action == "final":
        draft = (d.draft or "").strip()
        if not draft:
            raise ProgramRejected("malformed_output", "final decision without a draft")
        return {"action": "final", "draft": draft[:8000]}
    if d.action == "tools":
        calls = d.calls or []
        if not 2 <= len(calls) <= 4:
            raise ProgramRejected("malformed_output", "a parallel decision names 2 to 4 tool calls")
        return {"action": "tools", "calls": [_checked_call(req, c.tool, c.args) for c in calls]}
    return {"action": "tool", **_checked_call(req, d.tool, d.args)}


def _checked_call(req: NextStepRequest, tool_name: str | None, raw_args: dict[str, Any] | None) -> dict[str, Any]:
    tool = (tool_name or "").strip()
    if tool in FORBIDDEN_TOOLS:
        raise ProgramRejected("forbidden_tool", f"the model proposed {tool}, which the agent may never call", {"tool": tool})
    spec = next((t for t in req.catalogue if t.name == tool), None)
    if spec is None:
        raise ProgramRejected("tool_not_in_catalogue", "the model named a tool outside the catalogue it was given",
                              {"tool": tool[:64]})
    args = raw_args or {}
    try:
        jsonschema.Draft202012Validator.check_schema(spec.input_schema)
        schema_ok = True
    except jsonschema.SchemaError:
        schema_ok = False              # the core validates by its own schema before executing (TOL-02)
    if schema_ok:
        errors = sorted(jsonschema.Draft202012Validator(spec.input_schema).iter_errors(args), key=str)
        if errors:
            raise ProgramRejected("args_invalid", f"arguments do not match {tool}'s input schema: " +
                                  "; ".join(schema_problem(e) for e in errors[:3]) + f". You sent: {sent_names(args)}", {"tool": tool})
    return {"tool": tool, "args": args}


def sent_names(args: dict[str, Any]) -> str:
    """The argument names the model sent (never a value), so a wrong name can be told from a missing one."""
    names = [k for k in args if k.isidentifier() and len(k) <= 40][:8]
    return ", ".join(names) if names else "no arguments" if not args else "unnamed arguments"


def schema_problem(e: "jsonschema.ValidationError") -> str:
    """Where and why, never the offending value: a long value used to fill the message and hide the reason, so the
    model could not repair its call (supervised run DG2, 19 Nov 2026: a plan objective over 500 characters)."""
    where = "/".join(str(p) for p in e.absolute_path) or "(top level)"
    limit = e.validator_value if isinstance(e.validator_value, (int, float, str, bool)) else None
    hints = {"maxLength": f"is longer than {limit} characters; shorten it", "minLength": f"is shorter than {limit} characters",
             "maxItems": f"has more than {limit} items", "minItems": f"has fewer than {limit} items",
             "enum": "is not one of the allowed values: " + ", ".join(map(str, e.validator_value))[:150] if isinstance(e.validator_value, list) else "is not an allowed value",
             "required": e.message[:150], "additionalProperties": e.message[:150], "type": f"must be of type {limit}"}
    return f"{where} {hints.get(str(e.validator), f'fails {e.validator}' + (f' {limit}' if limit is not None else ''))}"


# ------------------------------------------------------------------------------------ compose
def compose_inputs(req: ComposeRequest) -> dict[str, Any]:
    return {"request": req.request, "tool_outputs": req.tool_outputs, "draft": req.draft or ""}


def _strs(v: Any, n: int = 12, width: int = 1000) -> list[str]:
    return [str(x)[:width] for x in (v or [])][:n] if isinstance(v, list) else []


def compose_check(req: ComposeRequest, pred: Any) -> dict[str, Any]:
    answer = str(_field(pred, "answer", "") or "").strip()
    if not answer:
        raise ProgramRejected("malformed_output", "the model returned no answer")
    facts, inferences, opinions = (_strs(_field(pred, k)) for k in ("facts", "inferences", "opinions"))
    outputs = [t.output for t in req.tool_outputs]
    g = check_grounding("\n".join([answer, *facts, *inferences, *opinions]), outputs)
    if not g.ok:
        raise ProgramRejected("ungrounded_figures", "the answer contains figures absent from the tool outputs",
                              {"ungrounded": g.ungrounded[:20]})
    return {"answer": answer[:8000], "facts": facts, "inferences": inferences, "opinions": opinions,
            "grounding": {"ok": True, "ungrounded": []}}


# ------------------------------------------------------------------------------------ classify
def classify_inputs(req: ClassifyRequest) -> dict[str, Any]:
    return {"line": req.line, "chart": req.chart}


def classify_check(req: ClassifyRequest, pred: Any) -> dict[str, Any]:
    acc = str(_field(pred, "account_id", "") or "").strip()
    if acc not in {a.id for a in req.chart}:
        raise ProgramRejected("account_not_in_chart", "the proposed account is not in the chart passed",
                              {"accountId": acc[:64]})
    try:
        conf = float(_field(pred, "confidence", 0.0))
    except (TypeError, ValueError):
        conf = 0.0
    conf = 0.0 if conf != conf else max(0.0, min(1.0, conf))
    return {"accountId": acc, "confidence": round(conf, 4), "reasons": _strs(_field(pred, "reasons"), 3, 200)}


@dataclass(frozen=True)
class ProgramSpec:
    name: str
    module: type[dspy.Module]
    signature: type[dspy.Signature]
    inputs: Callable[[Any], dict[str, Any]]
    check: Callable[[Any, Any], dict[str, Any]]


PROGRAMS: dict[str, ProgramSpec] = {
    "next_step": ProgramSpec("next_step", NextStep, NextStepSignature, next_step_inputs, next_step_check),
    "compose": ProgramSpec("compose", ComposeAnswer, ComposeSignature, compose_inputs, compose_check),
    "classify": ProgramSpec("classify", ClassifyFallback, ClassifySignature, classify_inputs, classify_check),
}


def _num(v: Any) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def usage_totals(entries: list[dict[str, Any]]) -> dict[str, int]:
    """Sum provider usage entries (one per model call), including the prompt-cache figures each provider reports.

    Anthropic (through LiteLLM) reports cache_read_input_tokens / cache_creation_input_tokens; OpenAI-style providers
    report prompt_tokens_details.cached_tokens. prompt_tokens stays the provider's own input count."""
    t = {"tokensIn": 0, "tokensOut": 0, "cacheRead": 0, "cacheWrite": 0, "lmCalls": 0}
    for e in entries:
        if not isinstance(e, dict):
            continue
        t["lmCalls"] += 1
        t["tokensIn"] += _num(e.get("prompt_tokens") or e.get("input_tokens"))
        t["tokensOut"] += _num(e.get("completion_tokens") or e.get("output_tokens"))
        details = e.get("prompt_tokens_details") if isinstance(e.get("prompt_tokens_details"), dict) else {}
        t["cacheRead"] += _num(e.get("cache_read_input_tokens") or details.get("cached_tokens"))
        t["cacheWrite"] += _num(e.get("cache_creation_input_tokens") or details.get("cache_creation_tokens"))
    return t


def usage_of(pred: Any) -> tuple[int, int]:
    try:
        u = pred.get_lm_usage() or {}
    except Exception:
        return 0, 0
    t = usage_totals([v for v in u.values() if isinstance(v, dict)])
    return t["tokensIn"], t["tokensOut"]


def _chars(v: Any) -> int:
    """Characters a value takes in the prompt, as near as its JSON form (prompts are not stored, only these sizes)."""
    if v is None:
        return 0
    if isinstance(v, str):
        return len(v)
    if isinstance(v, BaseModel):
        return len(v.model_dump_json())
    if isinstance(v, (list, tuple)):
        return sum(_chars(x) for x in v) + max(0, len(v) - 1) + 2
    try:
        return len(json.dumps(v, default=str))
    except (TypeError, ValueError):
        return len(str(v))


def prompt_sections(module: dspy.Module, spec: ProgramSpec, inputs: dict[str, Any]) -> dict[str, int]:
    """Size in characters of each part of the prompt: the program's instructions, its compiled examples and each input
    field, so a model call's cost can be traced to the part of the prompt that carries it (token plan, phase 1)."""
    sections = {"instructions": len(getattr(spec.signature, "instructions", "") or "")}
    try:
        sections["demos"] = sum(_chars([d.toDict() if hasattr(d, "toDict") else d for d in getattr(p, "demos", [])])
                                for p in module.predictors())
    except Exception:
        sections["demos"] = 0
    for k, v in inputs.items():
        sections[k] = _chars(v)
    return sections


@dataclass(frozen=True)
class CallUsage:
    tokens_in: int
    tokens_out: int
    ms: int
    cache_read: int = 0
    cache_write: int = 0
    lm_calls: int = 0
    sections: dict[str, int] | None = None
    unreadable: tuple[str, ...] = ()        # why each unreadable reply was unreadable (decision_reader; holds no reply text)


class UnreadableReply(Exception):
    """The model's decision could not be read, and neither could its correction. Nothing ran. Carries what was spent."""

    def __init__(self, reason: str, used: CallUsage):
        super().__init__(reason)
        self.used = used


class OutputTruncated(Exception):
    """ACTG WP4: the model's reply reached the call's output limit and could not be read. Nothing from it is used (a cut-off
    tool call is never dispatched), and the core does not retry it unchanged."""


def _truncated(lm: Any, since: int) -> bool:
    for entry in (getattr(lm, "history", None) or [])[since:]:
        try:
            choices = entry["response"].choices
        except (KeyError, TypeError, AttributeError):
            continue
        if any(getattr(c, "finish_reason", None) == "length" for c in choices or []):
            return True
    return False


def run_program(module: dspy.Module, spec: ProgramSpec, req: Any, lm: Any) -> tuple[Any, CallUsage]:
    """Run one program with usage tracking. Returns the prediction and what it used: tokens in (all input, cached or
    not), tokens out, prompt-cache reads and writes, how many model calls the program made (an adapter retry is a
    second call) and the prompt's section sizes."""
    t0 = time.monotonic()
    inputs = spec.inputs(req)
    sections = prompt_sections(module, spec, inputs)
    # Token plan, phase 2: on Anthropic models the step prompt carries cache breakpoints (agentmw/prompt_cache.py).
    adapter = adapter_for(spec.name, getattr(lm, "model", None))
    since = len(getattr(lm, "history", None) or [])
    try:
        with dspy.context(lm=lm, adapter=adapter, track_usage=True), dspy.track_usage() as tracker:
            pred = module(**inputs)
    except ProgramRejected:
        raise
    except Exception as e:
        if _truncated(lm, since):
            raise OutputTruncated(f"the reply passed the {getattr(lm, 'kwargs', {}).get('max_tokens', '?')}-token output limit") from e
        if isinstance(e, AdapterParseError) and adapter.problems:
            raise UnreadableReply(str(adapter.problems[-1]), _used(tracker, None, t0, sections, adapter)) from None
        raise
    return pred, _used(tracker, pred, t0, sections, adapter)


def _used(tracker: Any, pred: Any, t0: float, sections: dict[str, int] | None, adapter: Any) -> CallUsage:
    entries = [e for es in tracker.usage_data.values() for e in es]
    if entries:
        t = usage_totals(entries)
    else:
        tin, tout = usage_of(pred) if pred is not None else (0, 0)
        t = {"tokensIn": tin, "tokensOut": tout, "cacheRead": 0, "cacheWrite": 0, "lmCalls": 1 if tin or tout else 0}
    return CallUsage(t["tokensIn"], t["tokensOut"], int((time.monotonic() - t0) * 1000), t["cacheRead"], t["cacheWrite"],
                     t["lmCalls"], sections, tuple(str(p) for p in adapter.problems))
