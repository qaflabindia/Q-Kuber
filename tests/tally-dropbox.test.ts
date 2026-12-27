/**
 * The SFTP drop (FIN-MIG-01, design 16.7: no plain FTP, checksums, quarantine of partial files): a completed, hash-checked text export in a
 * project's drop folder is imported through the same path as an upload; anything else waits or is quarantined with a reason.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { Dropbox, scanHead } from "@kuber/migration";
import { CORE_AUTH_SECRET, ROOT, enrol, signedInject, startCell } from "./helpers.ts";

const T = "tdrop", CTRL = "controller:asha";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>, root: string, now = Date.now();
const as = (method: "GET" | "POST", url: string, payload?: unknown) => send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal: CTRL, payload });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fixture = (n: string) => readFile(join(ROOT, "tests/fixtures/migration", n));
let k = 0;
async function project() {
  const id = `d${++k}`;
  await cell.gl.openBook(T, `b-${id}`, id, "company", CTRL, { legalEntityId: id });
  expect((await as("POST", "/migrations", { bookId: `b-${id}`, sourceSystem: "tally", cutoff: "2026-03-31", projectId: id })).statusCode).toBe(201);
  const inc = join(root, T, id, "incoming");
  await mkdir(inc, { recursive: true });
  return { id, inc, dir: join(root, T, id) };
}
/** Drop a file with its manifest, as the customer's copy would leave them; `age` is how long ago it was last written. */
async function drop(inc: string, name: string, bytes: Buffer, o: { manifest?: object | null; age?: number; declared?: Buffer } = {}) {
  await writeFile(join(inc, name), bytes);
  const t = new Date(now - (o.age ?? 120_000));
  await utimes(join(inc, name), t, t);
  if (o.manifest !== null) await writeFile(join(inc, `${name}.manifest.json`), JSON.stringify(o.manifest ?? { name, size: (o.declared ?? bytes).length, sha256: sha(o.declared ?? bytes) }));
}
const watcher = () => new Dropbox(cell.migration, root, { now: () => now, quietMs: 60_000 });
const ls = async (p: string) => (await readdir(p).catch(() => [])).sort();

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await enrol(cell, T, [CTRL]);
  root = await mkdtemp(join(tmpdir(), "kdrop-"));
}, 60_000);
afterAll(async () => { await app?.close(); await stop?.(); });

describe("FIN-MIG-01 the SFTP drop imports a complete, hash-checked export and refuses the rest", () => {
  it("a good file and its manifest are imported once and filed under done; a repeat pass does nothing", async () => {
    const p = await project(), file = await fixture("tally-masters.xml");
    await drop(p.inc, "masters.xml", file);
    expect(await watcher().scanOnce()).toEqual([expect.objectContaining({ project: p.id, file: "masters.xml", outcome: "imported" })]);
    const files = await cell.migration.files(T, p.id);
    expect(files).toHaveLength(1);
    expect(files[0]!.fileHash).toBe(sha(file));
    expect(await ls(join(p.dir, "done"))).toEqual(["masters.xml", "masters.xml.manifest.json", "masters.xml.result.json"]);
    expect(await ls(p.inc)).toEqual([]);
    expect(await watcher().scanOnce()).toEqual([]);
  });

  it("a file that is still arriving, has no manifest yet, or is shorter than declared is left alone and imported once complete", async () => {
    const p = await project(), file = await fixture("tally-daybook.xml"), w = watcher();
    await drop(p.inc, "a.xml", file, { age: 5_000 });                                     // written moments ago
    await drop(p.inc, "b.xml", file, { manifest: null });                                 // manifest not there yet
    await drop(p.inc, "c.xml", file.subarray(0, 100), { declared: file });                // half written
    expect((await w.scanOnce()).map((r) => [r.file, r.outcome, r.reason])).toEqual([["a.xml", "waiting", "still_arriving"], ["b.xml", "waiting", "no_manifest"], ["c.xml", "waiting", "incomplete"]]);
    expect(await cell.migration.files(T, p.id)).toEqual([]);
    now += 120_000;                                                                       // time passes; the rest arrives
    await writeFile(join(p.inc, "b.xml.manifest.json"), JSON.stringify({ name: "b.xml", size: file.length, sha256: sha(file) }));
    await writeFile(join(p.inc, "c.xml"), file);
    const t = new Date(now - 120_000);
    await utimes(join(p.inc, "c.xml"), t, t);
    const r = await w.scanOnce();
    expect(r.map((x) => [x.file, x.outcome])).toEqual([["a.xml", "imported"], ["b.xml", "imported"], ["c.xml", "imported"]]);
  });

  it("a wrong hash, a wrong size, a bad manifest, a program or archive and a path-like name are quarantined with a reason, and nothing is imported", async () => {
    const p = await project(), file = await fixture("tally-masters.xml");
    await drop(p.inc, "hash.xml", file, { manifest: { name: "hash.xml", size: file.length, sha256: "a".repeat(64) } });
    await drop(p.inc, "size.xml", file, { manifest: { name: "size.xml", size: file.length - 1, sha256: sha(file) } });
    await drop(p.inc, "badman.xml", file, { manifest: { name: "other.xml", size: file.length, sha256: sha(file) } });
    const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(200, 1)]);
    await drop(p.inc, "tool.xml", exe);
    await drop(p.inc, "zipped.xml", Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(200)]));
    await drop(p.inc, "notes.xml", Buffer.from("just some text, not an export"));
    const r = Object.fromEntries((await watcher().scanOnce()).map((x) => [x.file, x.reason]));
    expect(r).toEqual({ "hash.xml": "hash_mismatch", "size.xml": "size_mismatch", "badman.xml": "manifest_name_mismatch", "tool.xml": "not_a_text_export", "zipped.xml": "not_a_text_export", "notes.xml": "not_an_xml_export" });
    expect(await cell.migration.files(T, p.id)).toEqual([]);
    const q = await ls(join(p.dir, "quarantine"));
    expect(q).toContain("hash.xml.reason.json");
    expect(JSON.parse(await readFile(join(p.dir, "quarantine", "hash.xml.reason.json"), "utf8"))).toMatchObject({ reason: "hash_mismatch" });
    expect(await ls(p.inc)).toEqual([]);
  });

  it("an outside scanner can veto a file; a folder for a project that does not exist is left alone; scanHead knows UTF-16 exports", async () => {
    const p = await project(), file = await fixture("tally-masters.xml");
    await drop(p.inc, "v.xml", file);
    const veto = new Dropbox(cell.migration, root, { now: () => now, quietMs: 60_000, scanner: async () => false });
    expect((await veto.scanOnce()).find((r) => r.project === p.id)).toMatchObject({ outcome: "quarantined", reason: "scanner_refused" });
    await mkdir(join(root, T, "ghost", "incoming"), { recursive: true });
    await drop(join(root, T, "ghost", "incoming"), "x.xml", file);
    expect((await watcher().scanOnce()).find((r) => r.project === "ghost")).toMatchObject({ outcome: "unknown_project" });
    expect(await ls(join(root, T, "ghost", "incoming"))).toContain("x.xml");
    expect(scanHead(Buffer.from("﻿<ENVELOPE/>", "utf16le"))).toBeNull();
    expect(scanHead(Buffer.from("<?xml version='1.0'?><ENVELOPE/>"))).toBeNull();
    expect(scanHead(Buffer.alloc(0))).toBe("empty");
  });

  it("a connector that has gone quiet is flagged late; a recent one is not", async () => {
    const p = await project();
    const { code } = (await as("POST", `/migrations/${p.id}/connectors/codes`)).json();
    const r = await app.inject({ method: "POST", url: "/connector/v1/pair", payload: { tenantId: T, code, publicKey: Buffer.alloc(32, 7).toString("base64"), name: "PC" } });
    expect(r.statusCode, r.body).toBe(201);
    expect((await as("GET", `/migrations/${p.id}/connectors`)).json()[0].late).toBe(false);
    await cell.store.tenantTx(T, (tx) => tx`UPDATE migration.connectors SET last_seen_at = now() - interval '2 days' WHERE tenant_id = ${T} AND project_id = ${p.id}`);
    expect((await as("GET", `/migrations/${p.id}/connectors`)).json()[0].late).toBe(true);
  });
});
