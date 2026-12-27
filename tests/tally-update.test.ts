/**
 * The connector takes updates only from a release Kuber signed (S14): signature, product, newer version, plain file names, sizes and
 * hashes are all checked before anything is staged; a release that never confirms itself is rolled back; the feed is served by the core
 * from a directory and the connector reads it end to end.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateKey, sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { build, keygen } from "../scripts/build-connector-release.ts";
import { PRODUCT, bootCheck, checkFeed, confirmRelease, currentRelease, newer, rollback, signingInput, stageRelease, type Fetch } from "../apps/tally-connector/src/update.ts";
import { CORE_AUTH_SECRET, startCell } from "./helpers.ts";

const clock = { value: "2026-05-02" };
let work: string, feedDir: string, pub: string, priv: string, otherPub: string, cell: Cell, stop: () => Promise<void>, app: FastifyInstance;
const fileFetch = (dir: string): Fetch => async (url) => {
  try { const b = readFileSync(join(dir, new URL(url).pathname.replace(/^\/feed\//, ""))); return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; }
  catch { return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }; }
};
const FEED = "https://kuber.test/feed";
const fresh = () => mkdtempSync(join(work, "pc-"));

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "kuber-update-"));
  const k = keygen(join(work, "key")); priv = k.privatePath; pub = k.publicKey;
  otherPub = keygen(join(work, "other")).publicKey;
  feedDir = join(work, "feed");
  expect(build({ version: "0.2.0", out: feedDir, keyPath: priv, notes: "test release" }).publicKey).toBe(pub);
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
});
afterAll(async () => { await app?.close(); await stop?.(); rmSync(work, { recursive: true, force: true }); });

describe("S14 releases are checked before they are staged", () => {
  it("a release signed by the built-in key and newer than the running version is available; the same or an older one is not", async () => {
    const got = await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(feedDir) });
    expect(got).toMatchObject({ status: "available", manifest: { product: PRODUCT, version: "0.2.0", notes: "test release" } });
    expect(await checkFeed({ feed: FEED, current: "0.2.0", publicKey: pub, fetch: fileFetch(feedDir) })).toEqual({ status: "none" });
    expect(await checkFeed({ feed: FEED, current: "0.10.0", publicKey: pub, fetch: fileFetch(feedDir) })).toEqual({ status: "none" });      // no downgrade
    expect(newer("0.10.0", "0.9.9")).toBe(true);
    expect(newer("1.0.0", "0.99.99")).toBe(true);
    expect(newer("0.1.0", "0.1.0")).toBe(false);
    expect(newer("junk", "0.1.0")).toBe(false);
  });

  it("a connector built without a release key, or with another one, takes nothing", async () => {
    expect(await checkFeed({ feed: FEED, current: "0.1.0", publicKey: "", fetch: fileFetch(feedDir) })).toMatchObject({ status: "refused", reason: expect.stringMatching(/without a release key/) });
    expect(await checkFeed({ feed: FEED, current: "0.1.0", publicKey: otherPub, fetch: fileFetch(feedDir) })).toMatchObject({ status: "refused", reason: expect.stringMatching(/signature does not verify/) });
  });

  it("a manifest changed after signing, a file listed with a path, and a release for another product are refused", async () => {
    const tampered = join(work, "tampered"); mkdirSync(tampered, { recursive: true });
    const m = readFileSync(join(feedDir, "manifest.json"), "utf8").replace('"0.2.0"', '"9.9.9"');
    writeFileSync(join(tampered, "manifest.json"), m); writeFileSync(join(tampered, "manifest.sig"), readFileSync(join(feedDir, "manifest.sig")));
    expect(await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(tampered) })).toMatchObject({ status: "refused", reason: expect.stringMatching(/signature/) });
    const signed = (body: object) => {
      const d = mkdtempSync(join(work, "s-")), bytes = Buffer.from(JSON.stringify(body));
      writeFileSync(join(d, "manifest.json"), bytes); writeFileSync(join(d, "manifest.sig"), sign(null, signingInput(bytes), createPrivateKey(readFileSync(priv))).toString("base64"));
      return d;
    };
    const h = "a".repeat(64);
    expect(await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(signed({ product: PRODUCT, version: "0.3.0", publishedAt: "x", files: [{ name: "../evil.js", sha256: h, bytes: 1 }] })) }))
      .toMatchObject({ status: "refused", reason: expect.stringMatching(/file entry/) });
    expect(await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(signed({ product: "something-else", version: "0.3.0", publishedAt: "x", files: [{ name: "a.ts", sha256: h, bytes: 1 }] })) }))
      .toMatchObject({ status: "refused", reason: expect.stringMatching(/another product/) });
  });
});

describe("S14 staging and roll back", () => {
  it("every file is checked; the new version is switched to only when all are right, the running one is kept", async () => {
    const dir = fresh();
    const got = await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(feedDir) });
    if (got.status !== "available") throw new Error("expected a release");
    const r = await stageRelease({ dir, feed: FEED, manifest: got.manifest, running: "0.1.0", fetch: fileFetch(feedDir) });
    expect(r).toEqual({ ok: true, version: "0.2.0" });
    expect(await currentRelease(dir)).toEqual({ version: "0.2.0", previous: "0.1.0", confirmed: false, starts: 0 });
    expect(readdirSync(join(dir, "releases", "0.2.0")).sort()).toEqual(expect.arrayContaining(["cli.ts", "update.ts", "package.json"]));
    expect(readdirSync(join(dir, "releases")).some((n) => n.endsWith(".partial"))).toBe(false);
  });

  it("a file that does not match its hash stops the update: nothing is switched and nothing partial stays", async () => {
    const dir = fresh();
    const bad = join(work, "bad-feed"); mkdirSync(join(bad, "0.2.0"), { recursive: true });
    for (const f of ["manifest.json", "manifest.sig"]) writeFileSync(join(bad, f), readFileSync(join(feedDir, f)));
    for (const f of readdirSync(join(feedDir, "0.2.0"))) writeFileSync(join(bad, "0.2.0", f), readFileSync(join(feedDir, "0.2.0", f)));
    writeFileSync(join(bad, "0.2.0", "cli.ts"), readFileSync(join(bad, "0.2.0", "cli.ts"), "utf8").replace("tally-connector", "tally-evil-connector"));
    const got = await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(bad) });
    if (got.status !== "available") throw new Error("expected a release");
    const r = await stageRelease({ dir, feed: FEED, manifest: got.manifest, running: "0.1.0", fetch: fileFetch(bad) });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/cli.ts/) });
    expect(await currentRelease(dir)).toBeNull();
    expect(readdirSync(join(dir, "releases"))).toEqual([]);
  });

  it("a release that never confirms itself is rolled back after three starts; one that does is kept", async () => {
    const stage = async (dir: string) => { const got = await checkFeed({ feed: FEED, current: "0.1.0", publicKey: pub, fetch: fileFetch(feedDir) }); if (got.status !== "available") throw new Error("x"); await stageRelease({ dir, feed: FEED, manifest: got.manifest, running: "0.1.0", fetch: fileFetch(feedDir) }); };
    const a = fresh(); await stage(a);
    for (let i = 0; i < 3; i++) expect((await bootCheck(a))!.version).toBe("0.2.0");
    expect(await bootCheck(a)).toMatchObject({ version: "0.1.0", confirmed: true });
    const b = fresh(); await stage(b);
    await bootCheck(b); await confirmRelease(b);
    for (let i = 0; i < 5; i++) expect((await bootCheck(b))!.version).toBe("0.2.0");
    expect(await rollback(b)).toMatchObject({ version: "0.1.0" });
    expect(await rollback(b)).toBeNull();
  });
});

describe("S14 the core serves the feed", () => {
  it("reads the feed from KUBER_RELEASE_DIR, plain names only, nothing outside it; the connector updates from it end to end", async () => {
    const get = (url: string) => app.inject({ method: "GET", url });
    delete process.env.KUBER_RELEASE_DIR;
    expect((await get("/connector/v1/releases/manifest.json")).statusCode).toBe(404);
    process.env.KUBER_RELEASE_DIR = feedDir;
    try {
      const m = await get("/connector/v1/releases/manifest.json");
      expect(m.statusCode).toBe(200);
      expect(JSON.parse(m.body)).toMatchObject({ product: PRODUCT, version: "0.2.0" });
      for (const bad of ["/connector/v1/releases/..%2F..%2Fetc%2Fpasswd", "/connector/v1/releases/0.2.0/..%2Fmanifest.json", "/connector/v1/releases/a/b/c", "/connector/v1/releases/.hidden"]) expect((await get(bad)).statusCode, bad).toBe(404);
      const viaCore: Fetch = async (url) => { const r = await get(new URL(url).pathname); return { ok: r.statusCode === 200, status: r.statusCode, arrayBuffer: async () => { const b = r.rawPayload; return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer; } }; };
      const dir = fresh(), feed = "https://kuber.test/connector/v1/releases";
      const got = await checkFeed({ feed, current: "0.1.0", publicKey: pub, fetch: viaCore });
      if (got.status !== "available") throw new Error("expected a release");
      expect(await stageRelease({ dir, feed, manifest: got.manifest, running: "0.1.0", fetch: viaCore })).toEqual({ ok: true, version: "0.2.0" });
    } finally { delete process.env.KUBER_RELEASE_DIR; }
  });
});

describe("S14 the installer files (not run on Windows yet)", () => {
  const win = (n: string) => readFileSync(join(import.meta.dirname, "..", "deploy", "windows", n), "utf8");
  it("install as SYSTEM with the state folder locked to SYSTEM and Administrators, open no port, keep no secret, and start through the boot check", () => {
    const i = win("install.ps1"), l = win("launcher.ps1"), u = win("uninstall.ps1");
    expect(i).toMatch(/-UserId "SYSTEM"/);
    expect(i).toMatch(/icacls \$state \/inheritance:r \/grant "SYSTEM:\(OI\)\(CI\)F" "Administrators:\(OI\)\(CI\)F"/);
    expect(i).not.toMatch(/New-NetFirewallRule|netsh|Set-ExecutionPolicy|Invoke-WebRequest|DownloadString/);
    expect(i).toMatch(/Mandatory = \$true\)\]\[string\]\$Code/);
    expect(l).toMatch(/cli\.ts"\) boot/);
    expect(l).toMatch(/\$LASTEXITCODE/);
    expect(u).toMatch(/Unregister-ScheduledTask/);
    expect(u).toMatch(/Revoke this connector/);
    for (const t of [i, l, u, win("KuberTallyConnector.iss")]) expect(t).not.toMatch(/-----BEGIN|password\s*=|secret\s*=/i);
  });
});
