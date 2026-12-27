/**
 * ORG-08 / ORG-09: the workspace's own model provider (`llm`) and message service (`mail`).
 *
 *   identity.integrations   one row per workspace and kind. `config` (model names, endpoint, sender,
 *                           SMTP host) and `secret` (API key or SMTP password) are each sealed with the
 *                           workspace's data key, bound to the tenant and kind; `secret_hint` keeps the
 *                           last four characters so an administrator can tell which key is stored.
 *
 * Norms: settings.manage (checked by the caller) plus a fresh passkey step-up for any change, so a
 * stolen session alone cannot point the workspace's data or reset links at another service; the
 * secret is write-only (no read path returns it; `resolve` is for the core's own clients and is never
 * routed over HTTP); every change and every connection check is an event in the tenant's identity
 * stream (IntegrationChanged, IntegrationTested) carrying the provider and the non-secret settings,
 * never the key; versioned writes (expectedVersion) so two administrators cannot silently overwrite
 * each other; removal overwrites the sealed values (the application role cannot delete rows).
 */
import type { TransactionSql } from "postgres";
import type { EventStore, Migration, NewEvent } from "@kuber/eventstore";
import { STEP_UP_MAX_AGE_MS, stepUpFresh } from "@kuber/auth";
import { LlmSettingsInput, MailSettingsInput, MailboxSettingsInput, OtpSettingsInput, checkLlmEndpoint, checkSmtpHost, llmProvider, providerKeyName, secretHint,
  type IntegrationTest, type IntegrationView, type LlmConfig, type MailConfig, type MailboxConfig, type OtpConfig } from "@kuber/contracts/integrations";
import { rlsForTables } from "./fin-migrations.ts";

export const INTEGRATION_MIGRATIONS: Migration[] = [{
  id: "identity-017-integrations",
  sql: `
CREATE TABLE identity.integrations (
  tenant_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('llm', 'mail')),
  provider TEXT, config TEXT, secret TEXT, secret_hint TEXT,
  version INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ,
  last_test_at TIMESTAMPTZ, last_test_ok BOOLEAN, last_test_detail TEXT,
  PRIMARY KEY (tenant_id, kind));` + rlsForTables("identity", ["integrations"]),
}, {
  // The approved mailbox connector is a third kind: IMAP settings and sender allow-list sealed, the app password write-only.
  id: "identity-018-mailbox-connector",
  sql: `ALTER TABLE identity.integrations DROP CONSTRAINT integrations_kind_check;
ALTER TABLE identity.integrations ADD CONSTRAINT integrations_kind_check CHECK (kind IN ('llm', 'mail', 'mailbox'));`,
}, {
  // The workspace's OTP service (SMS one-time codes through MSG91): template and code rules sealed, the auth key write-only.
  id: "identity-019-otp-service",
  sql: `ALTER TABLE identity.integrations DROP CONSTRAINT integrations_kind_check;
ALTER TABLE identity.integrations ADD CONSTRAINT integrations_kind_check CHECK (kind IN ('llm', 'mail', 'mailbox', 'otp'));`,
}];

export type IntegrationKind = "llm" | "mail" | "mailbox" | "otp";
/** Contexts the sealed values are bound to (see SEALED_COLUMNS in the core). */
export const integrationConfigCtx = (tenant: string, kind: string) => `identity.integrations.config|${tenant}|${kind}`;
export const integrationSecretCtx = (tenant: string, kind: string) => `identity.integrations.secret|${tenant}|${kind}`;

export interface IntegrationsHost {
  now(): number;
  error(code: string, message: string, status?: number): Error;
  lockTenant(tx: TransactionSql, tenant: string): Promise<void>;
  audit(tx: TransactionSql, tenant: string, by: string, events: NewEvent[]): Promise<void>;
}

/** What the core's clients get: the settings and the opened secret. Never sent over HTTP. */
export interface ResolvedLlm { provider: string; model: string; smallModel: string | null; largeModel: string | null; baseUrl: string; apiKey: string | null; version: number }
export type ResolvedMail =
  | { provider: "msg91"; from: string; fromName: string | null; templateId: string; apiKey: string; version: number }
  | { provider: "smtp"; host: string; port: number; security: "starttls" | "tls"; username: string | null; password: string | null; from: string; fromName: string | null; version: number };
/** The mailbox connector with its app password opened, and the administrator who approved it (captures are made as them). */
export interface ResolvedMailbox extends MailboxConfig { provider: "imap"; password: string; approvedBy: string; version: number }
/** The OTP service with its auth key opened. */
export interface ResolvedOtp extends OtpConfig { provider: "msg91"; apiKey: string; version: number }

interface Row { provider: string | null; config: string | null; secret: string | null; secret_hint: string | null; version: number; updated_by: string; updated_at: Date;
  removed_at: Date | null; last_test_at: Date | null; last_test_ok: boolean | null; last_test_detail: string | null }

export class Integrations {
  constructor(private readonly store: EventStore, private readonly host: IntegrationsHost,
              /** Operator policy: may a workspace point at a private or local endpoint (self-hosted Ollama, a LAN mail relay)? */
              private readonly opts: { allowPrivate: () => boolean;
                /** The workspace's key store (Settings → Admin → Keys): a provider's key when its own form holds none. */
                storedKey?: (tenant: string, name: string) => Promise<string | null> }) {}

  private async storedProviderKey(tenant: string, provider: string): Promise<string | null> {
    const name = providerKeyName(provider);
    return name && this.opts.storedKey ? this.opts.storedKey(tenant, name) : null;
  }

  private async row(tx: TransactionSql, tenant: string, kind: IntegrationKind): Promise<Row | undefined> {
    const [r] = await tx<Row[]>`SELECT provider, config, secret, secret_hint, version, updated_by, updated_at, removed_at, last_test_at, last_test_ok, last_test_detail
      FROM identity.integrations WHERE tenant_id = ${tenant} AND kind = ${kind}`;
    return r;
  }

  private view<C>(tenant: string, kind: IntegrationKind, r: Row | undefined, open: (s: string, ctx: string) => string): IntegrationView<C> | null {
    if (!r || r.removed_at || !r.provider || !r.config) return null;
    const lastTest: IntegrationTest | null = r.last_test_at ? { at: r.last_test_at.toISOString(), ok: !!r.last_test_ok, detail: r.last_test_detail ?? "" } : null;
    return { provider: r.provider, config: JSON.parse(open(r.config, integrationConfigCtx(tenant, kind))) as C, hasSecret: !!r.secret, secretHint: r.secret ? r.secret_hint : null,
      version: r.version, updatedBy: r.updated_by, updatedAt: r.updated_at.toISOString(), lastTest };
  }

  /** The public view of both: settings and whether a secret is stored, never the secret. */
  async get(tenant: string): Promise<{ llm: IntegrationView<LlmConfig> | null; mail: IntegrationView<MailConfig> | null; mailbox: IntegrationView<MailboxConfig> | null;
    otp: IntegrationView<OtpConfig> | null }> {
    // Rows first: a workspace name nobody created must not get data keys just because someone asked.
    const [llm, mail, mailbox, otp] = await this.store.tenantTx(tenant, async (tx) =>
      [await this.row(tx, tenant, "llm"), await this.row(tx, tenant, "mail"), await this.row(tx, tenant, "mailbox"), await this.row(tx, tenant, "otp")] as const);
    if (!llm?.config && !mail?.config && !mailbox?.config && !otp?.config) return { llm: null, mail: null, mailbox: null, otp: null };
    const keys = await this.store.keys(tenant);
    const open = (s: string, c: string) => keys.openText(s, c);
    return { llm: this.view<LlmConfig>(tenant, "llm", llm, open), mail: this.view<MailConfig>(tenant, "mail", mail, open),
      mailbox: this.view<MailboxConfig>(tenant, "mailbox", mailbox, open), otp: this.view<OtpConfig>(tenant, "otp", otp, open) };
  }

  private stepUp(principal: string, stepUpAt: number | undefined) {
    if (!stepUpFresh({ principal, su: stepUpAt }, this.host.now(), STEP_UP_MAX_AGE_MS))
      throw this.host.error("step_up_required", "confirm with your passkey first, then change the workspace's provider settings", 403);
  }

  private async write(tenant: string, by: string, kind: IntegrationKind, provider: string, config: Record<string, unknown>,
                      secret: { value: string } | { keep: true } | { clear: true }, expectedVersion: number | undefined) {
    const keys = await this.store.keys(tenant);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      const prev = await this.row(tx, tenant, kind);
      const live = prev && !prev.removed_at && prev.provider ? prev : undefined;
      if (expectedVersion !== undefined && expectedVersion !== (prev?.version ?? 0))
        throw this.host.error("version_conflict", "someone else changed these settings since you opened the page; reload and try again", 409);
      // A stored secret belongs to its provider: switching provider without a new key leaves none.
      const keep = "keep" in secret && live?.provider === provider ? live : undefined;
      const sealedSecret = "value" in secret ? keys.seal(secret.value, integrationSecretCtx(tenant, kind)) : keep?.secret ?? null;
      const hint = "value" in secret ? secretHint(secret.value) : keep?.secret_hint ?? null;
      const version = (prev?.version ?? 0) + 1;
      await tx`INSERT INTO identity.integrations (tenant_id, kind, provider, config, secret, secret_hint, version, updated_by)
        VALUES (${tenant}, ${kind}, ${provider}, ${keys.seal(JSON.stringify(config), integrationConfigCtx(tenant, kind))}, ${sealedSecret}, ${hint}, ${version}, ${by})
        ON CONFLICT (tenant_id, kind) DO UPDATE SET provider = EXCLUDED.provider, config = EXCLUDED.config, secret = EXCLUDED.secret, secret_hint = EXCLUDED.secret_hint,
          version = EXCLUDED.version, updated_by = EXCLUDED.updated_by, updated_at = now(), removed_at = NULL,
          last_test_at = NULL, last_test_ok = NULL, last_test_detail = NULL`;
      // The earlier Anthropic-only key (Settings → Admin before ORG-08) is superseded: it is cleared so one key is ever live.
      if (kind === "llm") await tx`UPDATE identity.settings SET anthropic_api_key = NULL WHERE tenant_id = ${tenant} AND anthropic_api_key IS NOT NULL`;
      const previous = live ? { provider: live.provider!, config: JSON.parse(keys.openText(live.config!, integrationConfigCtx(tenant, kind))) as Record<string, unknown> } : null;
      await this.host.audit(tx, tenant, by, [{ type: "IntegrationChanged", data: {
        kind, change: "set", provider, config, secretChanged: "value" in secret || (!!live?.secret && !keep), hasSecret: sealedSecret !== null, version, previous } }]);
    });
  }

  /** Set or change the workspace's model provider. `apiKey` left out keeps the stored key (same provider only). */
  async setLlm(tenant: string, by: string, raw: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const input = LlmSettingsInput.parse(raw);
    const p = llmProvider(input.provider)!;
    const endpoint = checkLlmEndpoint(p.id, input.baseUrl, { allowPrivate: this.opts.allowPrivate() });
    if (!endpoint.ok) throw this.host.error("bad_endpoint", endpoint.reason, 400);
    const current = (await this.get(tenant)).llm;
    if (p.needsKey && !input.apiKey && !(current?.provider === p.id && current.hasSecret) && !(await this.storedProviderKey(tenant, p.id)))
      throw this.host.error("key_required", `enter the ${p.label} API key, or add ${providerKeyName(p.id) ?? "it"} under Keys`, 400);
    const config: LlmConfig = { model: input.model, smallModel: input.smallModel || null, largeModel: input.largeModel || null, baseUrl: p.baseUrl === "required" ? endpoint.url : null };
    await this.write(tenant, by, "llm", p.id, { ...config }, input.apiKey ? { value: input.apiKey } : { keep: true }, i.expectedVersion);
    return this.get(tenant);
  }

  /** Set or change the workspace's message service. A key or password left out keeps the stored one (same provider only). */
  async setMail(tenant: string, by: string, raw: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const input = MailSettingsInput.parse(raw);
    const current = (await this.get(tenant)).mail;
    if (input.provider === "msg91") {
      if (!input.apiKey && !(current?.provider === "msg91" && current.hasSecret)) throw this.host.error("key_required", "enter the MSG91 auth key", 400);
      const config: MailConfig = { from: input.from, fromName: input.fromName || null, templateId: input.templateId };
      await this.write(tenant, by, "mail", "msg91", { ...config }, input.apiKey ? { value: input.apiKey } : { keep: true }, i.expectedVersion);
    } else {
      const bad = checkSmtpHost(input.host, { allowPrivate: this.opts.allowPrivate() });
      if (bad) throw this.host.error("bad_endpoint", bad, 400);
      const username = input.username || null;
      if (username && !input.password && !(current?.provider === "smtp" && current.hasSecret)) throw this.host.error("key_required", "enter the SMTP password", 400);
      const config: MailConfig = { from: input.from, fromName: input.fromName || null, host: input.host.toLowerCase(), port: input.port, security: input.security, username };
      await this.write(tenant, by, "mail", "smtp", { ...config }, input.password ? { value: input.password } : username ? { keep: true } : { clear: true }, i.expectedVersion);
    }
    return this.get(tenant);
  }

  /** Set or change the workspace's OTP service (SMS one-time codes). The auth key left out keeps the stored one. */
  async setOtp(tenant: string, by: string, raw: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const input = OtpSettingsInput.parse(raw);
    const current = (await this.get(tenant)).otp;
    if (!input.apiKey && !(current?.provider === input.provider && current.hasSecret)) throw this.host.error("key_required", "enter the MSG91 auth key", 400);
    const config: OtpConfig = { templateId: input.templateId, codeLength: input.codeLength, expiryMinutes: input.expiryMinutes };
    await this.write(tenant, by, "otp", input.provider, { ...config }, input.apiKey ? { value: input.apiKey } : { keep: true }, i.expectedVersion);
    return this.get(tenant);
  }

  /**
   * Approve (or change) the mailbox connector. The caller has checked settings.manage and that the
   * administrator can capture into `bookId`; captures are later made as this administrator, so a
   * connector stops working when its approver loses that permission. Changing the host, the account
   * or the folder needs the app password again, so a stored password never follows the mailbox to
   * another server or account.
   */
  async setMailbox(tenant: string, by: string, raw: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const input = MailboxSettingsInput.parse(raw);
    const bad = checkSmtpHost(input.host, { allowPrivate: this.opts.allowPrivate() });
    if (bad) throw this.host.error("bad_endpoint", bad.replace("mail server", "mailbox server"), 400);
    const host = input.host.toLowerCase();
    const current = (await this.get(tenant)).mailbox;
    const sameMailbox = !!current && current.config.host === host && current.config.username === input.username && current.config.port === input.port;
    if (!input.password && !(sameMailbox && current!.hasSecret)) throw this.host.error("key_required", "enter the mailbox's app password", 400);
    const config: MailboxConfig = { host, port: input.port, security: input.security, username: input.username, folder: input.folder, bookId: input.bookId,
      senders: [...new Set(input.senders)], enabled: input.enabled };
    await this.write(tenant, by, "mailbox", "imap", { ...config }, input.password ? { value: input.password } : sameMailbox ? { keep: true } : { clear: true }, i.expectedVersion);
    return this.get(tenant);
  }

  /** Remove the workspace's own setting: the sealed values are overwritten, the row is marked. */
  async remove(tenant: string, by: string, kind: IntegrationKind, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      const prev = await this.row(tx, tenant, kind);
      if (!prev || prev.removed_at) return;
      if (i.expectedVersion !== undefined && i.expectedVersion !== prev.version)
        throw this.host.error("version_conflict", "someone else changed these settings since you opened the page; reload and try again", 409);
      const keys = await this.store.keys(tenant);
      const previous = prev.provider && prev.config ? { provider: prev.provider, config: JSON.parse(keys.openText(prev.config, integrationConfigCtx(tenant, kind))) as Record<string, unknown> } : null;
      await tx`UPDATE identity.integrations SET provider = NULL, config = NULL, secret = NULL, secret_hint = NULL, removed_at = now(), updated_at = now(),
        updated_by = ${by}, version = version + 1, last_test_at = NULL, last_test_ok = NULL, last_test_detail = NULL WHERE tenant_id = ${tenant} AND kind = ${kind}`;
      await this.host.audit(tx, tenant, by, [{ type: "IntegrationChanged", data: {
        kind, change: "removed", provider: null, config: null, secretChanged: !!prev.secret, hasSecret: false, version: prev.version + 1, previous } }]);
    });
    return this.get(tenant);
  }

  /** Record the outcome of a connection check (the detail is Q-Kuber's own short message, never a response body). */
  async recordTest(tenant: string, by: string, kind: IntegrationKind, ok: boolean, detail: string) {
    const d = detail.slice(0, 300);
    await this.store.tenantTx(tenant, async (tx) => {
      const prev = await this.row(tx, tenant, kind);
      if (!prev || prev.removed_at || !prev.provider) return;
      await tx`UPDATE identity.integrations SET last_test_at = now(), last_test_ok = ${ok}, last_test_detail = ${d} WHERE tenant_id = ${tenant} AND kind = ${kind}`;
      await this.host.audit(tx, tenant, by, [{ type: "IntegrationTested", data: { kind, provider: prev.provider, ok, detail: d } }]);
    });
  }

  /** The core's own clients only (model calls, mail): the settings with the secret opened. Null when the workspace has none. */
  async resolveLlm(tenant: string): Promise<ResolvedLlm | null> {
    const r = await this.store.tenantTx(tenant, (tx) => this.row(tx, tenant, "llm"));
    if (!r || r.removed_at || !r.provider || !r.config) return null;
    const keys = await this.store.keys(tenant);
    const c = JSON.parse(keys.openText(r.config, integrationConfigCtx(tenant, "llm"))) as LlmConfig;
    const p = llmProvider(r.provider);
    if (!p) return null;
    return { provider: r.provider, model: c.model, smallModel: c.smallModel, largeModel: c.largeModel, baseUrl: c.baseUrl ?? p.endpoint!,
      apiKey: r.secret ? keys.openText(r.secret, integrationSecretCtx(tenant, "llm")) : await this.storedProviderKey(tenant, r.provider), version: r.version };
  }

  async resolveMailbox(tenant: string): Promise<ResolvedMailbox | null> {
    const r = await this.store.tenantTx(tenant, (tx) => this.row(tx, tenant, "mailbox"));
    if (!r || r.removed_at || r.provider !== "imap" || !r.config || !r.secret) return null;
    const keys = await this.store.keys(tenant);
    const c = JSON.parse(keys.openText(r.config, integrationConfigCtx(tenant, "mailbox"))) as MailboxConfig;
    return { ...c, provider: "imap", password: keys.openText(r.secret, integrationSecretCtx(tenant, "mailbox")), approvedBy: r.updated_by, version: r.version };
  }

  async resolveOtp(tenant: string): Promise<ResolvedOtp | null> {
    const r = await this.store.tenantTx(tenant, (tx) => this.row(tx, tenant, "otp"));
    if (!r || r.removed_at || r.provider !== "msg91" || !r.config || !r.secret) return null;
    const keys = await this.store.keys(tenant);
    const c = JSON.parse(keys.openText(r.config, integrationConfigCtx(tenant, "otp"))) as OtpConfig;
    return { ...c, provider: "msg91", apiKey: keys.openText(r.secret, integrationSecretCtx(tenant, "otp")), version: r.version };
  }

  async resolveMail(tenant: string): Promise<ResolvedMail | null> {
    const r = await this.store.tenantTx(tenant, (tx) => this.row(tx, tenant, "mail"));
    if (!r || r.removed_at || !r.provider || !r.config) return null;
    const keys = await this.store.keys(tenant);
    const c = JSON.parse(keys.openText(r.config, integrationConfigCtx(tenant, "mail"))) as MailConfig;
    const secret = r.secret ? keys.openText(r.secret, integrationSecretCtx(tenant, "mail")) : null;
    if (r.provider === "msg91") return secret ? { provider: "msg91", from: c.from, fromName: c.fromName, templateId: c.templateId!, apiKey: secret, version: r.version } : null;
    return { provider: "smtp", host: c.host!, port: c.port!, security: c.security!, username: c.username ?? null, password: secret, from: c.from, fromName: c.fromName, version: r.version };
  }
}
