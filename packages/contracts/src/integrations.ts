/**
 * ORG-08 / ORG-09: each workspace's own model provider and its own message (email) service.
 *
 * A workspace administrator (settings.manage) chooses the provider, the models and enters the key on
 * Settings → Admin; Q-Kuber seals the key with the workspace's data key, never shows it back (only that
 * one is set and its last four characters), never puts it in an event, a log or the audit trail, and
 * uses it only for that workspace's own calls. The deployment's own environment key is a platform
 * fallback the operator switches on explicitly (KUBER_LLM_PLATFORM_FALLBACK / KUBER_MAIL_PLATFORM_FALLBACK).
 *
 * This file holds what the web app, the core and the iOS client share: the provider catalogues, the
 * input schemas and the endpoint rules (no private, loopback or cloud-metadata hosts, https only),
 * which stop an administrator's setting from sending a key or book data to an internal address.
 */
import { z } from "zod";

// ------------------------------------------------------------------------------------------ model providers
export type LlmFamily = "anthropic" | "openai-compatible" | "ollama";
export interface LlmProviderInfo {
  id: string;
  label: string;
  /** How the core checks a key without spending tokens (a models listing). */
  family: LlmFamily;
  /** The model-string prefix the agent middleware (LiteLLM) uses for this provider. */
  litellm: string;
  /** The fixed API endpoint; null where the administrator gives one (baseUrl "required"). */
  endpoint: string | null;
  baseUrl: "none" | "required";
  needsKey: boolean;
  defaultModel: string;
  /** Model suggestions for the form (any model id the provider serves is accepted). Checked against each provider's
   *  models and deprecations pages on 27 Nov 2026: the latest generally available models, none deprecated. */
  models: string[];
  /** Scanning a bill or invoice (vision) runs on this provider today. */
  documents: boolean;
  /** Only when the operator allows private endpoints (self-hosted, on the deployment's own network). */
  privateOnly?: boolean;
  keyHint: string;
}

export const LLM_PROVIDERS: readonly LlmProviderInfo[] = [
  { id: "anthropic", label: "Anthropic (Claude)", family: "anthropic", litellm: "anthropic/", endpoint: "https://api.anthropic.com/v1", baseUrl: "none", needsKey: true,
    defaultModel: "claude-sonnet-5-5", models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-2"], documents: true, keyHint: "sk-ant-…" },
  { id: "openai", label: "OpenAI", family: "openai-compatible", litellm: "openai/", endpoint: "https://api.openai.com/v1", baseUrl: "none", needsKey: true,
    defaultModel: "gpt-6.2-sol", models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6-luna"], documents: false, keyHint: "sk-…" },
  { id: "google", label: "Google Gemini", family: "openai-compatible", litellm: "gemini/", endpoint: "https://generativelanguage.googleapis.com/v1beta/openai", baseUrl: "none", needsKey: true,
    defaultModel: "gemini-3.8-flash", models: ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-4-argon"], documents: false, keyHint: "AIza…" },
  { id: "openrouter", label: "OpenRouter", family: "openai-compatible", litellm: "openrouter/", endpoint: "https://openrouter.ai/api/v1", baseUrl: "none", needsKey: true,
    defaultModel: "anthropic/claude-sonnet-5.5", models: ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5", "anthropic/claude-haiku-5.5"], documents: false, keyHint: "sk-or-…" },
  { id: "groq", label: "Groq", family: "openai-compatible", litellm: "groq/", endpoint: "https://api.groq.com/openai/v1", baseUrl: "none", needsKey: true,
    defaultModel: "openai/gpt-oss-120b", models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"], documents: false, keyHint: "gsk_…" },
  { id: "together", label: "Together AI", family: "openai-compatible", litellm: "together_ai/", endpoint: "https://api.together.ai/v1", baseUrl: "none", needsKey: true,
    defaultModel: "Qwen/Qwen3.5-9B", models: ["Qwen/Qwen3.5-9B", "Qwen/Qwen4-Max", "moonshotai/Kimi-K3.1-Pro", "deepseek-ai/DeepSeek-V4.1-Flash", "zai-org/GLM-5.3"], documents: false, keyHint: "" },
  { id: "mistral", label: "Mistral", family: "openai-compatible", litellm: "mistral/", endpoint: "https://api.mistral.ai/v1", baseUrl: "none", needsKey: true,
    defaultModel: "mistral-large-4-0", models: ["mistral-large-4-0", "mistral-small-2603"], documents: false, keyHint: "" },
  { id: "openai_compatible", label: "Other OpenAI-compatible service", family: "openai-compatible", litellm: "openai/", endpoint: null, baseUrl: "required", needsKey: false,
    defaultModel: "", models: [], documents: false, keyHint: "" },
  { id: "ollama", label: "Ollama (self-hosted)", family: "ollama", litellm: "ollama_chat/", endpoint: null, baseUrl: "required", needsKey: false,
    defaultModel: "llama3.1", models: [], documents: false, privateOnly: true, keyHint: "" },
];
export const llmProvider = (id: string) => LLM_PROVIDERS.find((p) => p.id === id);

export const ModelId = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/, "a model id: letters, digits and . _ : / @ -");
const Secret = z.string().trim().min(8, "that key looks too short").max(4096).regex(/^[\x21-\x7e]+$/, "a key has no spaces or special characters");

export const LlmSettingsInput = z.object({
  provider: z.string().refine((p) => !!llmProvider(p), "not a provider Q-Kuber supports"),
  model: ModelId,
  /** AGT-30: models for the small and large task tiers; empty uses `model`. */
  smallModel: ModelId.nullable().optional(),
  largeModel: ModelId.nullable().optional(),
  baseUrl: z.string().trim().max(512).nullable().optional(),
  /** A new key; leave out to keep the stored one (it is never sent back to be resubmitted). */
  apiKey: Secret.optional(),
}).strict();
export type LlmSettingsInput = z.infer<typeof LlmSettingsInput>;

// ------------------------------------------------------------------------------------------ message services
export interface MailProviderInfo { id: "msg91" | "smtp"; label: string; note: string }
export const MAIL_PROVIDERS: readonly MailProviderInfo[] = [
  { id: "msg91", label: "MSG91", note: "Template-based email over the MSG91 API. The sender must be on a domain verified in MSG91." },
  { id: "smtp", label: "SMTP", note: "Any mail server: STARTTLS on 587 or TLS on 465. Credentials never travel in the clear." },
];
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
export const MailAddress = z.string().trim().max(320).refine((s) => EMAIL.test(s), "an email address, e.g. no-reply@yourcompany.in");
const Hostname = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/, "a host name, e.g. smtp.yourcompany.in");

export const MailSettingsInput = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("msg91"),
    from: MailAddress,
    fromName: z.string().trim().max(80).nullable().optional(),
    templateId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "the MSG91 template id"),
    apiKey: Secret.optional(),
  }).strict(),
  z.object({
    provider: z.literal("smtp"),
    host: Hostname,
    port: z.number().int().min(1).max(65535),
    security: z.enum(["starttls", "tls"]),
    username: z.string().trim().max(320).nullable().optional(),
    from: MailAddress,
    fromName: z.string().trim().max(80).nullable().optional(),
    password: z.string().min(1).max(1024).optional(),
  }).strict(),
]);
export type MailSettingsInput = z.infer<typeof MailSettingsInput>;

// ------------------------------------------------------------------------------------------ one-time codes (OTP)
/**
 * The workspace's own OTP service (laksh, 15 November 2026: "the Communication API for OTP also need
 * to be included in the business config"): MSG91's OTP API sends a one-time code by SMS through a
 * DLT-approved template, as LENS does. Q-Kuber generates the code, keeps only its hash for the expiry
 * and gives up after a few wrong tries; MSG91 only delivers it.
 *
 * It is a verification channel (a mobile number really belongs to this person), never a way to sign
 * in: Q-Kuber signs people in with passkeys, which cannot be phished or SIM-swapped the way SMS codes can.
 */
export interface OtpProviderInfo { id: "msg91"; label: string; note: string }
export const OTP_PROVIDERS: readonly OtpProviderInfo[] = [
  { id: "msg91", label: "MSG91 (SMS OTP)", note: "MSG91's OTP API with a DLT-approved SMS template that has an ##OTP## variable. The same MSG91 auth key as email works." },
];
/** An Indian or international mobile number: digits with an optional +, 10 to 15 digits; 10 digits are taken as Indian (+91). */
export function normaliseMobile(raw: string): string | null {
  const d = raw.replace(/[\s\-().]/g, "");
  if (!/^\+?\d{10,15}$/.test(d)) return null;
  const digits = d.replace(/^\+/, "");
  return digits.length === 10 ? `91${digits}` : digits;
}
export const OtpSettingsInput = z.object({
  provider: z.literal("msg91"),
  templateId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "the MSG91 OTP template id"),
  codeLength: z.number().int().min(4).max(8).default(6),
  expiryMinutes: z.number().int().min(1).max(30).default(10),
  /** A new auth key; leave out to keep the stored one. */
  apiKey: Secret.optional(),
}).strict();
export type OtpSettingsInput = z.input<typeof OtpSettingsInput>;

// ------------------------------------------------------------------------------------------ mailbox connector
/**
 * The approved mailbox connector (parity plan, open work): a workspace administrator connects one
 * mailbox over IMAP (a dedicated alerts mailbox, or the finance inbox with an app password) and names
 * the senders whose mail Q-Kuber may read: the bank and UPI alert addresses. Q-Kuber opens the folder
 * read-only, searches only those senders, reads only messages newer than the last one it saw, never
 * marks, moves or deletes anything, reads nothing older than 7 days, and turns each message it understands into a provisional email
 * capture that a bank statement later confirms. Everything else in the mailbox is never fetched.
 */
export const MAILBOX_LIMITS = { senders: 25, perPoll: 50, lookbackDays: 7, textChars: 10_000 } as const;
/** "alerts@hdfcbank.net" (that address) or "@hdfcbank.net" (anyone at that domain, not its subdomains). */
const SENDER = /^(?:[^\s@<>()[\]\\,;:"]{1,64})?@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
export const MailboxSender = z.string().trim().toLowerCase().max(320).refine((s) => SENDER.test(s), "a sender address (alerts@yourbank.com) or a domain (@yourbank.com)");
export const MailboxFolder = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f*%]+$/, "a folder name, e.g. INBOX or Bank alerts");

export const MailboxSettingsInput = z.object({
  provider: z.literal("imap"),
  host: Hostname,
  port: z.number().int().min(1).max(65535),
  security: z.enum(["tls", "starttls"]),
  username: z.string().trim().min(1).max(320),
  /** An app password; leave out to keep the stored one. */
  password: z.string().min(1).max(1024).optional(),
  folder: MailboxFolder,
  /** The book the captures go to; the approving administrator must be able to capture into it. */
  bookId: z.string().trim().min(1).max(64),
  senders: z.array(MailboxSender).min(1, "name at least one sender, e.g. your bank's alert address").max(MAILBOX_LIMITS.senders),
  /** Paused keeps the settings but reads nothing. */
  enabled: z.boolean(),
}).strict();
export type MailboxSettingsInput = z.infer<typeof MailboxSettingsInput>;

/** True when `from` (a bare address) is on the allow-list: an exact address, or an address at a listed domain. */
export function senderAllowed(from: string | null | undefined, senders: readonly string[]): boolean {
  const a = (from ?? "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at < 1 || at === a.length - 1) return false;
  const domain = a.slice(at);
  return senders.some((s) => (s.startsWith("@") ? s === domain : s === a));
}

// ------------------------------------------------------------------------------------------ views (never a secret)
export interface IntegrationTest { at: string; ok: boolean; detail: string }
export interface IntegrationView<C> {
  provider: string;
  config: C;
  /** A key or password is stored (sealed). */
  hasSecret: boolean;
  /** "…a1b2": enough to tell which key it is, never the key. */
  secretHint: string | null;
  version: number;
  updatedBy: string;
  updatedAt: string;
  lastTest: IntegrationTest | null;
}
export interface LlmConfig { model: string; smallModel: string | null; largeModel: string | null; baseUrl: string | null }
export interface MailConfig { from: string; fromName: string | null; templateId?: string; host?: string; port?: number; security?: "starttls" | "tls"; username?: string | null }
export interface OtpConfig { templateId: string; codeLength: number; expiryMinutes: number }
export interface MailboxConfig { host: string; port: number; security: "tls" | "starttls"; username: string; folder: string; bookId: string; senders: string[]; enabled: boolean }
/** What the connector last did (never message text). */
export interface MailboxStatus { lastRunAt: string | null; ok: boolean | null; detail: string | null; captured: number; skipped: number; duplicates: number; totalCaptured: number }

/** Which service a workspace's calls actually use right now. */
export type EffectiveSource = "workspace" | "platform" | "none";

/**
 * Whether the agent really answers with a model right now, and if not, the one thing to fix.
 *   ready             the agent, classification and scanning (where switched on) use the model
 *   no_provider       no provider saved (and no platform model)
 *   check_failed      the last connection check failed: the key or model is wrong
 *   needs_approval    no processing approval for this workspace (Settings → Admin, AI & document understanding)
 *   deployment_off    the operator switched workspace providers off (KUBER_LLM_TENANT_PROVIDERS=off)
 *   no_runtime        this deployment has no agent middleware, and the provider cannot be called directly here
 */
export type LlmReadinessCode = "ready" | "no_provider" | "check_failed" | "needs_approval" | "deployment_off" | "no_runtime";
export interface LlmReadiness { code: LlmReadinessCode; ready: boolean; message: string }
export interface IntegrationsView {
  llm: IntegrationView<LlmConfig> | null;
  mail: IntegrationView<MailConfig> | null;
  /** The approved mailbox connector, with who approved it (captures are made as that person). */
  mailbox?: (IntegrationView<MailboxConfig> & { status: MailboxStatus }) | null;
  /** The workspace's OTP (SMS one-time code) service. */
  otp?: IntegrationView<OtpConfig> | null;
  effective: { llm: EffectiveSource; mail: EffectiveSource; otp?: EffectiveSource };
  /** Whether the model is really in use, and if not why (the "In use now" line alone cannot say). */
  llmReadiness?: LlmReadiness;
  /** What the platform operator allows (shown so the administrator knows what happens without their own). */
  platform: { llmFallback: boolean; mailFallback: boolean; llmAvailable: boolean; mailAvailable: boolean; privateEndpoints: boolean;
    /** The workspace still has the earlier Anthropic-only key (Settings → Admin before ORG-08); it is used until a provider is saved. */
    legacyAnthropicKey?: boolean };
}

export const secretHint = (s: string) => (s.length >= 12 ? `…${s.slice(-4)}` : "…");

// ------------------------------------------------------------------------------------------ endpoint rules
const METADATA = new Set(["169.254.169.254", "169.254.170.2", "fd00:ec2::254", "metadata.google.internal", "metadata"]);

/** True for loopback, private, link-local, CGNAT, unique-local and unspecified addresses or names. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !h.includes(":")) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    if (h.startsWith("::ffff:")) return isPrivateHost(h.slice(7));
    return /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  return false;
}
export const isMetadataHost = (hostname: string) => METADATA.has(hostname.toLowerCase().replace(/^\[|\]$/g, ""));

/**
 * The endpoint a workspace's model calls go to, or the reason it is refused. A fixed-endpoint
 * provider takes no base URL at all; "Other OpenAI-compatible" needs a public https URL; Ollama
 * (self-hosted) is allowed only when the operator allows private endpoints. Cloud metadata
 * addresses are refused for everyone.
 */
export function checkLlmEndpoint(providerId: string, baseUrl: string | null | undefined, o: { allowPrivate: boolean }): { ok: true; url: string } | { ok: false; reason: string } {
  const p = llmProvider(providerId);
  if (!p) return { ok: false, reason: "not a provider Q-Kuber supports" };
  const raw = (baseUrl ?? "").trim();
  if (p.baseUrl === "none") return raw && raw.replace(/\/+$/, "") !== p.endpoint ? { ok: false, reason: `${p.label} has a fixed address; leave the base URL empty` } : { ok: true, url: p.endpoint! };
  if (p.privateOnly && !o.allowPrivate) return { ok: false, reason: `${p.label} runs on your own network, which this Q-Kuber server does not allow (the operator sets KUBER_INTEGRATIONS_ALLOW_PRIVATE=true)` };
  if (!raw) return { ok: false, reason: "enter the service's base URL, e.g. https://llm.yourcompany.in/v1" };
  return checkUrl(raw, { allowPrivate: o.allowPrivate && !!p.privateOnly, allowHttp: o.allowPrivate && !!p.privateOnly });
}

export function checkUrl(raw: string, o: { allowPrivate: boolean; allowHttp: boolean }): { ok: true; url: string } | { ok: false; reason: string } {
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, reason: "that is not a URL" }; }
  if (u.username || u.password) return { ok: false, reason: "put credentials in the key field, not in the URL" };
  if (u.search || u.hash) return { ok: false, reason: "the base URL takes no query or fragment" };
  if (u.protocol !== "https:" && !(o.allowHttp && u.protocol === "http:")) return { ok: false, reason: "the address must use https" };
  if (isMetadataHost(u.hostname)) return { ok: false, reason: "that address is a cloud metadata service" };
  if (!o.allowPrivate && isPrivateHost(u.hostname)) return { ok: false, reason: "that address is private or local; use the service's public address" };
  return { ok: true, url: u.toString().replace(/\/+$/, "") };
}

/** SMTP hosts follow the same rule: no private or metadata hosts unless the operator allows private endpoints. */
export function checkSmtpHost(host: string, o: { allowPrivate: boolean }): string | null {
  if (isMetadataHost(host)) return "that host is a cloud metadata service";
  if (!o.allowPrivate && isPrivateHost(host)) return "that mail server is private or local; use its public name";
  return null;
}

/**
 * The workspace's key store (Settings → Admin → Keys): named secrets, one place for every
 * service key the workspace's features use. Values are write-only; the view shows a hint only.
 */
export const TENANT_KEY_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
export const TENANT_KEY_MAX_LENGTH = 8192;
/** Names Q-Kuber's own features look up. Any other name may be stored for development use. */
export const KNOWN_TENANT_KEYS: readonly { name: string; label: string; usedBy: string }[] = [
  { name: "ANTHROPIC_API_KEY", label: "Anthropic (Claude)", usedBy: "Model provider when set to Anthropic" },
  { name: "OPENAI_API_KEY", label: "OpenAI", usedBy: "Model provider when set to OpenAI; voice for non-Indian languages" },
  { name: "GEMINI_API_KEY", label: "Google Gemini", usedBy: "Model provider when set to Google" },
  { name: "SARVAM_API_KEY", label: "Sarvam AI", usedBy: "Voice for Indian languages" },
];
export interface TenantKeyView { name: string; hint: string; version: number; updatedBy: string; updatedAt: string; known: boolean }
/** The key-store name a model provider's key is looked up under when its own form holds none. */
export function providerKeyName(provider: string): string | null {
  return ({ anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", google: "GEMINI_API_KEY" } as Record<string, string>)[provider] ?? null;
}

/** Names people commonly write for a key, mapped to the name Q-Kuber looks up. */
const KEY_ALIASES: Record<string, string> = { CLAUDE_API_KEY: "ANTHROPIC_API_KEY", ANTHROPIC_KEY: "ANTHROPIC_API_KEY", GOOGLE_GEMINI_API_KEY: "GEMINI_API_KEY", SARVAM_AI_API_KEY: "SARVAM_API_KEY" };

/** A heading or variable name as a key-store name: "Claude API Key" → ANTHROPIC_API_KEY. Null when nothing usable is left. */
export function keyNameFrom(label: string): string | null {
  const slug = label.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^[0-9_]+/, "").slice(0, 64);
  const name = KEY_ALIASES[slug] ?? slug;
  return TENANT_KEY_NAME.test(name) ? name : null;
}

/**
 * Keys from a text file, read in the browser for import: Markdown headings each followed by the value
 * on its first non-empty line ("# Sarvam API Key" then the key), or NAME=value lines (.env style).
 * Later entries with the same name win. Values are returned to the caller only.
 */
export function parseKeyFile(text: string): { name: string; value: string }[] {
  const out = new Map<string, string>();
  let heading: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("<!--")) continue;
    const h = /^#{1,6}\s+(.+)$/.exec(line);
    if (h) { heading = keyNameFrom(h[1]!); continue; }
    const env = /^(?:export\s+)?([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (env && !heading) {
      const name = keyNameFrom(env[1]!), value = env[2]!.replace(/^["'`]|["'`]$/g, "").trim();
      if (name && value) out.set(name, value);
      continue;
    }
    if (heading) {
      const value = line.replace(/^[-*]\s+/, "").replace(/^`+|`+$/g, "").trim();
      if (value && value.length <= TENANT_KEY_MAX_LENGTH) out.set(heading, value);
      heading = null;
    }
  }
  return [...out].map(([name, value]) => ({ name, value }));
}
