import { advanceChange, eligibleRelease, EngineError } from "./contracts.ts";
import { digest, treeHash } from "./digest.ts";
import type { Context, Intent, Job, Policy, Ports } from "./ports.ts";
const copy = <T>(v: T): T => structuredClone(v);
async function bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason instanceof EngineError ? signal.reason : new EngineError("CANCELLED", "operation interrupted")); signal.addEventListener("abort", onAbort, { once: true }); })]); }
  finally { signal.removeEventListener("abort", onAbort); }
}
function policyHash(p: Policy) { return digest(JSON.stringify(p)); }
export class Coordinator {
  private ports: Ports;
  private running = new Map<string, AbortController>();
  constructor(ports: Ports) { this.ports = ports; }
  submit(intent: Intent): Job {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(intent.id) || !intent.project || !intent.outcome || !intent.contract) throw new EngineError("INVALID_INPUT");
    const found = this.ports.store.get(intent.id);
    if (found) {
      if (JSON.stringify(found.intent) !== JSON.stringify(intent)) throw new EngineError("EVENT_CONFLICT");
      return found;
    }
    const job: Job = { intent: copy(intent), state: "requested", revision: 0, attempts: 0, events: [] };
    this.ports.store.put(job, -1); return copy(job);
  }
  inspect(id: string): Job {
    const j = this.ports.store.get(id); if (!j) throw new EngineError("NOT_FOUND"); return copy(j);
  }
  private save(j: Job, event: string, receipt: string, transition = true): Job {
    const current = this.inspect(j.intent.id);
    if (current.revision !== j.revision) throw new EngineError("JOB_CONFLICT");
    const next = copy(j);
    if (transition) next.state = advanceChange({ state: current.state, event }).state;
    next.events.push({ id: `${j.intent.id}:${j.revision + 1}:${event}`, state: next.state, receipt });
    next.revision++;
    try { this.ports.store.put(next, j.revision); }
    catch (e) { if ((e as {code?: string}).code === "STALE_REVISION") throw new EngineError("JOB_CONFLICT"); throw new EngineError("STORE_FAILED", (e as Error).message); }
    return next;
  }
  cancel(id: string): Job {
    const j = this.inspect(id);
    if (j.state === "cancelled") return j;
    const next = this.save(j, "cancel", "controller cancellation");
    this.running.get(id)?.abort(); return next;
  }
  private checkPolicy(p: Policy, intent: Intent) {
    if (p.project !== intent.project || !Number.isFinite(p.expiresAt) || p.expiresAt <= this.ports.now() || !p.automaticRelease) throw new EngineError("AUTHORITY_REQUIRED");
    if (!Number.isSafeInteger(p.maxCandidates) || p.maxCandidates < 1 || p.maxCandidates > 10 || !Number.isSafeInteger(p.timeoutMs) || p.timeoutMs < 1 || p.timeoutMs > 120_000 || !p.oracle || !p.allowedPaths.length) throw new EngineError("INVALID_POLICY");
    eligibleRelease({ tree: "policy-validation", required: p.requiredChecks, checks: [] });
  }
  async run(id: string): Promise<Job> {
    if (this.running.has(id)) throw new EngineError("JOB_BUSY");
    let j = this.inspect(id);
    if (["active", "rolled_back", "cancelled", "failed", "suspended"].includes(j.state)) return j;
    const releaseLease = this.ports.store.acquire?.(id);
    const controller = new AbortController(); this.running.set(id, controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const policy = copy(await this.ports.authorize(copy(j.intent))); this.checkPolicy(policy, j.intent);
      if (j.policy && policyHash(j.policy) !== policyHash(policy)) throw new EngineError("AUTHORITY_CHANGED");
      timer = setTimeout(() => controller.abort(new EngineError("BUDGET_EXHAUSTED", "job deadline exceeded")), policy.timeoutMs);
      const context = (): Context => ({ key: `${id}:${j.state}:${j.attempts}`, project: j.intent.project, signal: controller.signal });
      const effect = async <T>(fn: (c: Context) => Promise<T>): Promise<T> => {
        const latest = this.inspect(id);
        if (latest.state === "cancelled") throw new EngineError("CANCELLED");
        const fresh = await bounded(this.ports.authorize(copy(j.intent)), controller.signal);
        this.checkPolicy(fresh, j.intent);
        if (policyHash(fresh) !== policyHash(policy)) throw new EngineError("AUTHORITY_CHANGED");
        return bounded(fn(context()), controller.signal);
      };
      if (j.state === "requested") {
        j.policy = policy;
        j.baseline = await effect((c) => this.ports.repository.snapshot(c)); j.sourceTree = treeHash(j.baseline);
        j.previous = await effect((c) => this.ports.deployment.current(c));
        if (!j.previous || !await effect((c) => this.ports.artifacts.verify(c, j.previous!))) throw new EngineError("NO_PRIOR_RELEASE");
        j = this.save(j, "authorize", policyHash(policy));
      }
      const propose = async () => {
        if (j.attempts >= policy.maxCandidates) throw new EngineError("BUDGET_EXHAUSTED");
        const candidate = await effect((c) => this.ports.generator.propose(c, copy(j.intent), copy(j.baseline!), j.attempts + 1, { ...(j.candidate ? { candidate: copy(j.candidate.files) } : {}), ...(j.evaluation ? { checks: copy(j.evaluation.checks) } : {}) }));
        const files = copy(candidate.files); const hash = treeHash(files);
        const names = new Set([...Object.keys(j.baseline!), ...Object.keys(files)]);
        for (const name of names) if (j.baseline![name] !== files[name] && !policy.allowedPaths.includes(name)) throw new EngineError("PROTECTED_PATH", name);
        if (!candidate.model || !candidate.prompt) throw new EngineError("MISSING_PROVENANCE");
        j.candidate = { ...candidate, files }; j.candidateTree = hash; j.attempts++;
        j = this.save(j, j.state === "authorized" ? "candidate_built" : "candidate_rebuilt", hash, j.state === "authorized");
      };
      if (j.state === "authorized") await propose();
      while (j.state === "candidate_ready") {
        const result = await effect((c) => this.ports.evaluator.evaluate(c, copy(j.candidate!.files)));
        if (result.tree !== j.candidateTree || result.oracle !== policy.oracle) throw new EngineError("UNBOUND_EVIDENCE");
        j.evaluation = copy(result);
        if (!eligibleRelease({ tree: j.candidateTree!, required: policy.requiredChecks, checks: result.checks }).eligible) {
          j = this.save(j, "checks_rejected", digest(JSON.stringify(result)), false);
          if (j.attempts >= policy.maxCandidates) throw new EngineError("CHECKS_FAILED");
          await propose(); continue;
        }
        j = this.save(j, "checks_passed", digest(JSON.stringify(result)));
      }
      if (j.state === "validated") {
        const merge = await effect((c) => this.ports.repository.merge(c, copy(j.candidate!.files), j.sourceTree!));
        if (merge.tree !== j.candidateTree) throw new EngineError("STALE_REVISION");
        j = this.save(j, "merge_verified", merge.tree);
      }
      if (j.state === "merged") {
        j.artifact = await effect((c) => this.ports.artifacts.publish(c, copy(j.candidate!.files)));
        if (j.artifact.digest !== j.candidateTree || !await effect((c) => this.ports.artifacts.verify(c, j.artifact!))) throw new EngineError("INVALID_ARTIFACT");
        j = this.save(j, "artifact_verified", j.artifact.digest);
      }
      if (j.state === "packaged") {
        const receipt = await effect((c) => this.ports.deployment.stage(c, j.artifact!)); j = this.save(j, "canary_started", receipt);
      }
      if (j.state === "canary") {
        const observed = await effect((c) => this.ports.deployment.observe(c, j.artifact!));
        if (!observed.passed) throw new EngineError("CANARY_FAILED");
        const receipt = await effect((c) => this.ports.deployment.activate(c, j.artifact!, j.previous!));
        j = this.save(j, "canary_passed", receipt);
      }
      return j;
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "STORE_FAILED") throw err;
      const latest = this.inspect(id);
      if (latest.state === "cancelled" || err.code === "JOB_CONFLICT") return latest;
      latest.error = { code: err.code ?? "PROVIDER_FAILED", message: err.message };
      latest.state = "failed"; return this.save(latest, "job_failed", digest(JSON.stringify(latest.error)), false);
    } finally { if (timer) clearTimeout(timer); this.running.delete(id); releaseLease?.(); }
  }
  async monitor(id: string): Promise<Job> {
    let j = this.inspect(id);
    if (j.state !== "active" && j.state !== "suspended") throw new EngineError("INVALID_TRANSITION");
    const c: Context = { key: `${id}:restore`, project: j.intent.project, signal: AbortSignal.timeout(10_000) };
    if (j.state === "active") {
      const result = await this.ports.deployment.observe(c, j.artifact!);
      if (result.passed) return j;
      j = this.save(j, "suspend", result.receipt);
    }
    if (!j.previous || !await this.ports.artifacts.verify(c, j.previous)) throw new EngineError("NO_PRIOR_RELEASE");
    const receipt = await this.ports.deployment.restore(c, j.previous, j.artifact!);
    const updated = copy(j); updated.state = advanceChange({ state: "suspended", event: "restore_previous", prior_verified: true }).state;
    return this.save(updated, "restore_previous", receipt, false);
  }
}
