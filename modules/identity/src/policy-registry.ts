/**
 * F16: tenant-scoped policy provenance.
 *
 * The policy library is a set of files loaded at start-up, so a decision's policy ids alone cannot
 * say which text governed it. Every version a tenant's decisions cite is registered here under its
 * SHA-256 content hash, with its exact source, effective and review dates, and is immutable
 * afterwards (database triggers refuse UPDATE; approvals are rows of their own). A decision
 * records its inputs, so `reproduce` can recompute it against the stored versions rather than the
 * library as it is now: reproduction of history, never authority to execute.
 *
 * Approval is human-only and two-person: one Finance (policy.approve.finance) and one Security
 * (policy.approve.security) sign-off by two different members. Agent, system and service
 * principals are refused before the role check, and no code path approves on a person's behalf.
 * Registering a version does not approve it; approval state is reported, not assumed.
 */
import type { TransactionSql } from "postgres";
import { principalRole, type EventData } from "@kuber/contracts";
import type { EventStore } from "@kuber/eventstore";
import { PolicyEngine, parsePolicy, type RecordedInputs } from "@kuber/policy";
import type { IdentityHost } from "./authority.ts";
import { createHash } from "node:crypto";


export const POLICY_APPROVAL_ROLES = ["finance", "security"] as const;
export type PolicyApprovalRole = (typeof POLICY_APPROVAL_ROLES)[number];
const ACTION = { finance: "policy.approve.finance", security: "policy.approve.security" } as const;
/** Only a person's principal prefix can approve. */
const NOT_PEOPLE = new Set(["agent", "agent_checker", "system", "service"]);
const HASH = /^[0-9a-f]{64}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface PolicyProvenance {
  registered: boolean; policyId: string | null; version: number | null; effectiveFrom: string | null; reviewBy: string | null;
  approvals: { role: PolicyApprovalRole; by: string; at: string; note: string | null }[];
  /** Both a Finance and a Security approval, by two different people. */
  approved: boolean;
}

export class PolicyRegistry {
  constructor(private store: EventStore, private host: IdentityHost, private policies: PolicyEngine) {}

  /**
   * Register the versions a decision cites, in the caller's tenant transaction. Idempotent. A hash
   * this process does not hold is ignored (an older replica's version is registered by that replica).
   */
  async ensure(tenant: string, hashes: readonly string[], tx: TransactionSql): Promise<void> {
    for (const h of new Set(hashes)) {
      const p = this.policies.byHash(h);
      if (!p) continue;
      const [r] = await tx<{ content_hash: string }[]>`
        INSERT INTO identity.policy_versions (tenant_id, content_hash, policy_id, version, event, autonomy, status, effective_from, review_by, source_text, registered_by)
        VALUES (${tenant}, ${h}, ${p.policyId}, ${p.version}, ${p.event}, ${p.autonomy}, ${p.status}, ${p.effectiveFrom}, ${p.reviewBy}, ${p.source}, 'system:policy-registry')
        ON CONFLICT (tenant_id, content_hash) DO NOTHING RETURNING content_hash`;
      if (!r) continue;
      const data: EventData<"PolicyVersionRegistered"> = { policyId: p.policyId, version: p.version, contentHash: h, event: p.event, autonomy: p.autonomy, status: p.status,
        effectiveFrom: p.effectiveFrom, reviewBy: p.reviewBy };
      await this.store.append("identity", tenant, { streamId: `${tenant}/identity`, expected: "any", events: [{ type: "PolicyVersionRegistered", data }] }, { principal: "system:policy-registry" }, tx);
    }
  }

  /** Register the whole current library for a tenant (operator action at roll-out; idempotent). */
  async registerLibrary(tenant: string): Promise<number> {
    return this.store.tenantTx(tenant, async (tx) => {
      const before = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.policy_versions WHERE tenant_id = ${tenant}`;
      await this.ensure(tenant, this.policies.policies.map((p) => p.contentHash), tx);
      const after = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.policy_versions WHERE tenant_id = ${tenant}`;
      return (after[0]?.n ?? 0) - (before[0]?.n ?? 0);
    });
  }

  /** A person approves one registered version as Finance or as Security. */
  async approve(tenant: string, by: string, contentHash: string, role: PolicyApprovalRole, note?: string | null): Promise<PolicyProvenance> {
    if (!POLICY_APPROVAL_ROLES.includes(role)) throw this.host.error("bad_role", `role must be one of ${POLICY_APPROVAL_ROLES.join(", ")}`);
    if (!HASH.test(contentHash)) throw this.host.error("bad_hash", "contentHash must be a SHA-256 hex digest");
    if (NOT_PEOPLE.has(principalRole(by))) throw this.host.denied(`${by} is not a person: policy versions are approved by people only`);
    await this.store.tenantTx(tenant, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
      await this.host.authorize(tenant, by, ACTION[role], { allBooks: true }, tx);
      const [v] = await tx<{ policy_id: string }[]>`SELECT policy_id FROM identity.policy_versions WHERE tenant_id = ${tenant} AND content_hash = ${contentHash}`;
      if (!v) throw this.host.error("unknown_policy_version", "that policy version is not registered for this tenant; nothing was approved", 404);
      const [other] = await tx<{ role: string }[]>`SELECT role FROM identity.policy_approvals WHERE tenant_id = ${tenant} AND content_hash = ${contentHash} AND approved_by = ${by}`;
      if (other) throw this.host.error("same_approver", `${by} already approved this version as ${other.role}: the second approval must be a different person`, 409);
      const [dup] = await tx<{ approved_by: string }[]>`SELECT approved_by FROM identity.policy_approvals WHERE tenant_id = ${tenant} AND content_hash = ${contentHash} AND role = ${role}`;
      if (dup) throw this.host.error("already_approved", `this version already has a ${role} approval by ${dup.approved_by}`, 409);
      await tx`INSERT INTO identity.policy_approvals (tenant_id, content_hash, role, approved_by, note) VALUES (${tenant}, ${contentHash}, ${role}, ${by}, ${note ?? null})`;
      const data: EventData<"PolicyVersionApproved"> = { policyId: v.policy_id, contentHash, role, note: note ?? null };
      await this.store.append("identity", tenant, { streamId: `${tenant}/identity`, expected: "any", events: [{ type: "PolicyVersionApproved", data }] }, { principal: by }, tx);
    });
    return this.provenance(tenant, contentHash);
  }

  /** F16: eligibility at the effect boundary; caller retains the tenant transaction through execution. */
  async executionHold(tenant: string, hashes: readonly string[], on: string, tx: TransactionSql): Promise<string | null> {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
    if (!hashes.length || hashes.some(h=>!HASH.test(h))) return "exact policy versions are required";
    for(const hash of new Set(hashes)) {
      if(!this.policies.byHash(hash))return "a required policy version is not installed";
      const [v]=await tx<{source_text:string}[]>`SELECT source_text FROM identity.policy_versions WHERE tenant_id=${tenant} AND content_hash=${hash}`;
      if(!v || sha(v.source_text)!==hash)return "a required policy version is missing or invalid";
      const policy=parsePolicy(v.source_text);
      if(policy.status!=="active" || (policy.effectiveFrom&&on<policy.effectiveFrom) || (policy.reviewBy&&on>policy.reviewBy))return "a required policy version is inactive, not effective or overdue for review";
      const approvals=await tx<{role:PolicyApprovalRole;approved_by:string}[]>`SELECT role,approved_by FROM identity.policy_approvals WHERE tenant_id=${tenant} AND content_hash=${hash}`;
      const finance=approvals.find(a=>a.role==="finance"),security=approvals.find(a=>a.role==="security");
      if(!finance||!security||finance.approved_by===security.approved_by)return "independent Finance and Security policy approvals are required";
      for(const approval of [finance,security]) {
        if(NOT_PEOPLE.has(principalRole(approval.approved_by)))return "policy approval requires a person";
        // Revoked membership or role cannot keep authorizing future autonomous effects.
        try {await this.host.authorize(tenant,approval.approved_by,ACTION[approval.role],{allBooks:true},tx);}
        catch(error) {if((error as {statusCode?:number}).statusCode===403)return "a policy approver no longer holds the required authority";throw error;}
      }
    }
    return null;
  }

  async provenance(tenant: string, contentHash: string): Promise<PolicyProvenance> {
    return this.store.tenantTx(tenant, async (tx) => {
      const [v] = await tx<{ policy_id: string; version: number; effective_from: string | null; review_by: string | null }[]>`
        SELECT policy_id, version, effective_from::text, review_by::text FROM identity.policy_versions WHERE tenant_id = ${tenant} AND content_hash = ${contentHash}`;
      if (!v) return { registered: false, policyId: null, version: null, effectiveFrom: null, reviewBy: null, approvals: [], approved: false };
      const rows = await tx<{ role: PolicyApprovalRole; approved_by: string; approved_at: Date; note: string | null }[]>`
        SELECT role, approved_by, approved_at, note FROM identity.policy_approvals WHERE tenant_id = ${tenant} AND content_hash = ${contentHash} ORDER BY role`;
      const approvals = rows.map((r) => ({ role: r.role, by: r.approved_by, at: r.approved_at.toISOString(), note: r.note }));
      const fin = approvals.find((a) => a.role === "finance"), sec = approvals.find((a) => a.role === "security");
      return { registered: true, policyId: v.policy_id, version: v.version, effectiveFrom: v.effective_from, reviewBy: v.review_by, approvals, approved: !!fin && !!sec && fin.by !== sec.by };
    });
  }

  /** Registered versions of one policy (or all), newest first: the approval history. */
  async history(tenant: string, by: string, policyId?: string) {
    return this.store.tenantTx(tenant, async (tx) => {
      await this.host.authorize(tenant, by, "read", { allBooks: true }, tx);
      return tx<{ policy_id: string; version: number; content_hash: string; effective_from: string | null; review_by: string | null; registered_at: Date; approvals: number }[]>`
        SELECT v.policy_id, v.version, v.content_hash, v.effective_from::text, v.review_by::text, v.registered_at,
          (SELECT count(*)::int FROM identity.policy_approvals a WHERE a.tenant_id = v.tenant_id AND a.content_hash = v.content_hash) AS approvals
        FROM identity.policy_versions v WHERE v.tenant_id = ${tenant} AND (${policyId ?? null}::text IS NULL OR v.policy_id = ${policyId ?? null})
        ORDER BY v.policy_id, v.registered_at DESC`;
    });
  }

  /**
   * Recompute a recorded decision from this tenant's stored versions. Fails closed: a missing
   * version, or stored text that no longer hashes to its key, is a problem, not a pass.
   */
  async reproduce(tenant: string, recorded: { policyIds: string[]; policyHashes?: string[]; level: string; action: string }, inputs: RecordedInputs | undefined) {
    const hashes = recorded.policyHashes ?? [];
    if (!hashes.length || !inputs) return { reproduced: false, problems: ["the decision did not record policy hashes and inputs (made before provenance was recorded)"], decision: null };
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ content_hash: string; source_text: string }[]>`
      SELECT content_hash, source_text FROM identity.policy_versions WHERE tenant_id = ${tenant} AND content_hash = ANY(${hashes as string[]})`);
    const bad = rows.filter((r) => sha(r.source_text) !== r.content_hash);
    if (bad.length) return { reproduced: false, problems: bad.map((r) => `stored source of ${r.content_hash.slice(0, 12)} does not match its hash`), decision: null };
    return PolicyEngine.reproduce(recorded as Parameters<typeof PolicyEngine.reproduce>[0], inputs, rows.map((r) => parsePolicy(r.source_text).source));
  }
}
