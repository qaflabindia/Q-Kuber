/**
 * FIN-MDM-01: a book opened without an accounting framework ("unspecified") has no mapped statements. A controller can
 * set the framework afterwards, until a period is locked or closed (the mapping is part of what a close certifies).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { bookStream, GeneralLedger } from "@kuber/gl";
import { CORE_AUTH_SECRET, enrol, signed, startCell } from "./helpers.ts";

const T = "fw", OWNER = "owner:fw", PREPARER = "preparer:fw";
const clock = { value: "2026-10-20" };
let cell: Cell, stop: () => Promise<void>;
const events = async (book: string) => (await cell.store.readStream(T, bookStream(T, book))).filter((e) => e.type === "BookFrameworkSet");
const bundle = (book: string) => cell.reporting.fin.statements(T, book, { from: "2026-04-01", to: "2026-10-20" });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER, PREPARER]);
});
afterAll(async () => { await stop(); });

describe("FIN-MDM-01 setting the accounting framework after a book is opened", () => {
  it("a book opened without one has no mapped statements, and setting one makes them available as preliminary", async () => {
    await cell.gl.openBook(T, "a", T, "freelancer", OWNER);
    await cell.gl.execute(T, "a", { kind: "PostJournal", journalId: "a-1", txnDate: "2026-10-01", narration: "Opening", voucherType: "opening",
      lines: [{ accountId: "BANK", amount: "10000000", dimensions: {} }, { accountId: "OPENING", amount: "-10000000", dimensions: {} }] }, { principal: OWNER });
    await cell.settle();
    expect((await cell.gl.state(T, "a")).config.framework).toBe("unspecified");
    const before = await bundle("a");
    expect(JSON.stringify(before)).toMatch(/no statement mapping serves the book's framework \\"unspecified\\"/);

    await cell.gl.execute(T, "a", { kind: "SetFramework", framework: "Schedule III Division I", reason: "company books" }, { principal: OWNER });
    await cell.settle();
    expect((await cell.gl.state(T, "a")).config.framework).toBe("Schedule III Division I");
    const after = await bundle("a");
    expect(JSON.stringify(after)).not.toMatch(/no statement mapping serves/);
    expect(JSON.stringify(after)).toMatch(/preliminary|illustrative/i);          // the mapping is illustrative until a CA approves it
    expect(await events("a")).toHaveLength(1);
    expect((await events("a"))[0]!.data).toMatchObject({ framework: "Schedule III Division I", previous: "unspecified", reason: "company books" });
  });

  it("the framework survives a rebuild of the book from its events", async () => {
    const fresh = new GeneralLedger(cell.store, { snapshotEvery: 0 });             // no snapshot: a full replay
    expect((await fresh.state(T, "a")).config.framework).toBe("Schedule III Division I");
  });

  it("setting the same framework, with different spacing, records nothing", async () => {
    await cell.gl.execute(T, "a", { kind: "SetFramework", framework: "  Schedule III Division I " }, { principal: OWNER });
    expect(await events("a")).toHaveLength(1);
  });

  it("only a superuser, owner or controller may set it; an empty or over-long label is refused", async () => {
    await cell.gl.openBook(T, "b", T, "company", OWNER);
    await expect(cell.gl.execute(T, "b", { kind: "SetFramework", framework: "Ind AS" }, { principal: PREPARER })).rejects.toThrow(/only a superuser, owner or controller/);
    await expect(cell.gl.execute(T, "b", { kind: "SetFramework", framework: "   " }, { principal: OWNER })).rejects.toThrow(/1 to 60 characters/);
    await expect(cell.gl.execute(T, "b", { kind: "SetFramework", framework: "x".repeat(61) }, { principal: OWNER })).rejects.toThrow(/1 to 60 characters/);
    expect(await events("b")).toHaveLength(0);
  });

  it("is refused once a period is locked, because the mapping was certified with it", async () => {
    await cell.gl.openBook(T, "c", T, "company", OWNER);
    await cell.gl.execute(T, "c", { kind: "LockPeriod", periodEnd: "2026-09-30", level: "soft" } as never, { principal: OWNER });
    await expect(cell.gl.execute(T, "c", { kind: "SetFramework", framework: "AS (ICAI)" }, { principal: OWNER })).rejects.toThrow(/locked or closed/);
    expect((await cell.gl.state(T, "c")).config.framework).toBe("unspecified");
  });

  it("is served over HTTP: options come from the mappings that exist, a person without the permission is refused, and a locked book says so", async () => {
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
    try {
      const call = async (method: "GET" | "POST", url: string, principal: string, payload?: unknown) =>
        app.inject(signed({ method, url, headers: { "x-kuber-tenant": T, "x-kuber-principal": principal }, ...(payload ? { payload } : {}) }));
      await cell.gl.openBook(T, "d", T, "company", OWNER);

      const got = await call("GET", `/v1/tenants/${T}/books/d/framework`, OWNER);
      expect(got.statusCode).toBe(200);
      expect(got.json()).toMatchObject({ framework: "unspecified", mapped: false, locked: false });
      expect(got.json().options.map((o: { label: string }) => o.label)).toEqual(expect.arrayContaining(["AS (ICAI)", "Schedule III", "Schedule III Division I"]));
      expect(got.json().options[0]).toMatchObject({ status: "illustrative" });

      expect((await call("POST", `/v1/tenants/${T}/books/d/framework`, PREPARER, { framework: "AS (ICAI)" })).statusCode).toBe(403);
      const set = await call("POST", `/v1/tenants/${T}/books/d/framework`, OWNER, { framework: "AS (ICAI)", reason: "small company" });
      expect(set.statusCode).toBe(201);
      expect(set.json()).toEqual({ framework: "AS (ICAI)", mapped: true });
      expect((await call("POST", `/v1/tenants/${T}/books/d/framework`, OWNER, { framework: "" })).statusCode).toBe(400);

      expect((await call("POST", `/v1/tenants/${T}/books/c/framework`, OWNER, { framework: "Ind AS" })).statusCode).toBe(422);              // a rule of the ledger, like every other refusal
      expect((await call("GET", `/v1/tenants/${T}/books/c/framework`, OWNER)).json()).toMatchObject({ locked: true });
    } finally { await app.close(); }
  });
});
