"""Configuration from the environment. Keys and secrets come from the environment only, never files in the image."""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

# Hard bounds: the environment may lower these, never raise them past the ceiling.
# 26 Nov 2026 (laksh approved): 4096 output tokens cut off the model's longer steps (a script with its data) and 60 s
# was too short for them; budget task 570999aa made no progress for 14 attempts.
MAX_TOKENS_CEILING = 16000
TIMEOUT_CEILING_S = 180.0

# ACTG WP4 (laksh approved, 27 Nov 2026). Set from agent.call_usage on the VM (278 calls, 27 Nov): the largest outputs were
# check 4,851, revise 4,844, compose 6,993 and recompose 8,227 tokens; these limits are about 25% above them. ACTG's
# proposed 1K check / 4K compose would have cut off half the checks (median 995) and every recompose. The step keeps
# AGENT_MW_MAX_TOKENS: steps that write a script with its data needed more than 4,096 (raised 26 Nov).
DEFAULT_PHASE_CAPS = {"check": 6000, "revise": 6000, "compose": 8000, "recompose": 10000}
PHASES = ("step", "revise", "check", "compose", "recompose")


def phase_caps_from(raw: str | None) -> dict[str, int]:
    if raw is None or not raw.strip():
        return dict(DEFAULT_PHASE_CAPS)
    if raw.strip().lower() in ("0", "off", "false", "no"):
        return {}
    caps = dict(DEFAULT_PHASE_CAPS)
    for part in raw.split(","):
        name, _, value = part.partition("=")
        name = name.strip()
        if name in PHASES and value.strip().isdigit():
            caps[name] = max(256, min(MAX_TOKENS_CEILING, int(value)))
    return caps


def cap_for(settings: "Settings", phase: str | None) -> int:
    """The output limit of one call: its phase's limit, never above the deployment's AGENT_MW_MAX_TOKENS."""
    return min(settings.max_tokens, settings.phase_caps.get(phase or "", settings.max_tokens))


# 14 Dec 2026: the operator may set the effort of step calls (AGENT_MW_STEP_EFFORT). Off unless set. One value for every
# step call: changing it between the calls of a task empties the provider's message cache.
STEP_EFFORTS = ("low", "medium", "high")


def step_effort_from(raw: str | None) -> str | None:
    """Unset or empty: no effort is sent. A value that is not one of STEP_EFFORTS is ignored with a warning, so that a
    typing mistake cannot stop the service and with it every agent task."""
    value = (raw or "").strip().lower()
    if not value:
        return None
    if value in STEP_EFFORTS:
        return value
    logging.getLogger("agentmw").warning("AGENT_MW_STEP_EFFORT must be one of %s; ignoring it", ", ".join(STEP_EFFORTS))
    return None


def _default_agent_dir() -> Path:
    # services/agent-mw/agentmw/config.py -> repository root /agent
    return Path(__file__).resolve().parents[3] / "agent"


def _int(env: dict[str, str], key: str, default: int, lo: int, hi: int) -> int:
    try:
        v = int(env.get(key, default))
    except ValueError:
        v = default
    return max(lo, min(hi, v))


def _limit(env: dict[str, str], key: str, lo: int, hi: int) -> int | None:
    """A limit that is off unless set: unset, empty, 0 or not a number means no limit."""
    try:
        v = int(env.get(key, "") or 0)
    except ValueError:
        return None
    return max(lo, min(hi, v)) if v > 0 else None


def _float(env: dict[str, str], key: str, default: float, lo: float, hi: float) -> float:
    try:
        v = float(env.get(key, default))
    except ValueError:
        v = default
    return max(lo, min(hi, v))


@dataclass
class Settings:
    secret: str | None
    model: str | None
    processing_approved: str | None
    agent_dir: Path
    lock_path: Path
    artifacts_dir: Path
    fallback_model: str | None = None
    # AGT-30: models for the small and large tiers (LiteLLM strings); a tier without one uses `model`.
    small_model: str | None = None
    large_model: str | None = None
    max_tokens: int = 4096
    # ACTG WP4: output limit per phase of the turn (phase -> tokens), never above max_tokens. A phase not listed (the step)
    # keeps max_tokens. AGENT_MW_PHASE_CAPS=0 turns them off; "check=6000,compose=8000" replaces those phases' limits.
    phase_caps: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_PHASE_CAPS))
    timeout_s: float = 20.0
    step_effort: str | None = None          # see step_effort_from
    # Both limits are off unless set (12 Dec 2026, laksh: no limit unless an Admin sets one). Unset or 0 means no limit.
    rate_per_minute: int | None = None     # requests per tenant per minute
    tokens_per_day: int | None = None      # token budget per tenant per UTC day; a workspace's own allowance replaces it
    budget_db: Path | None = None
    # USD per million tokens, for cost accounting only (not billing): "in,out"
    price_in_per_m: float = 3.0
    price_out_per_m: float = 15.0
    issuers: list[str] = field(default_factory=lambda: ["kuber-core"])
    # agent/dependencies.md (ws5/agent-gov) row 4: "without an approved artifact the middleware must refuse
    # to run that program". Off by default (zero-shot, logged) until approved artifacts exist; set true to refuse.
    require_artifacts: bool = False
    # ORG-08: serve only requests that carry the workspace's own provider (no platform model for anyone).
    tenant_providers_only: bool = False
    # ORG-08: a call on a workspace's own provider may run under that workspace's own processing approval
    # (sent in the signed body) when the operator has recorded none. "off" forbids workspace provider calls.
    tenant_providers: bool = True
    # AGT-33: in-app optimise jobs running at once across workspaces (one per workspace).
    optimize_concurrency: int = 2

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "Settings":
        e = dict(os.environ if env is None else env)
        agent_dir = Path(e.get("AGENT_MW_AGENT_DIR") or _default_agent_dir())
        price = (e.get("AGENT_MW_PRICE_PER_M") or "3,15").split(",")
        try:
            pin, pout = float(price[0]), float(price[1])
        except (ValueError, IndexError):
            pin, pout = 3.0, 15.0
        return cls(
            secret=e.get("AGENT_MW_SECRET") or None,
            model=e.get("AGENT_MW_MODEL") or None,
            fallback_model=e.get("AGENT_MW_FALLBACK_MODEL") or None,
            small_model=e.get("AGENT_MW_MODEL_SMALL") or None,
            large_model=e.get("AGENT_MW_MODEL_LARGE") or None,
            processing_approved=e.get("KUBER_LLM_PROCESSING_APPROVED") or None,
            agent_dir=agent_dir,
            lock_path=Path(e.get("AGENT_MW_PROMPTS_LOCK") or agent_dir / "prompts.lock.json"),
            artifacts_dir=Path(e.get("AGENT_MW_ARTIFACTS_DIR") or agent_dir / "artifacts"),
            max_tokens=_int(e, "AGENT_MW_MAX_TOKENS", 4096, 64, MAX_TOKENS_CEILING),
            phase_caps=phase_caps_from(e.get("AGENT_MW_PHASE_CAPS")),
            step_effort=step_effort_from(e.get("AGENT_MW_STEP_EFFORT")),
            timeout_s=_float(e, "AGENT_MW_TIMEOUT_S", 20.0, 1.0, TIMEOUT_CEILING_S),
            rate_per_minute=_limit(e, "AGENT_MW_RATE_PER_MINUTE", 1, 10_000),
            tokens_per_day=_limit(e, "AGENT_MW_TOKENS_PER_DAY", 1_000, 1_000_000_000),
            budget_db=Path(e["AGENT_MW_BUDGET_DB"]) if e.get("AGENT_MW_BUDGET_DB") else None,
            price_in_per_m=pin,
            price_out_per_m=pout,
            require_artifacts=e.get("AGENT_MW_REQUIRE_ARTIFACTS", "").lower() == "true",
            tenant_providers_only=e.get("AGENT_MW_TENANT_PROVIDERS_ONLY", "").lower() == "true",
            tenant_providers=e.get("KUBER_LLM_TENANT_PROVIDERS", "").lower() != "off",
            optimize_concurrency=_int(e, "AGENT_MW_OPTIMIZE_CONCURRENCY", 2, 1, 16),
        )
