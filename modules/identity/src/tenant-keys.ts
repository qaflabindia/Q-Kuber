/**
 * The workspace's key store: one place for every service key the workspace's features use
 * (Settings → Admin → Keys). Each key is a name/value pair kept per tenant.
 *
 *   identity.tenant_keys   one row per workspace and key name. `value` is sealed with the workspace's
 *                          data key, bound to the tenant and name; `hint` keeps the last four characters
 *                          so an administrator can tell which key is stored.
 *
 * Norms, as for the integrations: settings.manage (checked by the caller) plus a fresh passkey step-up
 * for any change; values are write-only (no read path returns one; `resolve` is for the core's own
 * clients and is never routed over HTTP); every change is a TenantKeyChanged event carrying the name
 * and hint, never the value; versioned writes; removal overwrites the sealed value.
 */
import type { TransactionSql } from "postgres";
import type { EventStore, Migration } from "@kuber/eventstore";
import { STEP_UP_MAX_AGE_MS, stepUpFresh } from "@kuber/auth";
import { KNOWN_TENANT_KEYS, TENANT_KEY_MAX_LENGTH, TENANT_KEY_NAME, secretHint, type TenantKeyView } from "@kuber/contracts/integrations";
import { rlsForTables } from "./fin-migrations.ts";
import type { IntegrationsHost } from "./integrations.ts";

export const TENANT_KEY_MIGRATIONS: Migration[] = [{
  id: "identity-tenant-keys-001",
  sql: `
CREATE TABLE identity.tenant_keys (
  tenant_id TEXT NOT NULL, name TEXT NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  value TEXT, hint TEXT,
  version INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, name));` + rlsForTables("identity", ["tenant_keys"]),
}];

/** The context a key's sealed value is bound to (see SEALED_COLUMNS in the core). */
export const tenantKeyCtx = (tenant: string, name: string) => `identity.tenant_keys.value|${tenant}|${name}`;

interface Row { name: string; value: string | null; hint: string | null; version: number; updated_by: string; updated_at: Date; removed_at: Date | null }

const known = new Set(KNOWN_TENANT_KEYS.map((k) => k.name));

export class KeyStore {
  constructor(private readonly store: EventStore, private readonly host: IntegrationsHost) {}

  /** Every stored key: name, hint and who changed it last. Never a value. */
  async list(tenant: string): Promise<TenantKeyView[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT name, value, hint, version, updated_by, updated_at, removed_at
      FROM identity.tenant_keys WHERE tenant_id = ${tenant} AND removed_at IS NULL AND value IS NOT NULL ORDER BY name`);
    return rows.map((r) => ({ name: r.name, hint: r.hint ?? "…", version: r.version, updatedBy: r.updated_by, updatedAt: r.updated_at.toISOString(), known: known.has(r.name) }));
  }

  private stepUp(principal: string, stepUpAt: number | undefined) {
    if (!stepUpFresh({ principal, su: stepUpAt }, this.host.now(), STEP_UP_MAX_AGE_MS))
      throw this.host.error("step_up_required", "confirm with your passkey first, then change the workspace's keys", 403);
  }

  private name(raw: unknown): string {
    const name = typeof raw === "string" ? raw.trim().toUpperCase() : "";
    if (!TENANT_KEY_NAME.test(name)) throw this.host.error("invalid_key_name", "a key name is 2 to 64 capital letters, digits or underscores, starting with a letter (for example SARVAM_API_KEY)", 400);
    return name;
  }

  private async row(tx: TransactionSql, tenant: string, name: string): Promise<Row | undefined> {
    const [r] = await tx<Row[]>`SELECT name, value, hint, version, updated_by, updated_at, removed_at FROM identity.tenant_keys WHERE tenant_id = ${tenant} AND name = ${name}`;
    return r;
  }

  /** Add a key or replace its value. */
  async set(tenant: string, by: string, rawName: unknown, rawValue: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const name = this.name(rawName);
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!value || value.length > TENANT_KEY_MAX_LENGTH || /[\r\n]/.test(value))
      throw this.host.error("invalid_key_value", `a key value is one line of 1 to ${TENANT_KEY_MAX_LENGTH} characters`, 400);
    const keys = await this.store.keys(tenant);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      const prev = await this.row(tx, tenant, name);
      if (i.expectedVersion !== undefined && i.expectedVersion !== (prev?.version ?? 0))
        throw this.host.error("version_conflict", "someone else changed this key since you opened the page; reload and try again", 409);
      const version = (prev?.version ?? 0) + 1, hint = secretHint(value);
      await tx`INSERT INTO identity.tenant_keys (tenant_id, name, value, hint, version, updated_by)
        VALUES (${tenant}, ${name}, ${keys.seal(value, tenantKeyCtx(tenant, name))}, ${hint}, ${version}, ${by})
        ON CONFLICT (tenant_id, name) DO UPDATE SET value = EXCLUDED.value, hint = EXCLUDED.hint, version = EXCLUDED.version,
          updated_by = EXCLUDED.updated_by, updated_at = now(), removed_at = NULL`;
      await this.host.audit(tx, tenant, by, [{ type: "TenantKeyChanged", data: {
        name, change: prev?.value && !prev.removed_at ? "replaced" : "added", hint, version } }]);
    });
  }

  /** Remove a key: its sealed value is overwritten and the row marked. */
  async remove(tenant: string, by: string, rawName: unknown, i: { stepUpAt?: number; expectedVersion?: number }) {
    this.stepUp(by, i.stepUpAt);
    const name = this.name(rawName);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.host.lockTenant(tx, tenant);
      const prev = await this.row(tx, tenant, name);
      if (!prev || prev.removed_at || !prev.value) throw this.host.error("not_found", `${name} is not stored`, 404);
      if (i.expectedVersion !== undefined && i.expectedVersion !== prev.version)
        throw this.host.error("version_conflict", "someone else changed this key since you opened the page; reload and try again", 409);
      await tx`UPDATE identity.tenant_keys SET value = NULL, hint = NULL, removed_at = now(), updated_at = now(), updated_by = ${by}, version = ${prev.version + 1}
        WHERE tenant_id = ${tenant} AND name = ${name}`;
      await this.host.audit(tx, tenant, by, [{ type: "TenantKeyChanged", data: { name, change: "removed", hint: prev.hint, version: prev.version + 1 } }]);
    });
  }

  /** The core's own clients only: the opened value, or null. Never sent over HTTP. */
  async resolve(tenant: string, name: string): Promise<string | null> {
    const r = await this.store.tenantTx(tenant, (tx) => this.row(tx, tenant, name));
    if (!r || r.removed_at || !r.value) return null;
    return (await this.store.keys(tenant)).openText(r.value, tenantKeyCtx(tenant, name));
  }
}
