/**
 * Talks to a running Kuber core exactly as the web tier does: every request signed with CORE_AUTH_SECRET
 * (tenant, principal, session, method, path, body hash, time, nonce), over HTTPS with the cell's CA.
 * Signed commands are confirmed with a real WebAuthn passkey (a software authenticator holding an ES256 key).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { AUTH_HEADER, authKey, signRequest } from "@kuber/auth";
import { SoftAuthenticator } from "../../tests/helpers.ts";

const HOME = process.env.KUBER_HOME ?? join(homedir(), ".kuber");
const secrets = Object.fromEntries(readFileSync(join(HOME, "secrets.env"), "utf8").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^"|"$/g, "")]));
const CORE = process.env.CORE_URL ?? "https://localhost:8080";
// The cell's private CA: start Node with NODE_EXTRA_CA_CERTS=$KUBER_HOME/certs/ca.crt (scripts/pilot/run.sh does).
if (!process.env.NODE_EXTRA_CA_CERTS && CORE.startsWith("https:")) throw new Error("set NODE_EXTRA_CA_CERTS to the cell CA (see scripts/pilot/run.sh)");
const KEY = authKey(secrets.CORE_AUTH_SECRET ?? (() => { throw new Error(`no CORE_AUTH_SECRET in ${HOME}/secrets.env`); })());

export class CoreError extends Error { constructor(public status: number, public body: unknown, msg: string) { super(msg); } }

/** One person (or nobody, for a sign-in ceremony) of one workspace. */
export class Operator {
  readonly key = new SoftAuthenticator();
  readonly session = randomBytes(24).toString("base64url");
  principal: string | null = null;
  constructor(readonly tenant: string, readonly displayName: string) {}

  async call<T = any>(method: string, path: string, body?: unknown, opts: { allow?: number[]; stepUp?: boolean } = {}): Promise<{ status: number; body: T }> {
    const target = `/v1/tenants/${encodeURIComponent(this.tenant)}${path}`;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const res = await fetch(`${CORE}${target}`, { method, body: payload, headers: {
      [AUTH_HEADER]: signRequest(KEY, { method, path: target, body: payload, tenant: this.tenant, principal: this.principal, session: this.principal ? this.session : null,
        // A passkey confirmed just now (the BFF's step-up claim), for authority changes and releases.
        ...(opts.stepUp ? { stepUpAt: Date.now() } : {}) }),
      ...(payload !== undefined ? { "content-type": "application/json" } : {}) } });
    const text = await res.text();
    let parsed: unknown = text; try { parsed = text ? JSON.parse(text) : null; } catch { /* plain text */ }
    if (res.status >= 400 && !(opts.allow ?? []).includes(res.status)) {
      throw new CoreError(res.status, parsed, `${method} ${path} -> ${res.status}: ${typeof parsed === "object" ? JSON.stringify(parsed).slice(0, 400) : String(parsed).slice(0, 400)}`);
    }
    return { status: res.status, body: parsed as T };
  }
  get<T = any>(p: string) { return this.call<T>("GET", p).then((r) => r.body); }
  post<T = any>(p: string, b?: unknown) { return this.call<T>("POST", p, b ?? {}).then((r) => r.body); }

  /** Register this person's passkey: the first one for an empty workspace makes its owner; others use an invitation. */
  async register(enrolment?: string) {
    const was = this.principal; this.principal = null;
    const options = await this.post("/identity/registration/options", { displayName: this.displayName, ...(enrolment ? { enrolment } : {}) });
    const done = await this.post<{ principal: string }>("/identity/registration/verify", { displayName: this.displayName, ...(enrolment ? { enrolment } : {}), response: this.key.create(options) });
    this.principal = done.principal ?? was;
    if (!this.principal) throw new Error(`registration of ${this.displayName} returned no principal: ${JSON.stringify(done)}`);
    return this.principal;
  }

  /** Commit a plan; when the core asks for a signature, sign this exact plan with the passkey and commit again. */
  async commit(planId: string, hash: string) {
    const first = await this.call("POST", `/plans/${planId}/commit`, { hash }, { allow: [403] });
    if (first.status !== 403) return first.body;
    if ((first.body as { error?: string })?.error !== "step_up_required") throw new CoreError(403, first.body, `commit refused: ${JSON.stringify(first.body)}`);
    const o = await this.post("/signing/options", { action: "plan.commit", planId, hash });
    return this.post(`/plans/${planId}/commit`, { hash, assertion: this.key.get(o.options) });
  }
}
