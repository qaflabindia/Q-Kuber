"""The governed checker prompt for check calls (ACTG follow-up, laksh approved 28 Nov 2026).

Before this, a check call ran under the next-step program's own instructions plus a checker brief: the core rendered
`copilot.checker` but the bridge never sent it, so the check was less independent than AGT-18 designed. Now the core
names the prompt (id, version, sha256) and the values of its placeholders; this service loads its own copy of
`agent/prompts/<file>` and uses it only when the file is exactly what `agent/prompts.lock.json` locks and what the core
named. The prompt text never travels in a request, so nothing a caller sends can become the checker's instructions.

The hash is the core's: sha256 of the file body after its `---` front matter (apps/core/src/copilot/governance/prompts.ts).
Placeholders are filled the core's way: {{today}}, {{tenant}}, {{book}} and {{mandate}}; the tenant is the signed one.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

_FRONT = re.compile(r"^---\n([\s\S]*?)\n---\n")
_PLACEHOLDER = re.compile(r"\{\{(today|tenant|book|mandate)\}\}")
_PENDING = re.compile(r"^(pending|tbd|none|null)", re.I)

# How a verdict travels back through the next-step program's output field. The prompt says what to check and how to word
# the verdict; this says only which field carries it.
MECHANICS = (
    "\n\n## How to reply here\n\n"
    "Reply through `decision`. To read the books, use action 'tool' with one tool from `catalogue`, or action 'tools' with "
    "two to four reads that do not depend on each other. To finish, use action 'final' and put your verdict (PASS or FAIL: "
    "as above) in `draft`. `request` is the brief about the finished task; `prior_steps` are the reads you made so far."
)


class CheckerPromptRefused(Exception):
    """The named checker prompt cannot be used: not locked, a different version or hash, or the file changed."""


@dataclass(frozen=True)
class CheckerPrompt:
    id: str
    version: str
    sha256: str
    text: str           # the template body, placeholders unfilled
    approved: bool

    def render(self, tenant: str, book: str, today: str, mandate: str) -> str:
        values = {"tenant": tenant, "book": book, "today": today, "mandate": mandate}
        return _PLACEHOLDER.sub(lambda m: values[m.group(1)], self.text)


def load(agent_dir: Path, lock_path: Path, prompt_id: str, version: str, sha256: str) -> CheckerPrompt:
    """The locked prompt, when the lock, the file and the core's reference all agree; otherwise CheckerPromptRefused."""
    try:
        lock = json.loads(lock_path.read_text("utf-8"))
    except (OSError, ValueError) as e:
        raise CheckerPromptRefused(f"the prompts lock is unreadable ({type(e).__name__})") from None
    entries = lock.get("entries") if isinstance(lock, dict) else None
    entry = next((e for e in entries or [] if isinstance(e, dict) and e.get("kind") == "prompt" and e.get("id") == prompt_id), None)
    if entry is None:
        raise CheckerPromptRefused(f"{prompt_id} is not in the prompts lock")
    if entry.get("version") != version or str(entry.get("sha256", "")).lower() != sha256:
        raise CheckerPromptRefused(f"the core named {prompt_id} {version}, but this service locks {entry.get('version')}: "
                                   "the core and the middleware are on different prompt versions")
    rel = entry.get("file")
    path = (agent_dir / rel).resolve() if isinstance(rel, str) else None
    if path is None or not path.is_relative_to(agent_dir.resolve()) or not path.is_file():
        raise CheckerPromptRefused(f"the file of {prompt_id} is missing")
    src = path.read_text("utf-8")
    m = _FRONT.match(src)
    body = src[m.end():] if m else src
    if hashlib.sha256(body.encode("utf-8")).hexdigest() != sha256:
        raise CheckerPromptRefused(f"the file of {prompt_id} changed since it was locked")
    approver, at = str(entry.get("approver", "")), str(entry.get("approvedAt", ""))
    approved = bool(approver) and not _PENDING.match(approver) and not _PENDING.match(at) and bool(re.match(r"^\d{4}-\d{2}-\d{2}", at))
    return CheckerPrompt(prompt_id, version, sha256, body, approved)


def checker_module(module: Any, instructions: str) -> Any:
    """A copy of the next-step program that runs under the checker's instructions, without the step program's compiled
    examples (they show how to do a task, not how to check one). The output fields stay the same."""
    out = module.deepcopy() if hasattr(module, "deepcopy") else copy.deepcopy(module)
    for _, predictor in out.named_predictors():
        predictor.signature = predictor.signature.with_instructions(instructions + MECHANICS)
        predictor.demos = []
    return out
