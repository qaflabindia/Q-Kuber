import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { AUTH_HEADER, authKey, signRequest } from "@kuber/auth";
import type { Plan } from "@kuber/ops";
import type { Cell } from "../apps/core/src/cell.ts";
import { SoftAuthenticator } from "../tests/helpers.ts";

/** Synthetic reviewer. Requests still use the live Core's normal sign-in, signing and commit endpoints. */
export class DemoApprovals {
  private readonly principal = "superuser:demo-checker";
  private readonly sessions = new Map<string, { passkey: SoftAuthenticator; sid: string; checkedUnsigned: boolean }>();
  private readonly core = `https://core:${process.env.PORT ?? "8080"}`;

  constructor(private readonly cell: Cell, private readonly owner: string, private readonly secret: string, private readonly origin: string) {}

  private async post<T>(tenant: string, sid: string, principal: string | null, endpoint: string, input: unknown): Promise<T> {
    const path = `/v1/tenants/${tenant}${endpoint}`;
    const body = JSON.stringify(input);
    const auth = signRequest(authKey(this.secret), { method: "POST", path, tenant, principal, session: sid, body });
    const response = await fetch(this.core + path, { method: "POST", body,
      headers: { "content-type": "application/json", [AUTH_HEADER]: auth }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({})) as { error?: string; message?: string };
      throw new Error(`${endpoint}: ${response.status} ${failure.error ?? ""}${failure.message ? ` – ${failure.message}` : ""}`);
    }
    return await response.json() as T;
  }

  async enrol(tenant: string) {
    assert.match(tenant, /^demo-aster-(field-)?[0-9a-f]{12}$/);
    const invitation = await this.cell.identity.invite(tenant, this.owner, {
      role: "superuser", principal: this.principal, displayName: "Synthetic passkey reviewer",
    });
    const sid = randomBytes(32).toString("base64url");
    const passkey = new SoftAuthenticator(this.origin);
    const enrolment = invitation.token;
    const options = await this.post<{ challenge: string }>(tenant, sid, null, "/identity/registration/options", { enrolment });
    const member = await this.post<{ principal: string }>(tenant, sid, null, "/identity/registration/verify", {
      enrolment, response: passkey.create(options),
    });
    this.sessions.set(tenant, { passkey, sid, checkedUnsigned: false });
    assert.equal(member.principal, this.principal);
    await this.cell.identity.setSettings(tenant, this.owner, { sodLimitPaise: "0" });
  }

  async commit(tenant: string, plan: Plan) {
    const session = this.sessions.get(tenant);
    assert.ok(session, "Synthetic approval actor is not enrolled");
    const { sid, passkey } = session;
    const signing = await this.post<{ required: boolean; options?: { challenge: string } }>(
      tenant, sid, this.principal, "/signing/options", { action: "plan.commit", planId: plan.planId, hash: plan.hash });
    if (signing.required) assert.ok(signing.options, "Required signing challenge was missing");
    if (plan.gate === "human" || plan.journals.length > 0) assert.equal(signing.required, true, `Expected a signed ${plan.op} approval`);
    const endpoint = `/plans/${plan.planId}/commit`;
    if (signing.required && !session.checkedUnsigned) {
      await assert.rejects(this.post(tenant, sid, this.principal, endpoint, { hash: plan.hash }), /: 403 step_up_required\b/);
      assert.equal((await this.cell.ops.get(tenant, plan.planId)).status, "proposed");
      session.checkedUnsigned = true;
    }
    const result = await this.post<{ status: string }>(tenant, sid, this.principal, endpoint, {
      hash: plan.hash, ...(signing.options ? { assertion: passkey.get(signing.options) } : {}),
    });
    assert.equal(result.status, "committed", plan.op);
  }

  async revoke() {
    for (const [tenant, { passkey }] of this.sessions) {
      await this.cell.identity.revokeCredential(tenant, this.owner, passkey.credId.toString("base64url"), { anyMember: true });
      this.sessions.delete(tenant);
    }
  }
}
