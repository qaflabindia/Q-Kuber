"""Q-Kuber agent middleware: the LLM gateway and reasoning tier (agent design 7.1).

    POST /v1/next-step   NextStep (ReAct step: a catalogue tool call or a final draft)
    POST /v1/compose     ComposeAnswer (reply from tool outputs only)
    POST /v1/classify    ClassifyFallback (masked statement line -> account from the chart)
    POST /v1/optimize    AGT-33: start compiling one program for the calling workspace (background job)
    POST /v1/optimize/status  the job's state and, when done, the candidate and its evaluation
    GET  /metrics        per-tenant request, token and cost counters (signed like every other call)
    GET  /healthz        liveness, gate status, program/artifact status; no secrets, unauthenticated

Order of checks on every /v1 call: body size, KH1 signature (401), tenant present (401),
model-processing gate (503 processing_not_approved), body schema (422), per-tenant rate and daily
token budget (429), model configured (503), bounded model call (504 on timeout, 502 on provider
error), output checks (422 with the reason), then 200 with meta. It never touches the database,
the ledger or a tool: the only outbound call is to the configured model provider.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from collections import OrderedDict
import logging
import sqlite3
from dataclasses import replace
from typing import Any

import dspy
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, ValidationError

from .artifacts import Loaded, resolve
from .auth import AUTH_HEADER, AuthError, Claims, ReplayCache, auth_key, verify_request
from .config import Settings, cap_for
from .gate import PROCESSING_HEADER, check_request, check_tenant_request, parse_processing_approval
from .limits import Limiter, attempt_tokens
from .checker_prompt import CheckerPromptRefused, checker_module, load as load_checker_prompt
from .lm import ProviderAvailability, ProviderBillingBlocked, build_lm, is_auth, is_billing, run_with_fallback, takes_effort
from .programs import PROGRAMS, OutputTruncated, ProgramRejected, ProgramSpec, UnreadableReply, run_program
from .schemas import ClassifyRequest, ComposeRequest, Meta, NextStepRequest, OptimizeRequest, OptimizeStatusRequest
from .tenant_artifacts import ArtifactInvalid, Jobs, TenantModules

log = logging.getLogger("agentmw")
MAX_BODY = 512 * 1024
MAX_OPTIMIZE_BODY = 4 * 1024 * 1024


def _provider_record(body: bytes) -> str | None:
    """None when the body names no workspace provider; else that provider's processing record ("" if absent)."""
    try:
        prov = json.loads(body or b"null").get("provider")
    except (ValueError, AttributeError):
        return None
    if not isinstance(prov, dict):
        return None
    rec = prov.get("processing")
    return rec if isinstance(rec, str) else ""


def refused_before_use(e: BaseException, single_attempt: bool) -> bool:
    """True when no tokens can have been used: no call was made (billing cool-down), or the only attempt was refused
    by the provider with a 4xx other than a timeout. With a fallback model an earlier attempt may have run, so keep it."""
    if isinstance(e, ProviderBillingBlocked):
        return True
    status = getattr(e, "status", None) or getattr(e, "status_code", None)
    return single_attempt and isinstance(status, int) and 400 <= status < 500 and status != 408


def provider_detail(e: BaseException) -> str:
    """Status, provider code and the provider's message with every quoted span removed, so a refusal can be diagnosed
    (spend limit, schema, size) without logging prompt text. Supervised run DG2, 19 Nov 2026: 15 calls failed as a bare
    LMInvalidRequestError and nothing said why."""
    import re
    status, code = getattr(e, "status", None), getattr(e, "provider_code", None)
    text = str(e)
    # Anthropic and OpenAI wrap the reason as JSON: {"error": {"type": ..., "message": ...}}; keep just those two.
    m = re.search(r"\{.*\}", text, re.S)
    if m:
        try:
            body = json.loads(m.group(0))
            inner = body.get("error", body) if isinstance(body, dict) else {}
            if isinstance(inner, dict) and (inner.get("type") or inner.get("message")):
                code = code or inner.get("type")
                text = str(inner.get("message", ""))
        except ValueError:
            pass
    msg = re.sub(r"(\"[^\"]*\"|'[^']*'|`[^`]*`)", "…", text)
    msg = re.sub(r"\s+", " ", msg).strip()[:200]
    return f"status={status} code={code} message={msg!r}"


def _err(status: int, code: str, detail: str | None = None, **extra: Any) -> JSONResponse:
    body: dict[str, Any] = {"error": code}
    if detail:
        body["detail"] = detail
    body.update(extra)
    return JSONResponse(body, status_code=status)


class ClientDisconnected(Exception):
    pass


async def run_until_disconnect(request: Request, operation):
    async def wait_for_disconnect():
        while (await request.receive())["type"] != "http.disconnect":
            pass

    work = asyncio.create_task(operation)
    disconnect = asyncio.create_task(wait_for_disconnect())
    try:
        done, _ = await asyncio.wait((work, disconnect), return_when=asyncio.FIRST_COMPLETED)
        if work in done:
            return await work
        raise ClientDisconnected()
    finally:
        work.cancel()
        disconnect.cancel()
        await asyncio.gather(work, disconnect, return_exceptions=True)


def load_programs(settings: Settings) -> dict[str, tuple[dspy.Module, Loaded]]:
    out: dict[str, tuple[dspy.Module, Loaded]] = {}
    for name, spec in PROGRAMS.items():
        module = spec.module()
        loaded = resolve(name, settings.artifacts_dir, settings.lock_path)
        if loaded.content is not None:
            try:
                module.load_state(loaded.content)
            except Exception as e:     # a state that does not fit this program's structure
                log.warning("artifact %s could not be applied to %s (%s); zero-shot", loaded.id, name, e)
                module, loaded = spec.module(), Loaded(None, None, None, f"{loaded.id}: state does not fit ({e})")
        out[name] = (module, loaded)
    return out


def create_app(settings: Settings | None = None, lm: Any = None, today: str | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    # Prompts carry tenant data: no DSPy response cache, on disk or in memory (and the root fs is read-only).
    dspy.configure_cache(enable_disk_cache=False, enable_memory_cache=False)
    app = FastAPI(title="Q-Kuber agent middleware", docs_url=None, redoc_url=None, openapi_url=None)
    key = auth_key(settings.secret) if settings.secret and len(settings.secret) >= 32 else None
    replay = ReplayCache()
    limiter = Limiter(settings.rate_per_minute, settings.tokens_per_day, settings.price_in_per_m,
                      settings.price_out_per_m, database=settings.budget_db)
    programs = load_programs(settings)
    artifact_bytes = {name: len(json.dumps(loaded.content).encode()) if loaded.content else 0
                      for name, (_, loaded) in programs.items()}
    state: dict[str, Any] = {"lm": lm}
    tier_lms: dict[str, Any] = {}
    app.state.limiter, app.state.programs, app.state.settings = limiter, programs, settings

    def gate():
        return parse_processing_approval(settings.processing_approved, today)

    def model_name() -> str:
        lm_ = state["lm"]
        return settings.model or getattr(lm_, "model", None) or "unconfigured"

    async def authenticate(request: Request, body: bytes) -> Claims | JSONResponse:
        if key is None:
            return _err(503, "auth_not_configured", "AGENT_MW_SECRET is not set (at least 32 characters)")
        path = request.url.path + (f"?{request.url.query}" if request.url.query else "")
        try:
            return verify_request(key, replay, header=request.headers.get(AUTH_HEADER), method=request.method,
                                  path=path, body=body, issuers=settings.issuers)
        except AuthError as e:
            return _err(401, e.code, str(e))

    # ACTG WP4: one copy of each LM per lower output limit (a copy keeps the LM's client and key; most recent 32).
    # The step calls' effort, when the operator set one, is part of the same copy.
    capped_lms: "OrderedDict[tuple[int, int, str | None], tuple[Any, Any]]" = OrderedDict()

    def capped(base: Any, max_out: int, effort: str | None = None) -> Any:
        if base is None or not hasattr(base, "copy"):
            return base
        current = (getattr(base, "kwargs", None) or {}).get("max_tokens")
        if not takes_effort(getattr(base, "model", None)):
            effort = None
        changes: dict[str, Any] = {}
        if current is not None and max_out < current:
            changes["max_tokens"] = max_out
        if effort:
            changes["output_config"] = {"effort": effort}
        if not changes:
            return base
        k = (id(base), max_out, effort)
        hit = capped_lms.get(k)
        if hit is not None and hit[0] is base:
            capped_lms.move_to_end(k)
            return hit[1]
        made = base.copy(**changes)
        capped_lms[k] = (base, made)
        while len(capped_lms) > 32:
            capped_lms.popitem(last=False)
        return made

    availability = ProviderAvailability()
    # ORG-08: one billing cool-down per workspace (its own key), and LMs for workspace providers kept by a
    # digest of (model, key, endpoint) only, most recent 64; the key itself is held by the LM client alone.
    tenant_availability: dict[str, ProviderAvailability] = {}
    tenant_lms: "OrderedDict[str, Any]" = OrderedDict()

    def tenant_lm(run_settings: Settings, prov: Any) -> Any:
        digest = hashlib.sha256("\0".join([run_settings.model or "", prov.api_key or "", prov.api_base or ""]).encode()).hexdigest()
        cached = tenant_lms.get(digest)
        if cached is not None:
            tenant_lms.move_to_end(digest)
            return cached
        built = lm if lm is not None else build_lm(run_settings, api_key=prov.api_key, api_base=prov.api_base)
        tenant_lms[digest] = built
        while len(tenant_lms) > 64:
            tenant_lms.popitem(last=False)
        return built

    async def prelude(request: Request, model: type[BaseModel], max_body: int = MAX_BODY):
        """Body size, signature, tenant, processing gate and body schema: (claims, request model, body) or the refusal."""
        incoming = bytearray()
        async for chunk in request.stream():
            if len(incoming) + len(chunk) > max_body:
                return _err(413, "body_too_large")
            incoming.extend(chunk)
        body = bytes(incoming)
        claims = await authenticate(request, body)
        if isinstance(claims, JSONResponse):
            return claims
        if not claims.tenant:
            return _err(401, "tenant_required", "the assertion must name a tenant")
        presented = request.headers.get(PROCESSING_HEADER)
        reason = check_request(gate(), presented)
        # ORG-08: a workspace's own provider may run under the workspace's own approval (signed body).
        prov_record = _provider_record(body) if reason and settings.tenant_providers else None
        if reason and prov_record is not None:
            reason = check_tenant_request(presented, prov_record, today)
        if reason:
            return _err(503, "processing_not_approved", reason)
        try:
            req = model.model_validate(json.loads(body or b"null"))
        except (ValueError, ValidationError) as e:
            detail = e.errors(include_url=False, include_input=False, include_context=False) if isinstance(e, ValidationError) else str(e)
            return _err(422, "invalid_request", None, errors=detail if isinstance(detail, list) else [str(detail)])
        if getattr(req, "provider", None) is not None and not settings.tenant_providers:
            return _err(503, "processing_not_approved", "this deployment does not allow workspace model providers")
        return claims, req, body

    tenant_modules = TenantModules()
    jobs = Jobs(concurrency=settings.optimize_concurrency)

    async def handle(request: Request, name: str, model: type[BaseModel]) -> JSONResponse:
        admitted = await prelude(request, model)
        if isinstance(admitted, JSONResponse):
            return admitted
        claims, req, body = admitted
        module, loaded = programs[name]
        # AGT-34: the workspace's own approved program, checked and run for this workspace only.
        art = getattr(req, "artifact", None)
        if art is not None:
            try:
                module = await asyncio.to_thread(tenant_modules.get, claims.tenant, name, art)
            except ArtifactInvalid as e:
                return _err(422, "artifact_invalid", str(e))
            loaded = Loaded(art.id, art.sha256, None, "workspace")
        if settings.require_artifacts and loaded.id is None:
            return _err(503, "artifact_not_approved", f"no approved compiled artifact for {name}")
        # ACTG follow-up (28 Nov 2026): a check call runs under the governed checker prompt, from this service's own
        # locked copy; a mismatch is a deployment problem for a person, never a silent run under other instructions.
        ref, used_prompt = getattr(req, "checker_prompt", None), None
        if ref is not None:
            try:
                cp = await asyncio.to_thread(load_checker_prompt, settings.agent_dir, settings.lock_path, ref.id, ref.version, ref.sha256)
            except CheckerPromptRefused as e:
                return _err(503, "checker_prompt_unavailable", str(e))
            if settings.require_artifacts and not cp.approved:
                return _err(503, "checker_prompt_not_approved", f"{cp.id} {cp.version} is not approved for use")
            module = checker_module(module, cp.render(claims.tenant, ref.book, ref.today, req.mandate or "No mandate supplied."))
            used_prompt = {"id": cp.id, "version": cp.version, "sha256": cp.sha256}
        prov = getattr(req, "provider", None)
        if prov is None:
            if settings.tenant_providers_only:
                return _err(503, "model_not_configured", "this workspace has no model provider of its own")
            if state["lm"] is None:
                state["lm"] = build_lm(settings)
            if state["lm"] is None:
                return _err(503, "model_not_configured", "AGENT_MW_MODEL is not set")
        # ACTG WP4: this call's output limit, from its phase (config.cap_for); the allowance reserves only that much.
        phase = getattr(req, "phase", None)
        max_out = cap_for(settings, phase)
        # Only the step calls take the operator's effort: compose, revise, check and recompose are unchanged.
        effort = settings.step_effort if name == "next_step" and phase in (None, "step") else None
        input_bytes = len(body)
        example_bytes = 0 if art is not None else artifact_bytes[name]
        estimate = attempt_tokens(input_bytes, example_bytes, max_out)
        try:
            reservation = await asyncio.to_thread(limiter.admit, claims.tenant, estimate * (2 if settings.fallback_model and prov is None else 1),
                                                  prov.tokens_per_day if prov is not None else None)
        except sqlite3.Error:
            log.warning("Model budget store unavailable")
            return _err(503, "budget_store_unavailable")
        if isinstance(reservation, str):
            return _err(429, reservation)
        day_limit = (prov.tokens_per_day if prov is not None else None) or limiter.tokens_per_day
        spec: ProgramSpec = PROGRAMS[name]
        # AGT-30: the core names a tier, never a model; a tier with a configured model runs on it, else the primary.
        tier = getattr(req, "model_tier", None) or "standard"
        run_availability = availability
        if prov is not None:
            # ORG-08: the workspace's own provider and key, for this call only; no platform fallback model.
            tier_model = {"small": prov.small_model, "large": prov.large_model}.get(tier) or prov.model
            run_settings = replace(settings, model=tier_model, fallback_model=None)
            run_lm = tenant_lm(run_settings, prov)
            run_availability = tenant_availability.setdefault(claims.tenant, ProviderAvailability())
            tier_model = None
        else:
            tier_model = {"small": settings.small_model, "large": settings.large_model}.get(tier)
            run_settings, run_lm = settings, state["lm"]
        if tier_model:
            run_settings = replace(settings, model=tier_model)
            if tier_model not in tier_lms:
                tier_lms[tier_model] = build_lm(run_settings)
            run_lm = tier_lms[tier_model]
        # A call whose usage is unknown (timed out, cancelled) holds at most what it could have used: its prompt, at no
        # fewer than 2 bytes a token, and the output limit. It used to hold the full 2 x bytes reservation until midnight
        # (supervised runs, 19 Nov 2026: 3.6M held against 11.3M used, from six timeouts).
        attempts = 2 if settings.fallback_model and prov is None else 1
        held = min(reservation.tokens, attempts * ((input_bytes + example_bytes) // 2 + max_out))
        unreadable: UnreadableReply | None = None
        pred, served_model = None, run_settings.model or str(getattr(run_lm, "model", "") or "unknown")
        try:
            (pred, used), served_model = await run_until_disconnect(request, run_with_fallback(
                run_settings, run_lm, build_lm,
                lambda lm: run_program(module.deepcopy(), spec, req, capped(lm, max_out, effort)), availability=run_availability))
        except ClientDisconnected:
            await asyncio.to_thread(limiter.record, reservation, name, "cancelled", 0, 0, held)
            return _err(499, "client_disconnected")
        except asyncio.CancelledError:
            await asyncio.to_thread(limiter.record, reservation, name, "cancelled", 0, 0, held)
            raise
        except asyncio.TimeoutError:
            await asyncio.to_thread(limiter.record, reservation, name, "timeout", 0, 0, held)
            return _err(504, "model_timeout", f"no model answer within {settings.timeout_s:g}s")
        except OutputTruncated as e:
            # The provider was paid for the cut-off reply, but how much is not known here: hold the call's bound.
            await asyncio.to_thread(limiter.record, reservation, name, "truncated", 0, 0, held)
            log.warning("%s output truncated (phase %s, limit %d)", name, phase or "-", max_out)
            return _err(502, "output_truncated", f"{e} for the {phase or name} phase")
        except UnreadableReply as e:
            unreadable, used = e, e.used
        except Exception as e:  # provider or parsing failure; the message may echo prompt text, so only the type
            if refused_before_use(e, single_attempt=prov is not None or not settings.fallback_model):
                await asyncio.to_thread(limiter.release, reservation, name, "refused")
            else:
                await asyncio.to_thread(limiter.record, reservation, name, "error", 0, 0)
            log.warning("%s failed: %s %s", name, type(e).__name__, provider_detail(e))
            if is_billing(e) or isinstance(e, ProviderBillingBlocked):
                return _err(503, "provider_billing_unavailable", "Provider billing or credit limit prevents reasoning; no balance amount is available.")
            if is_auth(e):
                return _err(503, "provider_auth_failed", "The model provider rejected the API key; a person must check it.")
            return _err(502, "model_error", type(e).__name__)
        tin, tout = used.tokens_in, used.tokens_out
        meta = Meta(program=name, artifactId=loaded.id, artifactHash=loaded.sha256, model=served_model, tier=tier,
                    tokensIn=tin, tokensOut=tout, ms=used.ms, cacheRead=used.cache_read, cacheWrite=used.cache_write,
                    lmCalls=used.lm_calls, sections=used.sections, prompt=used_prompt, unreadable=list(used.unreadable) or None).model_dump()
        if used.unreadable:     # positions, field names and shapes only (decision_reader), never the reply
            log.warning("%s reply unreadable (tenant %s, phase %s, model %s, %s): %s", name, claims.tenant, phase or "-", served_model,
                        "gave up" if unreadable else "read after a correction", " | then ".join(used.unreadable))
        unknown = estimate if prov is None and settings.fallback_model and served_model == settings.fallback_model else 0
        try:
            if unreadable is not None:
                raise ProgramRejected("malformed_output", f"the decision could not be read ({unreadable})")
            out = spec.check(req, pred)
        except ProgramRejected as r:
            log.warning("%s refused (tenant %s, phase %s, model %s): %s %s", name, claims.tenant, phase or "-", served_model, r.code,
                        r.detail if r.code in ("args_invalid", "malformed_output") else r.extra.get("tool", ""))
            day = await asyncio.to_thread(limiter.record, reservation, name, r.code, tin, tout, unknown, used.cache_read, used.cache_write, served_model)
            return _err(422, r.code, r.detail, meta={**meta, "dayTokens": day, "dayLimit": day_limit}, **r.extra)
        day = await asyncio.to_thread(limiter.record, reservation, name, "ok", tin, tout, unknown, used.cache_read, used.cache_write, served_model)
        return JSONResponse({**out, "meta": {**meta, "dayTokens": day, "dayLimit": day_limit}})


    @app.post("/v1/next-step")
    async def next_step(request: Request):
        return await handle(request, "next_step", NextStepRequest)

    @app.post("/v1/compose")
    async def compose(request: Request):
        return await handle(request, "compose", ComposeRequest)

    @app.post("/v1/classify")
    async def classify(request: Request):
        return await handle(request, "classify", ClassifyRequest)

    def job_lm(prov: Any) -> Any:
        if prov is not None:
            run_settings = replace(settings, model=prov.model, fallback_model=None)
            return tenant_lm(run_settings, prov)
        if state["lm"] is None:
            state["lm"] = build_lm(settings)
        return state["lm"]

    @app.post("/v1/optimize")
    async def optimize(request: Request):
        """AGT-33: compile one program on the workspace's rows, in the background. Nothing is written or
        deployed: the result is a candidate for the core's promotion gate and a person's approval."""
        admitted = await prelude(request, OptimizeRequest, MAX_OPTIMIZE_BODY)
        if isinstance(admitted, JSONResponse):
            return admitted
        claims, req, body = admitted
        if req.incumbent is not None:
            try:
                from .tenant_artifacts import check
                check(req.program, req.incumbent)
            except ArtifactInvalid as e:
                return _err(422, "artifact_invalid", str(e))
        if req.provider is None and settings.tenant_providers_only:
            return _err(503, "model_not_configured", "this workspace has no model provider of its own")
        lm_ = job_lm(req.provider)
        if lm_ is None:
            return _err(503, "model_not_configured", "AGENT_MW_MODEL is not set")
        # The whole run is reserved against the workspace's daily budget up front (usage is not itemised).
        estimate = req.budget * attempt_tokens(len(body) // max(1, len(req.rows)), 0, settings.max_tokens) * 2
        try:
            reservation = await asyncio.to_thread(limiter.admit, claims.tenant, estimate)
        except sqlite3.Error:
            return _err(503, "budget_store_unavailable")
        if isinstance(reservation, str):
            return _err(429, reservation)
        job = jobs.start(claims.tenant, req.program)
        if isinstance(job, str):
            await asyncio.to_thread(limiter.record, reservation, "optimize", "refused", 0, 0)
            return _err(409 if job == "job_running" else 429, job)

        def work():
            from .optimize.compile import optimise_rows
            try:
                result = optimise_rows(req.program, req.rows, optimizer=req.optimizer, seed=req.seed, lm=lm_, budget=req.budget,
                                       holdout=req.holdout, regression=req.regression,
                                       incumbent=req.incumbent.content if req.incumbent is not None else None)
                result["incumbent"] = {"id": req.incumbent.id, "sha256": req.incumbent.sha256} if req.incumbent is not None else \
                    {"id": programs[req.program][1].id, "sha256": programs[req.program][1].sha256}
                jobs.finish(job, result=result)
                limiter.record(reservation, "optimize", "ok", 0, 0)
            except Exception as e:     # the message may echo prompt text, so only the type (and our own ValueErrors)
                jobs.finish(job, error=str(e)[:300] if isinstance(e, ValueError) else type(e).__name__)
                limiter.record(reservation, "optimize", "error", 0, 0)
                log.warning("optimize %s failed: %s", req.program, type(e).__name__)

        asyncio.get_running_loop().run_in_executor(None, work)
        return JSONResponse(job.public(), status_code=202)

    @app.post("/v1/optimize/status")
    async def optimize_status(request: Request):
        admitted = await prelude(request, OptimizeStatusRequest)
        if isinstance(admitted, JSONResponse):
            return admitted
        claims, req, _ = admitted
        job = jobs.get(claims.tenant, req.job)
        if job is None:
            return _err(404, "job_not_found", "no such job for this workspace (the service may have restarted)")
        return JSONResponse(job.public())

    @app.get("/metrics")
    async def metrics(request: Request):
        claims = await authenticate(request, await request.body())
        if isinstance(claims, JSONResponse):
            return claims
        return PlainTextResponse(limiter.prometheus(gate().ok), media_type="text/plain; version=0.0.4")

    @app.get("/healthz")
    async def healthz():
        return {
            "status": "ok", "service": "agent-mw",
            "gate": gate().public(),
            "auth": {"configured": key is not None},
            "requireArtifacts": settings.require_artifacts,
            "model": {"configured": bool(settings.model or state["lm"]), "provider": (model_name().split("/")[0] if settings.model else None),
                      "primary": settings.model, "fallback": settings.fallback_model, "availability": availability.public()},
            "programs": {n: {"mode": "compiled" if l.id else "zero-shot", "artifactId": l.id, "artifactHash": l.sha256}
                         for n, (_, l) in programs.items()},
        }

    return app
