/**
 * The connector's calls to Kuber: outbound HTTPS only, each one signed with the connector's key (KCN1: method, path, timestamp, nonce,
 * body hash). Transient failures (network, 5xx, 429) are retried with backoff and a fresh nonce; a refusal is not retried.
 * The canonical string is repeated here on purpose: this program depends on nothing of Kuber's, and a test checks it against the server.
 */
import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from "node:crypto";
import type { Logger } from "./log.ts";

export class RevokedError extends Error { constructor() { super("this connector was revoked or is not known to Kuber"); } }
export class ClockError extends Error { constructor() { super("this PC's clock is more than 5 minutes from Kuber's"); } }
export class KuberError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }

export const signingString = (r: { method: string; path: string; timestamp: string; nonce: string; body: Buffer | null | undefined }) =>
  `KCN1\n${r.method.toUpperCase()}\n${r.path}\n${r.timestamp}\n${r.nonce}\n${createHash("sha256").update(r.body ?? "").digest("hex")}`;

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer }) => Promise<{ status: number; text(): Promise<string> }>;
export interface KuberOptions { server: string; tenant: string; connectorId: string; key: Buffer | KeyObject; fetch?: Fetch; log: Logger; sleep?: (ms: number) => Promise<void>;
  now?: () => number; retries?: number; backoffMs?: number }

export class Kuber {
  private key: KeyObject;
  private sleep: (ms: number) => Promise<void>;
  private base: string;
  constructor(private o: KuberOptions) {
    this.base = `/connector/v1/tenants/${encodeURIComponent(o.tenant)}`;
    this.key = Buffer.isBuffer(o.key) ? createPrivateKey({ key: o.key, format: "der", type: "pkcs8" }) : o.key;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async call<T = unknown>(method: string, path: string, body?: Buffer | object): Promise<T> {
    const buf = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const full = `${this.base}${path}`;
    const doFetch: Fetch = this.o.fetch ?? (async (url, init) => { const r = await fetch(url, init as RequestInit); return { status: r.status, text: () => r.text() }; });
    for (let attempt = 0; ; attempt++) {
      const timestamp = String((this.o.now ?? Date.now)()), nonce = randomBytes(16).toString("hex");
      const signature = sign(null, Buffer.from(signingString({ method, path: full, timestamp, nonce, body: buf })), this.key).toString("base64url");
      let res: { status: number; text(): Promise<string> } | null = null;
      try {
        res = await doFetch(`${this.o.server}${full}`, { method, body: buf, headers: { "x-connector-id": this.o.connectorId, "x-connector-timestamp": timestamp, "x-connector-nonce": nonce,
          "x-connector-signature": signature, ...(buf ? { "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" } : {}) } });
      } catch { res = null; }
      if (res && res.status < 400) { const t = await res.text(); return (t ? JSON.parse(t) : {}) as T; }
      const text = res ? await res.text() : "";
      let j: { error?: string; message?: string } = {};
      try { j = JSON.parse(text); } catch { /* not JSON */ }
      if (res?.status === 401) throw /clock/i.test(j.message ?? "") ? new ClockError() : new RevokedError();
      const transient = !res || res.status >= 500 || res.status === 429;
      if (!transient) throw new KuberError(res!.status, j.error ?? "error", j.message ?? `Kuber answered ${res!.status}`);
      if (attempt >= (this.o.retries ?? 5)) throw new KuberError(res?.status ?? 0, "unavailable", "Kuber could not be reached");
      this.o.log("network_retry", { attempt: attempt + 1 });
      await this.sleep(Math.min(60_000, (this.o.backoffMs ?? 1000) * 2 ** attempt));
    }
  }
  whoami() { return this.call<{ projectId: string; partSize: number; cutoff: string; status: string }>("GET", "/whoami"); }
  report(s: { state: "idle" | "syncing" | "waiting" | "error"; tallyVersion?: string; company?: string; lastAlterId?: number; lastSyncAt?: string; filesSent?: number; error?: string; connectorVersion?: string }) {
    return this.call("POST", "/status", s);
  }

  /**
   * Send one file in parts. `pending` maps file hash to an upload already started (kept on disk by the caller): a restart asks what arrived and sends only the rest.
   * Returns once Kuber has read the file, or throws.
   */
  async upload(file: Buffer, meta: { name: string; purpose: "source" | "delta" | "comparison"; asOf?: string }, hash: string, pending: Record<string, string>, save: () => Promise<void>, log: Logger) {
    type Up = { uploadId: string; partSize: number; partCount: number; received: number[]; status: string };
    let up: Up | null = null;
    if (pending[hash]) {
      try { up = await this.call<Up>("GET", `/uploads/${pending[hash]}`); } catch (e) { if (!(e instanceof KuberError) || e.status !== 404) throw e; }
      if (up && up.status !== "open") up = null;
      if (up) log("resumed", { received: up.received.length, of: up.partCount });
    }
    if (!up) {
      up = await this.call<Up>("POST", "/uploads", { name: meta.name, bytes: file.length, sha256: hash, purpose: meta.purpose, ...(meta.asOf ? { asOf: meta.asOf } : {}) });
      pending[hash] = up.uploadId; await save();
    }
    const have = new Set(up.received);
    for (let n = 0; n < up.partCount; n++) {
      if (have.has(n)) continue;
      await this.call("PUT", `/uploads/${up.uploadId}/parts/${n}`, file.subarray(n * up.partSize, Math.min(file.length, (n + 1) * up.partSize)));
    }
    try { await this.call("POST", `/uploads/${up.uploadId}/complete`, {}); }
    catch (e) {
      // Kuber refused the file (it aborts the upload): start fresh next time. A network failure keeps it, so the next run completes it.
      if (e instanceof KuberError && e.code !== "unavailable") { delete pending[hash]; await save(); }
      throw e;
    }
    delete pending[hash]; await save();
  }
}
