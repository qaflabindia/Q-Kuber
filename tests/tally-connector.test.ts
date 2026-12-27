/**
 * The Tally connector, end to end against a fake Tally and a test core (FIN-MIG-01, design 16.7 integrations): it reads with Export requests
 * only, sends what Tally holds with the same result as uploading the files by hand, resumes, notices a moving Tally, stops when revoked,
 * and logs no names or amounts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { Files } from "../apps/tally-connector/src/config.ts";
import { FileKeyStore } from "../apps/tally-connector/src/keystore.ts";
import { pair, kuberFor, tallyFor, choose, check } from "../apps/tally-connector/src/setup.ts";
import { syncOnce, inOffHours, type Deps } from "../apps/tally-connector/src/sync.ts";
import { exportEnvelope, isExportOnly } from "../apps/tally-connector/src/tally.ts";
import type { Code, Fields } from "../apps/tally-connector/src/log.ts";
import { CORE_AUTH_SECRET, ROOT, enrol, signedInject, startCell } from "./helpers.ts";
import { FakeTally } from "./fake-tally.ts";

const T = "tconnector", CTRL = "controller:asha";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>, tally: FakeTally;
const as = (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) => send({ method, url: `/v1/tenants/${T}${url}`, tenant: T, principal: CTRL, payload });
const viaApp = async (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer }) => {
  const u = new URL(url);
  const r = await app.inject({ method: init.method as "GET", url: u.pathname + u.search, headers: init.headers, ...(init.body ? { payload: init.body } : {}) });
  return { status: r.statusCode, text: async () => r.body };
};
const logs: { code: Code; fields?: Fields }[] = [];
const log = (code: Code, fields?: Fields) => { logs.push({ code, ...(fields ? { fields } : {}) }); };
const errors: string[] = [];
const sleep = async () => undefined;
let n = 0;

/** A new project in its own book, a connector paired to it, and a company chosen. */
async function setup(opts: { company?: string; fetch?: typeof viaApp } = {}) {
  const id = `c${++n}`;
  await cell.gl.openBook(T, `b-${id}`, id, "company", CTRL, { legalEntityId: id });
  expect((await as("POST", "/migrations", { bookId: `b-${id}`, sourceSystem: "tally", cutoff: "2026-03-31", projectId: id })).statusCode).toBe(201);
  const { code } = (await as("POST", `/migrations/${id}/connectors/codes`)).json();
  const dir = await mkdtemp(join(tmpdir(), "kc-")), files = new Files(dir), keys = new FileKeyStore(join(dir, "connector.key"));
  let cfg = await pair(files, keys, { server: "http://core.test", tenant: T, code, name: "ACCOUNTS-PC", fetch: viaApp }, log);
  cfg = { ...cfg, tally: { host: "127.0.0.1", port: tally.port }, throttleMs: 0 };
  const t = tallyFor(cfg, { sleep });
  cfg = await choose(files, cfg, t, opts.company ?? "Kaveri Traders", "2026-03-01");
  const deps = async (fetch = opts.fetch ?? viaApp): Promise<Deps> => ({ cfg, files, tally: t, kuber: await kuberFor(cfg, keys, log, fetch, { sleep, backoffMs: 1 }), log, today: () => clock.value, onError: (e) => errors.push(String((e as Error)?.stack ?? e).slice(0, 600)) });
  return { id, files, keys, cfg, deps, dir };
}
const project = async (id: string) => {
  const x = await cell.migration.extract(T, id);
  return { accounts: x.accounts.map((a) => a.key).sort(), vouchers: x.vouchers.map((v) => ({ key: v.key, number: v.number, type: v.type, date: v.date, cancelled: v.cancelled, excluded: v.excluded, lines: v.lines })).sort((a, b) => a.key.localeCompare(b.key)) };
};

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  app = buildServer(cell, { clock: () => clock.value, auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
  await enrol(cell, T, [CTRL]);
  tally = new FakeTally();
  await tally.start();
}, 60_000);
afterAll(async () => { await tally?.stop(); await app?.close(); await stop?.(); });
afterEach(() => { if (errors.length) { console.log("ERRORS", errors.splice(0)); } tally.loaded = new Map([["Kaveri Traders", 100]]); tally.requests.length = 0; tally.onRequest = undefined; tally.bulk = {}; });

describe("FIN-MIG-01 the Tally connector reads with Export only and sends what Tally holds", () => {
  it("setup lists the loaded companies; a sync puts the fixture data in the project with the same result as uploading the files by hand", async () => {
    const s = await setup();
    expect((await check(tallyFor(s.cfg, { sleep }))).companies).toEqual(["Kaveri Traders"]);
    await expect(choose(s.files, s.cfg, tallyFor(s.cfg, { sleep }), "Not Loaded Ltd", "2026-03-01")).rejects.toThrow(/not loaded/);

    expect(await syncOnce(await s.deps(), { now: true })).toBe("done");
    expect((await cell.migration.files(T, s.id)).map((f) => f.purpose)).toEqual(expect.arrayContaining(["source"]));

    // The same two fixture files uploaded by hand into a second project.
    const hand = "chand";
    await cell.gl.openBook(T, "b-hand", "hand", "company", CTRL, { legalEntityId: "hand" });
    await as("POST", "/migrations", { bookId: "b-hand", sourceSystem: "tally", cutoff: "2026-03-31", projectId: hand });
    for (const f of ["tally-masters.xml", "tally-daybook.xml"]) {
      const r = await as("POST", `/migrations/${hand}/files`, { name: f, content: await readFile(join(ROOT, "tests/fixtures/migration", f), "utf8") });
      expect(r.statusCode, r.body).toBe(201);
    }
    expect(await project(s.id)).toEqual(await project(hand));

    // What the manager sees.
    const seen = (await as("GET", `/migrations/${s.id}/connectors`)).json()[0];
    expect(seen.status).toMatchObject({ state: "idle", filesSent: expect.any(Number) });
    expect((await s.files.state()).initialDone).toBe(true);
  }, 60_000);

  it("only Export requests were ever sent, and no code path can build an Import", async () => {
    const s = await setup();
    await syncOnce(await s.deps(), { now: true });
    expect(tally.requests.length).toBeGreaterThan(3);
    expect(new Set(tally.requests.map((r) => r.tallyRequest))).toEqual(new Set(["Export"]));
    expect(tally.requests.every((r) => !/Import/i.test(r.raw))).toBe(true);
    expect(isExportOnly(exportEnvelope({ type: "Data", id: "Day Book", company: "A & B <Ltd>" }))).toBe(true);
    expect(isExportOnly(exportEnvelope({ type: "Data", id: "Day Book" }).replace(">Export<", ">Import<"))).toBe(false);
    expect(isExportOnly("<ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER></ENVELOPE>")).toBe(false);
    expect(isExportOnly(exportEnvelope({ type: "Data", id: "x" }) + "<TALLYREQUEST>Import</TALLYREQUEST>")).toBe(false);
    // The source itself never writes an Import request.
    for (const f of await readdir(join(ROOT, "apps/tally-connector/src"))) {
      const src = await readFile(join(ROOT, "apps/tally-connector/src", f), "utf8");
      expect(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""), f).not.toMatch(/Import\s*(Data)?\s*<|TALLYREQUEST>\s*Import|"Import/);
    }
  }, 60_000);

  it("a second sync sends nothing new; a changed voucher in a recent month is sent as a delta", async () => {
    const s = await setup();
    expect(await syncOnce(await s.deps(), { now: true })).toBe("done");
    const sent = (await s.files.state()).filesSent;
    expect(await syncOnce(await s.deps(), { now: true })).toBe("done");
    expect((await s.files.state()).filesSent).toBe(sent);
    tally.vouchers[0]!.xml = tally.vouchers[0]!.xml.replace("<NARRATION>", "<NARRATION>edited ");
    tally.loaded.set("Kaveri Traders", 101);
    expect(await syncOnce(await s.deps(), { now: true })).toBe("done");
    expect((await s.files.state()).filesSent).toBe(sent + 1);
    expect((await cell.migration.files(T, s.id)).map((f) => f.purpose).at(-1)).toBe("delta");
  }, 60_000);
});

describe("FIN-MIG-01 the connector survives a Tally that is down, a missing company, a cut network, a moving Tally and a revoked key", () => {
  it("Tally down and company not loaded are reported to the manager without any name, and the next run recovers", async () => {
    const s = await setup();
    const port = tally.port;
    await tally.stop();
    expect(await syncOnce(await s.deps(), { now: true })).toBe("tally_unreachable");
    await tally.start(port);                                           // Tally is started again on the same port
    const d = await s.deps();
    tally.loaded.clear();
    expect(await syncOnce(d, { now: true })).toBe("company_not_loaded");
    expect((await as("GET", `/migrations/${s.id}/connectors`)).json()[0].status).toMatchObject({ state: "error", error: "company_not_loaded" });
    tally.loaded.set("Kaveri Traders", 100);
    expect(await syncOnce(d, { now: true })).toBe("done");
    expect((await as("GET", `/migrations/${s.id}/connectors`)).json()[0].status).toMatchObject({ state: "idle" });
  }, 60_000);

  it("the network is cut mid-upload: the run stops, and the next run sends only the parts that are missing", async () => {
    tally.bulk["2026-04"] = 24_000;                                    // a month of many MB: several parts
    const s = await setup();
    let puts = 0, cut = true;
    const flaky = async (url: string, init: Parameters<typeof viaApp>[1]) => {
      // Only the parts of the big month count: small files go in one part.
      const big = init.method === "PUT" && (init.body?.length ?? 0) === 4 * 1024 * 1024;
      if (big) { puts++; if (cut && puts > 1) throw new Error("connection reset"); }
      return viaApp(url, init);
    };
    expect(await syncOnce(await s.deps(flaky), { now: true })).toBe("network");
    const st = await s.files.state();
    expect(Object.keys(st.pending)).toHaveLength(1);
    expect(logs.some((l) => l.code === "network_retry")).toBe(true);

    cut = false; puts = 0;
    expect(await syncOnce(await s.deps(flaky), { now: true })).toBe("done");
    expect(logs.some((l) => l.code === "resumed")).toBe(true);
    const r = logs.find((l) => l.code === "resumed")!.fields as { received: number; of: number };
    expect(r.received).toBe(1);                                         // the first part had arrived before the cut
    expect(r.of).toBeGreaterThan(2);
    expect(puts).toBe(r.of - 2);                                        // only the missing parts were sent (the short last part is not counted)
    expect(Object.keys((await s.files.state()).pending)).toHaveLength(0);
    expect((await project(s.id)).vouchers.length).toBeGreaterThan(24_000);
  }, 120_000);

  it("a record changed while the sync ran: the pass is repeated and the new content is sent", async () => {
    const s = await setup();
    let changed = false;
    tally.onRequest = (_i, r) => {
      if (!changed && r.id === "Day Book") {
        changed = true;
        tally.vouchers[1]!.xml = tally.vouchers[1]!.xml.replace("<NARRATION>", "<NARRATION>late edit ");
        tally.loaded.set("Kaveri Traders", 150);
      }
    };
    expect(await syncOnce(await s.deps(), { now: true })).toBe("done");
    expect(logs.some((l) => l.code === "changed_during_sync")).toBe(true);
    const x = await cell.migration.extract(T, s.id);
    expect(x.vouchers.some((v) => v.narration.includes("late edit"))).toBe(true);
  }, 60_000);

  it("a revoked connector stops at once, sends nothing more and says so", async () => {
    const s = await setup();
    expect((await as("DELETE", `/migrations/${s.id}/connectors/${s.cfg.connectorId}`)).statusCode).toBe(200);
    expect(await syncOnce(await s.deps(), { now: true })).toBe("revoked");
    expect((await s.files.state()).revoked).toBe(true);
    const before = tally.requests.length;
    expect(await syncOnce(await s.deps(), { now: true })).toBe("revoked");
    expect(tally.requests.length).toBe(before);
    expect(await cell.migration.files(T, s.id)).toEqual([]);
  }, 60_000);

  it("waits outside the off-hours window unless told to run now", async () => {
    expect(inOffHours({ from: 22, to: 6 }, 23)).toBe(true);
    expect(inOffHours({ from: 22, to: 6 }, 3)).toBe(true);
    expect(inOffHours({ from: 22, to: 6 }, 12)).toBe(false);
    const s = await setup();
    tally.requests.length = 0;
    expect(await syncOnce(await s.deps(), { hour: 12 })).toBe("waiting_off_hours");
    expect(tally.requests).toHaveLength(0);
    expect(await syncOnce(await s.deps(), { hour: 23 })).toBe("done");
  }, 60_000);

  it("logs and the local files hold no names, amounts or key material that Kuber does not already hold", async () => {
    const all = JSON.stringify(logs);
    for (const secret of ["Sharma", "Kaveri", "Traders", "47200", "narration", "KC-"]) expect(all).not.toContain(secret);
    const s = await setup();
    await syncOnce(await s.deps(), { now: true });
    const state = await readFile(s.files.statePath, "utf8"), config = await readFile(s.files.configPath, "utf8");
    expect(state).not.toMatch(/Sharma|47200/);
    expect(config).not.toMatch(/PRIVATE|KC-/);
  }, 60_000);
});
