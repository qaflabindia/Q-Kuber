/**
 * ORG-01: organisation settings carry their fiscal year and organisation type onto existing books, through
 * each book's own commands. On a book with a locked or closed period, the new start month takes effect after
 * a shorter transition year and the new layout from the next open period, so nothing locked is re-cut; a
 * personal book never becomes a business book.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { bookStream, GeneralLedger } from "@kuber/gl";
import { applyOrganisationToBooks, type BookConfigView, type BookSettingsApi } from "../apps/web/src/lib/server/organisation-books.ts";
import { accountingPeriod, fiscalCalendarOf, fiscalYearIn } from "@kuber/contracts";
import { financialYear } from "@kuber/ops";
import { periodIn } from "../apps/core/src/copilot/router.ts";
import { CORE_AUTH_SECRET, enrol, signed, startCell } from "./helpers.ts";

const T = "orgbk", OWNER = "owner:orgbk", PREPARER = "preparer:orgbk";
const clock = { value: "2026-10-20" };
let cell: Cell, stop: () => Promise<void>;
const events = async (book: string, type: string) => (await cell.store.readStream(T, bookStream(T, book))).filter((e) => e.type === type);
const post = (book: string, id: string, date: string, amount: string) => cell.gl.execute(T, book, { kind: "PostJournal", journalId: id, txnDate: date,
  narration: "Grant received", voucherType: "receipt", lines: [{ accountId: "BANK", amount, dimensions: {} }, { accountId: "OPENING", amount: `-${amount}`, dimensions: {} }] }, { principal: OWNER });

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [OWNER, PREPARER]);
});
afterAll(async () => { await stop(); });

describe("ORG-01 fiscal year on an existing book", () => {
  it("changes the year the book's statements are cut on, records who changed it and from what, and survives a rebuild", async () => {
    await cell.gl.openBook(T, "fy", T, "company", OWNER, { framework: "Schedule III Division I" });
    await post("fy", "fy-1", "2026-02-10", "500000");
    await cell.settle();
    expect((await cell.gl.state(T, "fy")).config.fiscalYearStartMonth).toBe(4);

    await cell.gl.execute(T, "fy", { kind: "SetFiscalYear", fiscalYearStartMonth: 1, reason: "organisation settings" }, { principal: OWNER });
    expect((await cell.gl.state(T, "fy")).config.fiscalYearStartMonth).toBe(1);
    expect((await events("fy", "BookFiscalYearSet"))[0]!.data).toMatchObject({ fiscalYearStartMonth: 1, previous: 4, reason: "organisation settings" });
    const notes = JSON.stringify(await cell.reporting.fin.statements(T, "fy", { from: "2026-01-01", to: "2026-10-20" }));
    expect(notes).toMatch(/fiscal year starts in month 1/);

    const fresh = new GeneralLedger(cell.store, { snapshotEvery: 0 });
    expect((await fresh.state(T, "fy")).config.fiscalYearStartMonth).toBe(1);
  });

  it("setting the same month records nothing; a bad month or a person without authority is refused", async () => {
    await cell.gl.execute(T, "fy", { kind: "SetFiscalYear", fiscalYearStartMonth: 1 }, { principal: OWNER });
    expect(await events("fy", "BookFiscalYearSet")).toHaveLength(1);
    await expect(cell.gl.execute(T, "fy", { kind: "SetFiscalYear", fiscalYearStartMonth: 13 }, { principal: OWNER })).rejects.toThrow(/1 to 12/);
    await expect(cell.gl.execute(T, "fy", { kind: "SetFiscalYear", fiscalYearStartMonth: 7 }, { principal: PREPARER })).rejects.toThrow(/only a superuser, owner or controller/);
  });

  it("on a locked book takes effect after a transition year, so the locked year keeps its boundaries", async () => {
    await cell.gl.openBook(T, "fy-locked", T, "company", OWNER, { framework: "Schedule III Division I" });
    await post("fy-locked", "fl-1", "2026-05-10", "100000");
    await cell.gl.execute(T, "fy-locked", { kind: "LockPeriod", periodEnd: "2026-09-30", level: "soft" } as never, { principal: OWNER });
    await cell.gl.execute(T, "fy-locked", { kind: "SetFiscalYear", fiscalYearStartMonth: 1, reason: "group reports on calendar years" }, { principal: OWNER });
    const c = (await cell.gl.state(T, "fy-locked")).config;
    expect(c.fiscalYearStartMonth).toBe(1);
    expect(c.fiscalYearTransitions).toEqual([{ from: "2027-01-01", startMonth: 1, previous: 4 }]);
    expect((await events("fy-locked", "BookFiscalYearSet"))[0]!.data).toMatchObject({ effectiveFrom: "2027-01-01", lockedThrough: "2026-09-30", previous: 4 });
    expect(fiscalYearIn(fiscalCalendarOf(c), "2026-06-30")).toMatchObject({ from: "2026-04-01", to: "2026-12-31", transition: true, months: 9 });
    expect(fiscalYearIn(fiscalCalendarOf(c), "2025-06-30")).toMatchObject({ from: "2025-04-01", to: "2026-03-31", transition: false });
    expect(fiscalYearIn(fiscalCalendarOf(c), "2027-06-30")).toMatchObject({ from: "2027-01-01", to: "2027-12-31", label: "FY 2027" });
    await cell.settle();
    const bundle = JSON.stringify(await cell.reporting.fin.statements(T, "fy-locked", { from: "2026-04-01", to: "2026-11-30" }));
    expect(bundle).toMatch(/FY 2026 \(transition, 9 months\)/);
    expect((await new GeneralLedger(cell.store, { snapshotEvery: 0 }).state(T, "fy-locked")).config.fiscalYearTransitions).toEqual(c.fiscalYearTransitions);
  });

  it("asking again records nothing, and going back to April before the change is reached drops it", async () => {
    await cell.gl.execute(T, "fy-locked", { kind: "SetFiscalYear", fiscalYearStartMonth: 1 }, { principal: OWNER });
    expect(await events("fy-locked", "BookFiscalYearSet")).toHaveLength(1);
    await cell.gl.execute(T, "fy-locked", { kind: "SetFiscalYear", fiscalYearStartMonth: 4 }, { principal: OWNER });
    const c = (await cell.gl.state(T, "fy-locked")).config;
    expect(c.fiscalYearStartMonth).toBe(4);
    expect(c.fiscalYearTransitions).toEqual([]);
    expect(fiscalYearIn(fiscalCalendarOf(c), "2026-06-30")).toMatchObject({ from: "2026-04-01", to: "2027-03-31", transition: false });
  });

  it("a change to a month just after the lock waits for its next occurrence; the year running then is cut short", async () => {
    await cell.gl.openBook(T, "fy-sep", T, "company", OWNER);
    await cell.gl.execute(T, "fy-sep", { kind: "LockPeriod", periodEnd: "2026-09-30", level: "hard" } as never, { principal: OWNER });
    await cell.gl.execute(T, "fy-sep", { kind: "SetFiscalYear", fiscalYearStartMonth: 9 }, { principal: OWNER });
    const cal = fiscalCalendarOf((await cell.gl.state(T, "fy-sep")).config);
    expect(cal.transitions).toEqual([{ from: "2027-09-01", startMonth: 9, previous: 4 }]);
    expect(fiscalYearIn(cal, "2026-12-01")).toMatchObject({ from: "2026-04-01", to: "2027-03-31", transition: false });
    expect(fiscalYearIn(cal, "2027-05-01")).toMatchObject({ from: "2027-04-01", to: "2027-08-31", transition: true, months: 5 });
    expect(fiscalYearIn(cal, "2027-10-01")).toMatchObject({ from: "2027-09-01", to: "2028-08-31", label: "FY 2027-28" });
  });
});

describe("ORG-01 a transition year in every period picker", () => {
  const cal = { startMonth: 1, transitions: [{ from: "2027-01-01", startMonth: 1, previous: 4 }] };
  it("year, year to date, quarters and last year follow the transition", () => {
    expect(accountingPeriod({ preset: "fy" }, "2026-11-15", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31", fiscalYearStartMonth: 4 });
    expect(accountingPeriod({ preset: "last_fy" }, "2026-11-15", cal)).toMatchObject({ from: "2025-04-01", to: "2026-03-31" });
    expect(accountingPeriod({ preset: "last_fy" }, "2027-02-10", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31", fiscalYearStartMonth: 1 });
    expect(accountingPeriod({ preset: "qtd" }, "2027-02-10", cal)).toMatchObject({ from: "2027-01-01", to: "2027-02-10" });
    expect(accountingPeriod({ preset: "last_quarter" }, "2027-02-10", cal)).toMatchObject({ from: "2026-10-01", to: "2026-12-31" });
    expect(accountingPeriod({ preset: "ytd" }, "2026-11-15", cal).fiscalCalendar).toEqual(cal);
    // a plain start month behaves as before
    expect(accountingPeriod({ preset: "last_quarter" }, "2026-05-10", 4)).toMatchObject({ from: "2026-01-01", to: "2026-03-31" });
    expect(accountingPeriod({ preset: "fy" }, "2026-05-10", 4)).toMatchObject({ from: "2026-04-01", to: "2027-03-31" });
  });
  it("the agent's period words follow it too", () => {
    expect(periodIn("show last fy", "2027-02-10", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31" });
    expect(periodIn("this financial year", "2026-11-15", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31" });
    expect(periodIn("FY 2026-27", "2027-02-10", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31" });
    expect(periodIn("q1", "2027-02-10", cal)).toMatchObject({ from: "2027-01-01", to: "2027-03-31" });
    expect(financialYear("2026-12-31", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31" });
  });
});

describe("ORG-01 organisation type on an existing book", () => {
  it("a company book that becomes a not-for-profit reports income and expenditure and accumulated funds", async () => {
    await cell.gl.openBook(T, "npo", T, "company", OWNER, { framework: "Schedule III Division I" });
    await post("npo", "npo-1", "2026-05-01", "250000");
    await cell.settle();
    const before = await cell.reporting.fin.statements(T, "npo", { from: "2026-04-01", to: "2026-10-20" });
    expect(JSON.stringify(before.statements.profitAndLoss)).toMatch(/Statement of profit and loss/);

    await cell.gl.execute(T, "npo", { kind: "SetEntityType", entityType: "nonprofit", reason: "organisation settings" }, { principal: OWNER });
    await cell.settle();
    const after = await cell.reporting.fin.statements(T, "npo", { from: "2026-04-01", to: "2026-10-20" });
    const pl = JSON.stringify(after.statements.profitAndLoss), bs = JSON.stringify(after.statements.balanceSheet);
    expect(pl).toMatch(/Income and expenditure statement/);
    expect(pl).toMatch(/Surplus \/ \(deficit\) for the period/);
    expect(bs).toMatch(/accumulated funds/);
    expect((await events("npo", "BookEntityTypeSet"))[0]!.data).toMatchObject({ entityType: "nonprofit", previous: "company" });
    expect((await new GeneralLedger(cell.store, { snapshotEvery: 0 }).state(T, "npo")).config.entityType).toBe("nonprofit");
  });

  it("refuses an unknown type, a personal book and a person without authority", async () => {
    await expect(cell.gl.execute(T, "npo", { kind: "SetEntityType", entityType: "household" }, { principal: OWNER })).rejects.toThrow(/entity type is one of/);
    await cell.gl.openBook(T, "home", T, "individual", OWNER);
    await expect(cell.gl.execute(T, "home", { kind: "SetEntityType", entityType: "company" }, { principal: OWNER })).rejects.toThrow(/personal book/);
    // Setup says the type again after opening the book: for a personal book that is no change, not a refusal.
    await cell.gl.openBook(T, "flat", T, "household", OWNER);
    for (const [book, entityType] of [["home", "individual"], ["flat", "household"]] as const) {
      await expect(cell.gl.execute(T, book, { kind: "SetEntityType", entityType }, { principal: OWNER }), entityType).resolves.toBeDefined();
      expect(await events(book, "BookEntityTypeSet"), entityType).toHaveLength(0);
    }
    await expect(cell.gl.execute(T, "home", { kind: "SetEntityType", entityType: "household" }, { principal: OWNER })).rejects.toThrow(/entity type is one of/);
    await expect(cell.gl.execute(T, "home", { kind: "SetEntityType", entityType: "individual" }, { principal: PREPARER })).rejects.toThrow(/only a superuser, owner or controller/);
    await expect(cell.gl.execute(T, "npo", { kind: "SetEntityType", entityType: "company" }, { principal: PREPARER })).rejects.toThrow(/only a superuser, owner or controller/);
  });

  it("on a locked book, locked periods keep the layout they were certified with and later periods take the new one", async () => {
    await cell.gl.openBook(T, "npo-l", T, "company", OWNER, { framework: "Schedule III Division I" });
    await post("npo-l", "nl-1", "2026-05-01", "300000");
    await cell.gl.execute(T, "npo-l", { kind: "LockPeriod", periodEnd: "2026-09-30", level: "soft" } as never, { principal: OWNER });
    await cell.gl.execute(T, "npo-l", { kind: "SetEntityType", entityType: "nonprofit" }, { principal: OWNER });
    await cell.settle();
    expect((await cell.gl.state(T, "npo-l")).config.entityTypeChanges).toEqual([{ from: "2026-10-01", entityType: "nonprofit", previous: "company" }]);
    const locked = await cell.reporting.fin.statements(T, "npo-l", { from: "2026-04-01", to: "2026-09-30" });
    const open = await cell.reporting.fin.statements(T, "npo-l", { from: "2026-04-01", to: "2026-10-31" });
    expect(JSON.stringify(locked.statements.profitAndLoss)).toMatch(/Statement of profit and loss/);
    expect(JSON.stringify(open.statements.profitAndLoss)).toMatch(/Income and expenditure statement/);
    // back to company before October is locked: only the pending change goes
    await cell.gl.execute(T, "npo-l", { kind: "SetEntityType", entityType: "company" }, { principal: OWNER });
    expect((await cell.gl.state(T, "npo-l")).config).toMatchObject({ entityType: "company", entityTypeChanges: [] });
  });

  it("is served over HTTP with the book's configuration in the framework view", async () => {
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
    try {
      const call = async (method: "GET" | "POST", url: string, principal: string, payload?: unknown) =>
        app.inject(signed({ method, url, headers: { "x-kuber-tenant": T, "x-kuber-principal": principal }, ...(payload ? { payload } : {}) }));
      await cell.gl.openBook(T, "http", T, "company", OWNER);
      expect((await call("GET", `/v1/tenants/${T}/books/http/framework`, OWNER)).json())
        .toMatchObject({ fiscalYearStartMonth: 4, entityType: "company", purpose: "business", basis: "statutory", locked: false });
      expect((await call("POST", `/v1/tenants/${T}/books/http/fiscal-year`, PREPARER, { fiscalYearStartMonth: 1 })).statusCode).toBe(403);
      const fy = await call("POST", `/v1/tenants/${T}/books/http/fiscal-year`, OWNER, { fiscalYearStartMonth: 1 });
      expect(fy.statusCode).toBe(201);
      expect(fy.json()).toEqual({ fiscalYearStartMonth: 1, transitions: [] });
      expect((await call("POST", `/v1/tenants/${T}/books/http/fiscal-year`, OWNER, { fiscalYearStartMonth: 0 })).statusCode).toBe(400);
      const et = await call("POST", `/v1/tenants/${T}/books/http/entity-type`, OWNER, { entityType: "government" });
      expect(et.statusCode).toBe(201);
      expect(et.json()).toEqual({ entityType: "government" });
      const locked = await call("POST", `/v1/tenants/${T}/books/fy-sep/fiscal-year`, OWNER, { fiscalYearStartMonth: 1 });
      expect(locked.statusCode).toBe(201);
      expect(locked.json()).toEqual({ fiscalYearStartMonth: 1, transitions: [{ from: "2027-01-01", startMonth: 1, previous: 4 }] });
    } finally { await app.close(); }
  });
});

describe("ORG-01 saving organisation settings applies them to every book it can", () => {
  const info = (o: Partial<BookConfigView>): BookConfigView => ({ framework: "Schedule III", locked: false,
    fiscalYearStartMonth: 4, entityType: "company", purpose: "business", basis: "statutory", ...o });
  const fake = (books: Record<string, BookConfigView>, refuse: string[] = []) => {
    const calls: string[] = [];
    const api: BookSettingsApi = {
      books: async () => Object.keys(books).map((book_id) => ({ book_id })),
      frameworkInfo: async (b) => books[b]!,
      setFramework: async (b, f) => { calls.push(`${b} framework ${f}`); },
      setFiscalYear: async (b, m) => { if (refuse.includes(b)) throw new Error("the ledger refused it"); calls.push(`${b} fy ${m}`);
        return books[b]!.locked ? { transitions: [{ from: "2027-01-01", startMonth: m, previous: 4 }] } : { transitions: [] }; },
      setEntityType: async (b, t) => { calls.push(`${b} type ${t}`); },
    };
    return { api, calls };
  };

  it("changes books, keeps a locked book's framework, leaves personal and unchanged books alone, and keeps a consolidation book's type", async () => {
    const { api, calls } = fake({
      main: info({}), branch: info({ fiscalYearStartMonth: 1 }), closed: info({ locked: true }), home: info({ purpose: "personal" }),
      group: info({ basis: "consolidation" }), same: info({ framework: "Ind AS", fiscalYearStartMonth: 1, entityType: "nonprofit" }),
    });
    const notes = await applyOrganisationToBooks(api, { framework: "Ind AS", fiscalYearStartMonth: 1 }, "nonprofit");
    expect(calls).toEqual(["main framework Ind AS", "main fy 1", "main type nonprofit", "branch framework Ind AS", "branch type nonprofit",
      "closed fy 1", "closed type nonprofit", "group framework Ind AS", "group fy 1"]);
    expect(notes.join(" ")).toMatch(/The book main now reports under Ind AS, and has a fiscal year starting 1 January, and reports as a not-for-profit\./);
    expect(notes.join(" ")).toMatch(/The book closed stays on Schedule III: a period there is locked or closed, and moving it to Ind AS is a first-time adoption/);
    expect(notes.join(" ")).toMatch(/The book closed now has a fiscal year starting 1 January from 2027-01-01, after a transition year ending the day before, and reports as a not-for-profit \(from its next open period/);
    expect(notes.join(" ")).not.toMatch(/home|same/);
  });

  it("reports a refusal for one change and still makes the others", async () => {
    const { api, calls } = fake({ a: info({}) }, ["a"]);
    const notes = await applyOrganisationToBooks(api, { framework: "Schedule III", fiscalYearStartMonth: 7 }, "trading");
    expect(calls).toEqual([]);
    expect(notes).toEqual(["The book a was not changed so that it has a fiscal year starting 1 July: the ledger refused it."]);
  });
});
