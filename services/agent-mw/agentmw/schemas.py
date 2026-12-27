"""Typed request and response bodies. Every list and string is bounded, so no request can make the
middleware build an unbounded prompt; the core already truncates, and these are the backstop."""
from __future__ import annotations

import re
from urllib.parse import urlsplit
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

FORBIDDEN_TOOLS = frozenset({"kuber_commit"})   # AAWDS L1: commits are by persons only
MAX_HISTORY = 8
MAX_STEPS = 48      # a task segment's prior steps (the core's budget is at most 40 steps plus a resumed checkpoint)
MAX_MANDATE = 6000
TOOL_NAME = r"^[a-z][a-z0-9_]{0,63}$"


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


ModelTier = Literal["small", "standard", "large"]
LITELLM_MODEL = r"^[a-z_]{2,32}/[A-Za-z0-9][A-Za-z0-9._:/@-]{0,160}$"


class TenantProvider(Strict):
    """ORG-08: the workspace's own provider, sent by the core in the signed body of each call. The
    middleware uses it for that call only: the key is never stored, logged or echoed (repr=False)."""
    model: str = Field(pattern=LITELLM_MODEL)
    api_key: str | None = Field(default=None, max_length=4096, repr=False)
    api_base: str | None = Field(default=None, max_length=512)
    small_model: str | None = Field(default=None, pattern=LITELLM_MODEL)
    large_model: str | None = Field(default=None, pattern=LITELLM_MODEL)
    # The workspace's own processing approval (<approver>:<YYYY-MM-DD>:<location>): the record this call runs under.
    processing: str | None = Field(default=None, max_length=200)
    # AGT-37: the workspace's daily model token allowance, set by its Admin; absent: the deployment's limit, which is none unless AGENT_MW_TOKENS_PER_DAY is set.
    tokens_per_day: int | None = Field(default=None, ge=10_000, le=1_000_000_000)

    @model_validator(mode="after")
    def endpoint_rules(self) -> "TenantProvider":
        if self.api_base is not None:
            local = self.model.startswith("ollama_chat/")
            if not (self.api_base.startswith("https://") or (local and self.api_base.startswith("http://"))):
                raise ValueError("api_base must be https (http only for a self-hosted ollama)")
            parts = urlsplit(self.api_base)
            if parts.username or parts.password or parts.query or parts.fragment or not parts.hostname:
                raise ValueError("api_base is a plain endpoint URL (no credentials, query or fragment)")
        return self


Program = Literal["next_step", "compose", "classify"]


class TenantArtifact(Strict):
    """AGT-34: the workspace's own approved compiled program, sent by the core in the signed body of each
    call. The core holds it (sealed) and decides approval; the middleware checks that it is complete, that
    `sha256` is the canonical hash of `content`, that it names an approver and carries no LM configuration,
    and runs it for this workspace only."""
    id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_.:-]+$")
    program: Program
    version: str = Field(min_length=1, max_length=40)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    approvedBy: str = Field(min_length=1, max_length=200)
    approvedAt: str = Field(min_length=1, max_length=40)
    content: dict[str, Any]


class Meta(BaseModel):
    """Recorded by the core in the turn record, so an answer traces to the exact compiled program."""
    program: str
    artifactId: str | None
    artifactHash: str | None
    model: str
    tier: ModelTier = "standard"
    tokensIn: int
    tokensOut: int
    ms: int
    # Token plan, phase 1 (27 Nov 2026): prompt-cache reads and writes, the model calls the program made (an adapter
    # retry is a second call) and the size in characters of each part of the prompt. Counts only, never prompt text.
    cacheRead: int = 0
    cacheWrite: int = 0
    lmCalls: int = 0
    sections: dict[str, int] | None = None
    # The tenant's tokens today as the daily allowance counts them, and that allowance (None when not known).
    dayTokens: int | None = None
    dayLimit: int | None = None
    # ACTG follow-up (28 Nov 2026): the governed prompt a check call ran under, from this service's own locked copy.
    prompt: dict[str, str] | None = None
    # 12 Dec 2026: why each reply that could not be read was unreadable (decision_reader; never the reply's text).
    unreadable: list[str] | None = None


class HistoryItem(Strict):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=4000)


class ToolSpec(Strict):
    name: str = Field(pattern=TOOL_NAME)
    description: str = Field(max_length=2000)
    input_schema: dict[str, Any] = Field(default_factory=lambda: {"type": "object"})


class PriorStep(Strict):
    tool: str = Field(pattern=TOOL_NAME)
    args: dict[str, Any] = Field(default_factory=dict)
    output: str = Field(max_length=30_000, description="Tool output, already screened by the core (PRM-08)")


# ACTG WP4: the core labels every model call with the part of the turn it is for (copilot/reasoner-types.ts CallPhase).
Phase = Literal["step", "revise", "check", "compose", "recompose"]


class CheckerPromptRef(Strict):
    """ACTG follow-up (laksh approved, 28 Nov 2026): a check call names the governed checker prompt it runs under. Only a
    reference travels: the service loads its own copy of the file, verifies it against agent/prompts.lock.json (same
    version, same hash) and fills its placeholders with these values, the signed tenant and the request's mandate."""
    id: Literal["copilot.checker"]
    version: str = Field(min_length=1, max_length=32, pattern=r"^[0-9A-Za-z.+-]+$")
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    book: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_.:-]+$")
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")


class NextStepRequest(Strict):
    request: str = Field(min_length=1, max_length=4000)
    history: list[HistoryItem] = Field(default_factory=list)
    catalogue: list[ToolSpec] = Field(min_length=1, max_length=96)
    prior_steps: list[PriorStep] = Field(default_factory=list, max_length=MAX_STEPS)
    mandate: str = Field(default="", max_length=MAX_MANDATE,
                         description="Who the agent works for and what that person may do: identity facts from the core, binding")
    model_tier: ModelTier | None = Field(default=None, description="AGT-30: the tier the core chose for this call; the service maps it to a configured model")
    phase: Phase | None = Field(default=None, description="ACTG WP4: the part of the turn this call is for; it sets the call's output limit")
    provider: TenantProvider | None = None
    artifact: TenantArtifact | None = None
    checker_prompt: CheckerPromptRef | None = None

    @field_validator("history")
    @classmethod
    def cap_history(cls, v: list[HistoryItem]) -> list[HistoryItem]:
        return v[-MAX_HISTORY:]         # capped, most recent kept (agent design 2: at most 8 exchanges)

    @model_validator(mode="after")
    def catalogue_is_governed(self) -> "NextStepRequest":
        names = [t.name for t in self.catalogue]
        if len(set(names)) != len(names):
            raise ValueError("catalogue has duplicate tool names")
        bad = FORBIDDEN_TOOLS.intersection(names)
        if bad:
            raise ValueError(f"catalogue contains a tool the agent may never call: {sorted(bad)}")
        if self.checker_prompt is not None and self.phase != "check":
            raise ValueError("checker_prompt is only for a check call (phase 'check')")
        return self


class NextStepCall(BaseModel):
    tool: str
    args: dict[str, Any] = {}


class NextStepResponse(BaseModel):
    action: Literal["tool", "tools", "final"]
    tool: str | None = None
    args: dict[str, Any] | None = None
    calls: list[NextStepCall] | None = None
    draft: str | None = None
    meta: Meta


class ToolOutput(Strict):
    tool: str = Field(pattern=TOOL_NAME)
    output: str = Field(max_length=30_000)


class ComposeRequest(Strict):
    request: str = Field(min_length=1, max_length=4000)
    tool_outputs: list[ToolOutput] = Field(default_factory=list, max_length=16)
    draft: str | None = Field(default=None, max_length=8000)
    model_tier: ModelTier | None = None
    phase: Phase | None = None
    provider: TenantProvider | None = None
    artifact: TenantArtifact | None = None


class GroundingOut(BaseModel):
    ok: bool
    ungrounded: list[str]


class ComposeResponse(BaseModel):
    answer: str
    facts: list[str]
    inferences: list[str]
    opinions: list[str]
    grounding: GroundingOut
    meta: Meta


MAGNITUDES = ("lt_1k", "1k_10k", "10k_1l", "1l_10l", "10l_1cr", "gte_1cr")
_DIGIT_RUN = re.compile(r"\d{4,}")


def mask_narration(s: str) -> str:
    """Runs of 4+ digits (account, card, phone, reference numbers) are masked before any model sees them."""
    return _DIGIT_RUN.sub(lambda m: "#" * len(m.group(0)), s)


class StatementLine(Strict):
    narration: str = Field(max_length=500)
    direction: Literal["in", "out"]
    magnitude: Literal["lt_1k", "1k_10k", "10k_1l", "1l_10l", "10l_1cr", "gte_1cr"]
    amount: str | None = Field(default=None, pattern=r"^\d{1,13}(\.\d{1,2})?$",
                               description="Rupees; only when the core decides to pass it")
    date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")

    @field_validator("narration")
    @classmethod
    def masked(cls, v: str) -> str:
        return mask_narration(v)       # defence in depth: the core masks first


class ChartAccount(Strict):
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(max_length=200)
    type: str | None = Field(default=None, max_length=40)


class ClassifyRequest(Strict):
    line: StatementLine
    chart: list[ChartAccount] = Field(min_length=1, max_length=1000)
    provider: TenantProvider | None = None
    artifact: TenantArtifact | None = None


class ClassifyResponse(BaseModel):
    accountId: str
    confidence: float
    reasons: list[str]
    meta: Meta


class OptimizeRequest(Strict):
    """AGT-33: compile one program for this workspace in the background. `rows` train it (the workspace's
    accepted examples and a slice of the base golden set); `regression` rows it never trains on are scored
    for the incumbent and the candidate. `incumbent` is the workspace's active artifact (None: the
    deployment's program)."""
    program: Program
    optimizer: Literal["gepa", "miprov2"] = "gepa"
    seed: int = Field(default=7, ge=0, le=2**31 - 1)
    budget: int = Field(default=40, ge=4, le=200)
    holdout: float = Field(default=0.3, ge=0.1, le=0.5)
    rows: list[dict[str, Any]] = Field(min_length=3, max_length=400)
    regression: list[dict[str, Any]] = Field(default_factory=list, max_length=200)
    incumbent: TenantArtifact | None = None
    provider: TenantProvider | None = None


class OptimizeStatusRequest(Strict):
    job: str = Field(pattern=r"^[0-9a-f]{32}$")
