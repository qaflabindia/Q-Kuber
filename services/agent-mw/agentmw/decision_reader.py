"""Reads the model's next-step decision exactly as written, or says why it cannot (12 Dec 2026).

DSPy reads fields with json_repair, which never fails on damaged JSON: it guesses. A shell script with unescaped quotes
came back as a command cut at the first quote, a command holding a "[[ ## x ## ]]" line was cut there, and arguments
written beside `args` vanished. Each was then run or refused as if the model had asked for it. A tool call must be what
the model wrote or nothing, so this reader accepts only complete JSON and never fills in, drops or shortens anything.

A `DecisionUnreadable` reason holds positions, field names and shapes only, never the reply's text, so it may be logged.
"""
from __future__ import annotations

import json
import re
from typing import Any

from pydantic import ValidationError

from .programs.next_step import Decision, ToolCall

_MARKER = re.compile(r"^[ \t]*\[\[ ## (\w+) ## \]\]", re.M)
_FENCE = re.compile(r"\A\s*```(?:json)?\s*")
_NATIVE = re.compile(r"<(?:\w+:)?(?:invoke|function_calls|tool_use|tool_call)\b")
_NAME = re.compile(r"\A[A-Za-z_][A-Za-z0-9_]{0,39}\Z")
SHAPE = "{action:'tool', tool, args} or {action:'tools', calls:[{tool, args}, ...]} or {action:'final', draft}"


class DecisionUnreadable(ValueError):
    def __init__(self, code: str, detail: str):
        super().__init__(f"{code}: {detail}")
        self.code, self.detail = code, detail


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out = dict(pairs)
    if len(out) != len(pairs):
        raise DecisionUnreadable("repeated_key", "a JSON object names the same key twice")
    return out


# strict=False: a raw line break inside a string is unambiguous, so it is kept as written.
_JSON = json.JSONDecoder(strict=False, object_pairs_hook=_unique)


def _names(keys: Any) -> str:
    """Field names that look like names; anything else could be the reply's content."""
    keys = [str(k) for k in keys]
    good = [k for k in keys if _NAME.match(k)][:5]
    return ", ".join(good) + (f" and {len(keys) - len(good)} more" if len(good) < len(keys) else "")


def _args(v: Any, where: str) -> Any:
    if not isinstance(v, str):
        return v
    try:                                            # the same object, written as a JSON string
        inner = _JSON.decode(v)
    except json.JSONDecodeError:
        inner = None
    if not isinstance(inner, dict):
        raise DecisionUnreadable("wrong_shape", f"{where} must be a JSON object, not a string")
    return inner


def _known(obj: dict[str, Any], model: Any, where: str) -> None:
    extra = [k for k in obj if k not in model.model_fields]
    if extra:
        raise DecisionUnreadable("unknown_fields", f"{where} has fields it does not know ({_names(extra)}); a tool's arguments go inside args")


def read_decision(text: str) -> tuple[str, Decision]:
    """(reasoning, decision), or DecisionUnreadable."""
    if not text.strip():
        raise DecisionUnreadable("empty", "the reply was empty")
    mark = next((m for m in _MARKER.finditer(text) if m[1] == "decision"), None)
    before = text[:mark.start()] if mark else ""
    reasoning = _MARKER.sub("", before).strip()
    body = text[mark.end():] if mark else text
    body = body[m.end():] if (m := _FENCE.match(body)) else body
    at = body.find("{")
    native = _NATIVE.search(body)
    if native and (at < 0 or native.start() < at):
        raise DecisionUnreadable("native_tool_call", "the reply used tool-call markup instead of the decision JSON")
    if at < 0:
        raise DecisionUnreadable("no_decision", "the reply has no decision JSON")
    lead = body[:at].strip()
    if lead.endswith("["):
        raise DecisionUnreadable("wrong_shape", "the decision is a list; give one decision, with several reads under calls")
    if not mark and lead:
        raise DecisionUnreadable("no_decision", "the reply has text but no [[ ## decision ## ]] section")
    try:
        obj, end = _JSON.raw_decode(body, at)
    except json.JSONDecodeError as e:
        raise DecisionUnreadable("not_json", f"the decision is not valid JSON at character {e.pos - at} of {len(body) - at} "
                                 f"({e.msg}); escape quotes and backslashes inside strings") from None
    if not mark and body[end:].strip().strip("`").strip():
        raise DecisionUnreadable("no_decision", "the reply has JSON and other text but no [[ ## decision ## ]] section")
    if isinstance(obj.get("decision"), dict) and set(obj) <= {"reasoning", "decision"}:
        reasoning, obj = reasoning or str(obj.get("reasoning") or ""), obj["decision"]
    obj.pop("reasoning", None)
    _known(obj, Decision, "the decision")
    if "args" in obj:
        obj["args"] = _args(obj["args"], "args")
    for n, call in enumerate(obj["calls"] if isinstance(obj.get("calls"), list) else []):
        if isinstance(call, dict):
            _known(call, ToolCall, f"calls/{n}")
            if "args" in call:
                call["args"] = _args(call["args"], f"calls/{n}/args")
    try:
        return reasoning, Decision.model_validate(obj)
    except ValidationError as e:
        where = ", ".join(sorted({"/".join(str(p) for p in x["loc"][:2]) for x in e.errors(include_input=False, include_url=False)
                                  if not x["loc"] or _NAME.match(str(x["loc"][0]))})[:4])
        raise DecisionUnreadable("wrong_shape", f"the decision has a missing or wrong {where or 'field'}; it must be {SHAPE}") from None
