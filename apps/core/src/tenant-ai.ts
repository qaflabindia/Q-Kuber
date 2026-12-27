/**
 * ORG-08: every model call a workspace makes runs on that workspace's own provider and key.
 *
 *   resolveTenantLlm   the workspace's provider (Settings → Admin), or its earlier Anthropic-only key
 *   TenantModels       per workspace: the copilot/agent reasoner, the statement-line classifier and the
 *                      document extractor; the platform's environment-configured model only when the
 *                      operator switched the platform fallback on (KUBER_LLM_PLATFORM_FALLBACK=on)
 *   probeLlm           checks a key and model by listing the provider's models: no tokens are spent and
 *                      no book data is sent; the answer is Q-Kuber's own short message, never the body
 *
 * A workspace's provider is used only with that workspace's own processing approval (TAGOF Domain 12,
 * Settings → Admin) — its key, its contract with the provider, its data location. That approval is
 * the processing record for its calls: it travels in the signed request body to the agent middleware,
 * which accepts it for a call on the workspace's own provider. The operator's own record
 * (KUBER_LLM_PROCESSING_APPROVED) governs only the platform's model. Before 15 November 2026 the
 * operator's record was required as well, so a workspace's key silently did nothing on a deployment
 * without it (laksh: "I have configured the key, but it is not recognising"); an operator who wants
 * no workspace model calls at all sets KUBER_LLM_TENANT_PROVIDERS=off. With no middleware
 * (development) the core calls Anthropic directly, never in production.
 *
 * Why the platform fallback is off by default: a shared platform key bills one workspace's usage to
 * the operator and sends its books under the operator's processing terms instead of its own. An
 * operator may switch it on for trial workspaces or a single-company deployment.
 */
import type { ResolvedLlm } from "@kuber/identity";
import type { DocumentExtractor, LlmClassifier } from "@kuber/agent";
import { llmProvider, type LlmReadiness } from "@kuber/contracts/integrations";
import type { Identity } from "@kuber/identity";
import { AnthropicProvider } from "./copilot/provider.ts";
import { llmReasoner, type Reasoner } from "./copilot/reasoner-types.ts";
import type { MiddlewareReasoner, ProviderEnvelope } from "./copilot/reasoner.ts";
import { bridgeReasoner } from "./copilot/reasoner-bridge.ts";
import { AnthropicClassifier, OpenAICompatibleClassifier } from "./llm-classifier.ts";
import { AnthropicDocumentExtractor, DEFAULT_LLM_MODEL } from "./document-extractor.ts";

export interface PlatformAiPolicy {
  /** The deployment's own model may serve a workspace that has none of its own. Default off. */
  llmFallback: boolean;
  /** The deployment's own mail service may send a workspace's mail when it has none of its own. Default on (see tenant-mail.ts). */
  mailFallback: boolean;
  /** Workspaces may use their own model provider (default on; KUBER_LLM_TENANT_PROVIDERS=off forbids all workspace model calls). */
  tenantProviders?: boolean;
}
export function platformPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): PlatformAiPolicy {
  return { llmFallback: env.KUBER_LLM_PLATFORM_FALLBACK === "on", mailFallback: env.KUBER_MAIL_PLATFORM_FALLBACK !== "off", tenantProviders: env.KUBER_LLM_TENANT_PROVIDERS !== "off" };
}

/** The workspace's processing approval as a processing record (<approver>:<YYYY-MM-DD>:<location>), the same shape as the operator's. */
export function approvalRecord(a: { by: string; at: string; location: string }): string {
  // An approval may name several places ("us,in": the model and English speech in the US, Indian-language
  // speech in India). The model runs under the first; the middleware's record holds one location.
  const first = a.location.split(",")[0]!.trim();
  return `${a.by}:${a.at.slice(0, 10)}:${first}`;
}

/** The workspace's own provider, or its earlier Anthropic-only key (Settings → Admin before ORG-08); null when it has neither. */
export async function resolveTenantLlm(cell: { identity: Identity }, tenant: string): Promise<ResolvedLlm | null> {
  const own = await cell.identity.integrations.resolveLlm(tenant);
  if (own) return own;
  const legacy = await cell.identity.resolveAdminSecrets(tenant);
  if (!legacy) return null;
  return { provider: "anthropic", model: legacy.model ?? DEFAULT_LLM_MODEL, smallModel: null, largeModel: null, baseUrl: llmProvider("anthropic")!.endpoint!, apiKey: legacy.apiKey, version: 0 };
}

/** LiteLLM model strings and endpoint for the middleware. */
export function providerEnvelope(r: ResolvedLlm): ProviderEnvelope {
  const p = llmProvider(r.provider)!;
  const m = (id: string | null) => (id ? `${p.litellm}${id}` : null);
  // LiteLLM's ollama client takes the server root, not its /v1 OpenAI path.
  const base = p.baseUrl === "required" ? (p.family === "ollama" ? r.baseUrl.replace(/\/v1$/, "") : r.baseUrl) : null;
  return { model: m(r.model)!, api_key: r.apiKey, api_base: base, small_model: m(r.smallModel), large_model: m(r.largeModel) };
}

export class TenantModels {
  private cache = new Map<string, { at: string; reasoner: Reasoner | null; classifier?: LlmClassifier | undefined; extractor?: DocumentExtractor | undefined }>();
  constructor(private cell: { identity: Identity }, private o: {
    /** The agent middleware client (no provider): workspace providers are sent through it. */
    middleware: MiddlewareReasoner | null;
    /** The platform's own reasoner (env-configured), used only when `policy.llmFallback`. */
    platform: Reasoner | null;
    policy: PlatformAiPolicy;
    production?: boolean;
  }) {}

  private get tenantProviders() { return this.o.policy.tenantProviders !== false; }

  /** The workspace's provider when it has one AND has approved processing (and the operator allows workspace providers); null otherwise. */
  private async own(tenant: string) {
    const r = await resolveTenantLlm(this.cell, tenant);
    if (!r) return { r: null, approved: false, record: null };
    const s = await this.cell.identity.adminSettings(tenant);
    const record = s.processingApproval ? approvalRecord(s.processingApproval) : null;
    return { r, approved: !!record && this.tenantProviders, record, settings: s };
  }

  private entry(tenant: string, r: ResolvedLlm, record: string, tokensPerDay: number | null = null) {
    const at = `${r.provider}:${r.version}:${r.model}:${r.smallModel}:${r.largeModel}:${r.baseUrl}:${r.apiKey?.slice(-6)}:${record}:${tokensPerDay}`;
    let e = this.cache.get(tenant);
    if (!e || e.at !== at) { e = { at, reasoner: null }; this.cache.set(tenant, e); e.reasoner = this.buildReasoner(r, record, tokensPerDay); }
    return e;
  }

  /** No middleware: development only, and only Anthropic (the direct tool-use client). */
  private direct(r: ResolvedLlm) {
    const production = this.o.production ?? process.env.NODE_ENV === "production";
    return !production && r.provider === "anthropic" && !!r.apiKey;
  }

  private buildReasoner(r: ResolvedLlm, record: string, tokensPerDay: number | null = null): Reasoner | null {
    if (this.o.middleware) return bridgeReasoner(this.o.middleware.withProvider({ ...providerEnvelope(r), processing: record, ...(tokensPerDay ? { tokens_per_day: tokensPerDay } : {}) }));
    if (this.direct(r)) return llmReasoner(new AnthropicProvider(r.apiKey!, r.model, 2048, { small: r.smallModel, large: r.largeModel }));
    return null;
  }

  /** The reasoner for this workspace's copilot and agent turns, or null (rules only). */
  async reasonerFor(tenant: string): Promise<Reasoner | null> {
    const { r, approved, record, settings } = await this.own(tenant);
    if (r) return approved && record ? this.entry(tenant, r, record, settings?.agentTokensPerDay ?? null).reasoner : null;
    return this.o.policy.llmFallback ? this.o.platform : null;
  }

  /**
   * AGT-33: the middleware client an optimise run uses for this workspace: its own provider (under its own
   * processing approval) when it has one, else the platform's model when the platform fallback is on; null otherwise.
   */
  async middlewareFor(tenant: string): Promise<MiddlewareReasoner | null> {
    if (!this.o.middleware) return null;
    const { r, approved, record, settings } = await this.own(tenant);
    if (r) return approved && record ? this.o.middleware.withProvider({ ...providerEnvelope(r), processing: record, ...(settings?.agentTokensPerDay ? { tokens_per_day: settings.agentTokensPerDay } : {}) }) : null;
    return this.o.policy.llmFallback && this.o.platform ? this.o.middleware : null;
  }

  /** Statement-line classification on the workspace's own provider (any provider), when switched on and approved. */
  async classifierFor(tenant: string): Promise<LlmClassifier | undefined> {
    const { r, approved, record, settings } = await this.own(tenant);
    if (!r || !approved || !record || !settings?.llmClassifyEnabled) return undefined;
    const e = this.entry(tenant, r, record, settings?.agentTokensPerDay ?? null);
    if (!("classifier" in e)) {
      const p = llmProvider(r.provider)!;
      e.classifier = p.family === "anthropic" ? (r.apiKey ? new AnthropicClassifier(r.apiKey, r.model) : undefined)
        : new OpenAICompatibleClassifier({ baseUrl: p.family === "ollama" ? `${r.baseUrl.replace(/\/v1$/, "")}/v1` : r.baseUrl, apiKey: r.apiKey, model: r.model, label: p.id });
    }
    return e.classifier;
  }

  /** Document scanning (vision) on the workspace's own provider: Anthropic today. */
  async extractorFor(tenant: string): Promise<DocumentExtractor | undefined> {
    const { r, approved, record, settings } = await this.own(tenant);
    if (!r || !approved || !record || !settings?.llmDocumentsEnabled || !llmProvider(r.provider)?.documents || !r.apiKey) return undefined;
    const e = this.entry(tenant, r, record, settings?.agentTokensPerDay ?? null);
    if (!("extractor" in e)) e.extractor = new AnthropicDocumentExtractor(r.apiKey, r.model);
    return e.extractor;
  }

  /** Which model service this workspace's calls use right now. */
  async effective(tenant: string): Promise<"workspace" | "platform" | "none"> {
    const { r } = await this.own(tenant);
    return r ? "workspace" : this.o.policy.llmFallback && this.o.platform ? "platform" : "none";
  }
  get platformAvailable() { return !!this.o.platform; }

  /**
   * Whether the agent really answers with a model now, and if not the one thing to fix, in the order
   * an administrator meets them. "In use now: this workspace's provider" alone said nothing about the
   * approval, the deployment or a failed check.
   */
  async readiness(tenant: string, lastTest?: { ok: boolean } | null): Promise<LlmReadiness> {
    const { r, record } = await this.own(tenant);
    const out = (code: LlmReadiness["code"], message: string): LlmReadiness => ({ code, ready: code === "ready", message });
    if (!r) {
      if (this.o.policy.llmFallback && this.o.platform) return out("ready", "The agent uses the platform's model until this workspace saves a provider of its own.");
      return out("no_provider", "Not in use: no model provider is saved, so Q-Kuber answers with its built-in rules. Save a provider and key to switch the agent on.");
    }
    const label = llmProvider(r.provider)?.label ?? r.provider;
    if (!this.tenantProviders) return out("deployment_off", "Not in use: this Q-Kuber server does not allow workspace model providers (its operator set KUBER_LLM_TENANT_PROVIDERS=off).");
    if (lastTest && !lastTest.ok) return out("check_failed", `Not in use: the last connection check to ${label} failed. Fix the key or model and check again.`);
    if (!record) return out("needs_approval", `Saved, but not in use yet: approve sending book data to ${label} under AI & document understanding (processing approval), then the agent switches on.`);
    if (!this.o.middleware && !this.direct(r)) return out("no_runtime", `Saved and approved, but this Q-Kuber server has no agent middleware to call ${label} through (AGENT_MW_URL), so the agent still answers with rules.`);
    return out("ready", `In use: the agent${r.model ? ` answers with ${label} (${r.model})` : ` uses ${label}`}${lastTest?.ok ? "" : ". Check the connection once to confirm the key"}.`);
  }
}

// ------------------------------------------------------------------------------------------ connection check
const short = (s: string) => s.replace(/\s+/g, " ").slice(0, 200);

/**
 * Check a key and model without spending tokens: list the provider's models (Anthropic: the one
 * model). Q-Kuber's own message comes back, never the provider's body (it could echo the key).
 */
export async function probeLlm(r: Pick<ResolvedLlm, "provider" | "model" | "baseUrl" | "apiKey">, f: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  const p = llmProvider(r.provider);
  if (!p) return { ok: false, detail: "not a provider Q-Kuber supports" };
  try {
    if (p.family === "anthropic") {
      const res = await f(`${r.baseUrl}/models/${encodeURIComponent(r.model)}`, { headers: { "x-api-key": r.apiKey ?? "", "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return { ok: true, detail: `Connected to ${p.label}; model ${r.model} is available.` };
      return { ok: false, detail: statusMessage(p.label, res.status, r.model) };
    }
    const url = p.family === "ollama" ? `${r.baseUrl.replace(/\/v1$/, "")}/api/tags` : `${r.baseUrl}/models`;
    const res = await f(url, { headers: r.apiKey ? { authorization: `Bearer ${r.apiKey}` } : {}, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, detail: statusMessage(p.label, res.status, r.model) };
    const body = await res.json().catch(() => null) as { data?: { id?: string }[]; models?: { name?: string; model?: string }[] } | null;
    const ids = [...(body?.data ?? []).map((m) => m.id), ...(body?.models ?? []).flatMap((m) => [m.name, m.model])].filter((x): x is string => !!x)
      .map((id) => id.replace(/^models\//, ""));
    if (!ids.length) return { ok: true, detail: `Connected to ${p.label}. It did not list its models, so check that ${r.model} is right.` };
    const has = ids.includes(r.model) || (p.family === "ollama" && ids.some((id) => id.split(":")[0] === r.model));
    return has ? { ok: true, detail: `Connected to ${p.label}; model ${r.model} is available.` }
      : { ok: false, detail: `Connected to ${p.label}, but it does not offer the model ${r.model}. Check the model name.` };
  } catch (e) {
    const name = e instanceof Error ? (e.name === "TimeoutError" ? "timed out" : (e as NodeJS.ErrnoException).cause ? "could not be reached" : e.name) : "failed";
    return { ok: false, detail: short(`${p.label} ${name}.`) };
  }
}

function statusMessage(label: string, status: number, model: string): string {
  if (status === 401 || status === 403) return `${label} refused the key (HTTP ${status}). Check that it is current and has access.`;
  if (status === 404) return `${label} does not know the model ${model} (HTTP 404). Check the model name.`;
  if (status === 429) return `${label} is rate limiting or out of credit (HTTP 429).`;
  return `${label} answered HTTP ${status}.`;
}
