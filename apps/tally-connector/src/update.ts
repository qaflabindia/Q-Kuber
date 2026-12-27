/**
 * Updates the connector takes only from a release Kuber signed. The feed (HTTPS, from Kuber's own server) holds manifest.json, its
 * signature manifest.sig and the files the manifest names. A release is accepted only when:
 *   - the signature (Ed25519 over "KCR1\n" + SHA-256 of the manifest's exact bytes) verifies with the built-in release key,
 *   - it is for this product and its version is newer than the running one (no downgrade, no replay of an old release),
 *   - every file is a plain name, has the stated size and the stated SHA-256.
 * A release is staged beside the running one and switched to only by writing current.json after every file checked out; the
 * previous version stays for a roll back. A release that does not confirm itself after it starts is rolled back by the launcher.
 * Nothing here runs a downloaded file: the service wrapper starts whatever current.json names.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "./log.ts";

export const PRODUCT = "kuber-tally-connector";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export interface ReleaseFile { name: string; sha256: string; bytes: number }
export interface Manifest { product: string; version: string; publishedAt: string; files: ReleaseFile[]; notes?: string }
export type Fetch = (url: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

export const signingInput = (manifestBytes: Buffer) => Buffer.from(`KCR1\n${createHash("sha256").update(manifestBytes).digest("hex")}`);
export function verifyManifest(manifestBytes: Buffer, signatureB64: string, publicKeyB64: string): boolean {
  if (!publicKeyB64) return false;
  try {
    const raw = Buffer.from(publicKeyB64, "base64");
    if (raw.length !== 32) return false;
    return verify(null, signingInput(manifestBytes), createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" }), Buffer.from(signatureB64.trim(), "base64"));
  } catch { return false; }
}
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
export function newer(candidate: string, current: string): boolean {
  const a = VERSION.exec(candidate), b = VERSION.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) { const d = Number(a[i]) - Number(b[i]); if (d !== 0) return d > 0; }
  return false;
}
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type Checked = { status: "none" } | { status: "refused"; reason: string } | { status: "available"; manifest: Manifest };
/** Look at the feed: nothing is written. */
export async function checkFeed(o: { feed: string; current: string; publicKey: string; fetch: Fetch }): Promise<Checked> {
  const get = async (name: string) => { const r = await o.fetch(`${o.feed.replace(/\/$/, "")}/${name}`); if (!r.ok) throw new Error(`${name}: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  if (!o.publicKey) return { status: "refused", reason: "this connector was built without a release key, so it takes no updates" };
  let bytes: Buffer, sig: Buffer;
  try { [bytes, sig] = [await get("manifest.json"), await get("manifest.sig")]; } catch (e) { return { status: "refused", reason: `the feed did not answer: ${(e as Error).message}` }; }
  if (!verifyManifest(bytes, sig.toString("utf8"), o.publicKey)) return { status: "refused", reason: "the release signature does not verify" };
  let m: Manifest;
  try { m = JSON.parse(bytes.toString("utf8")) as Manifest; } catch { return { status: "refused", reason: "the manifest is not readable" }; }
  if (m.product !== PRODUCT) return { status: "refused", reason: "the release is for another product" };
  if (!VERSION.test(m.version ?? "")) return { status: "refused", reason: "the release has no valid version" };
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > 200) return { status: "refused", reason: "the release lists no files, or too many" };
  for (const f of m.files) if (!SAFE_NAME.test(f.name ?? "") || !/^[0-9a-f]{64}$/.test(f.sha256 ?? "") || !Number.isInteger(f.bytes) || f.bytes < 0 || f.bytes > 100_000_000) return { status: "refused", reason: "a file entry in the release is not valid" };
  if (new Set(m.files.map((f) => f.name)).size !== m.files.length) return { status: "refused", reason: "the release lists a file twice" };
  return newer(m.version, o.current) ? { status: "available", manifest: m } : { status: "none" };
}

export interface Current { version: string; previous: string | null; confirmed: boolean; starts: number }
const readCurrent = async (dir: string): Promise<Current | null> => { try { return JSON.parse(await readFile(join(dir, "current.json"), "utf8")) as Current; } catch { return null; } };
const writeCurrent = async (dir: string, c: Current) => { const t = join(dir, "current.json.tmp"); await writeFile(t, JSON.stringify(c)); await rename(t, join(dir, "current.json")); };
export const currentRelease = readCurrent;

/** Download, check and stage a release; switch to it only when every file is right. Returns the version, or the reason it was refused. */
export async function stageRelease(o: { dir: string; feed: string; manifest: Manifest; running: string; fetch: Fetch; log?: Logger }): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
  const rel = join(o.dir, "releases"), tmp = join(rel, `${o.manifest.version}.partial`), final = join(rel, o.manifest.version);
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  try {
    for (const f of o.manifest.files) {
      const r = await o.fetch(`${o.feed.replace(/\/$/, "")}/${o.manifest.version}/${f.name}`);
      if (!r.ok) throw new Error(`${f.name}: ${r.status}`);
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length !== f.bytes) throw new Error(`${f.name} has the wrong size`);
      if (createHash("sha256").update(b).digest("hex") !== f.sha256) throw new Error(`${f.name} does not match its hash`);
      await writeFile(join(tmp, f.name), b);
    }
    await rm(final, { recursive: true, force: true });
    await rename(tmp, final);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    o.log?.("update_refused");
    return { ok: false, reason: (e as Error).message };
  }
  const cur = await readCurrent(o.dir);
  await writeCurrent(o.dir, { version: o.manifest.version, previous: cur?.version ?? o.running, confirmed: false, starts: 0 });
  // Keep the running version, the new one and nothing older.
  const keep = new Set([o.manifest.version, cur?.version ?? o.running]);
  for (const d of await readdir(rel).catch(() => [] as string[])) if (!keep.has(d)) await rm(join(rel, d), { recursive: true, force: true });
  o.log?.("update_staged");
  return { ok: true, version: o.manifest.version };
}

/** What the launcher does each time it starts the connector: count the start, and roll back a release that never confirmed itself. */
export async function bootCheck(dir: string, log?: Logger, maxStarts = 3): Promise<Current | null> {
  const c = await readCurrent(dir);
  if (!c) return null;
  if (!c.confirmed && c.starts >= maxStarts && c.previous) return rollback(dir, log);
  const n = { ...c, starts: c.starts + 1 };
  await writeCurrent(dir, n);
  return n;
}
/** The connector calls this once it has run a whole pass: the release is good. */
export async function confirmRelease(dir: string) { const c = await readCurrent(dir); if (c && !c.confirmed) await writeCurrent(dir, { ...c, confirmed: true }); }
/** Back to the previous version. */
export async function rollback(dir: string, log?: Logger): Promise<Current | null> {
  const c = await readCurrent(dir);
  if (!c?.previous) return null;
  const n = { version: c.previous, previous: null, confirmed: true, starts: 0 };
  await writeCurrent(dir, n);
  log?.("rolled_back");
  return n;
}
