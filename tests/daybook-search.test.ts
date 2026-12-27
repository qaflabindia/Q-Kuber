/**
 * Day book search (transactions page): Day / Month / Quarter / Year windows on the fiscal calendar, the URL
 * form of a filter, and the core's search endpoint (every filter over the whole selection, keyset pages,
 * free text over sealed narrations, saved views).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { activeFilterCount, daybookWindow, filterFromParams, filterToParams, fiscalQuarterIn, normaliseViewQuery, rupeesToPaise, stepWindow, uuid, type DaybookFilter } from "@kuber/contracts";
import { buildServer, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, seedRates, signedInject, startCell } from "./helpers.ts";

describe("day book windows follow the fiscal calendar", () => {
  it("day and month", () => {
    expect(daybookWindow("day", "2026-11-02", 4)).toMatchObject({ from: "2026-11-02", to: "2026-11-02", label: "2 Nov 2026" });
    expect(daybookWindow("month", "2024-02-10", 4)).toMatchObject({ from: "2024-02-01", to: "2024-02-29", label: "Feb 2024" });
  });
  it.each([
    [4, "2026-11-02", "2026-10-01", "2026-12-31", "Q3 FY 2026-27"],
    [4, "2027-03-31", "2027-01-01", "2027-03-31", "Q4 FY 2026-27"],
    [4, "2026-04-01", "2026-04-01", "2026-06-30", "Q1 FY 2026-27"],
    [1, "2026-11-02", "2026-10-01", "2026-12-31", "Q4 FY 2026"],
    [7, "2026-07-15", "2026-07-01", "2026-09-30", "Q1 FY 2026-27"],
  ])("quarter, fiscal year starting month %s, on %s", (m, on, from, to, label) => {
    expect(daybookWindow("quarter", on, m)).toMatchObject({ from, to, label });
  });
  it("year is the fiscal year, and a transition year's last quarter ends with it", () => {
    expect(daybookWindow("year", "2026-11-02", 4)).toMatchObject({ from: "2026-04-01", to: "2027-03-31", label: "FY 2026-27" });
    // April year changed to January from 2027-01-01: FY 2026 runs Apr–Dec 2026 (9 months)
    const cal = { startMonth: 1, transitions: [{ from: "2027-01-01", startMonth: 1, previous: 4 }] };
    expect(daybookWindow("year", "2026-11-02", cal)).toMatchObject({ from: "2026-04-01", to: "2026-12-31" });
    expect(fiscalQuarterIn(cal, "2026-12-15")).toMatchObject({ from: "2026-10-01", to: "2026-12-31", quarter: 3 });
    expect(daybookWindow("quarter", "2027-02-01", cal)).toMatchObject({ from: "2027-01-01", to: "2027-03-31", label: "Q1 FY 2027" });
  });
  it("steps to the previous and next window", () => {
    const q = daybookWindow("quarter", "2026-11-02", 4);
    expect(stepWindow(q, -1, 4)).toMatchObject({ from: "2026-07-01", to: "2026-09-30" });
    expect(stepWindow(q, 1, 4)).toMatchObject({ from: "2027-01-01", to: "2027-03-31" });
    expect(stepWindow(daybookWindow("month", "2026-03-31", 4), 1, 4)).toMatchObject({ from: "2026-04-01", to: "2026-04-30" });
    expect(stepWindow(daybookWindow("day", "2026-03-01", 4), -1, 4)).toMatchObject({ from: "2026-02-28" });
    expect(stepWindow(daybookWindow("year", "2026-11-02", 4), -1, 4)).toMatchObject({ from: "2025-04-01", to: "2026-03-31" });
    expect(stepWindow(daybookWindow("custom", "2026-01-01", 4, { from: "2026-01-01", to: "2026-01-10" }), 1, 4)).toMatchObject({ from: "2026-01-11", to: "2026-01-20" });
    expect(() => daybookWindow("custom", "2026-01-01", 4, { from: "2026-02-01", to: "2026-01-01" })).toThrow();
    expect(() => daybookWindow("day", "2026-02-30", 4)).toThrow();
  });
});

describe("a filter's URL form", () => {
  it("round-trips and drops what it cannot read", () => {
    const f: DaybookFilter = { from: "2026-04-01", to: "2026-06-30", voucherTypes: ["payment", "receipt"], accounts: ["BANK"], parties: ["acme"],
      statuses: ["posted", "reversed"], minAmount: "100000", maxAmount: "5000000", currencies: ["USD"], dimensions: { costCentre: "CC-01" },
      q: "rent ref 42", by: "human", sort: "amount" };
    expect(filterFromParams(filterToParams(f))).toEqual(f);
    expect(filterFromParams(new URLSearchParams("vt=payment&vt=receipt,journal&vt=payment")).voucherTypes).toEqual(["payment", "receipt", "journal"]);
    expect(normaliseViewQuery("period=custom&df=2026-01-01&dt=2026-01-31&cursor=x&q=rent")).toBe("q=rent&period=custom&df=2026-01-01&dt=2026-01-31");
    expect(normaliseViewQuery("period=week&from=2026-01-01")).toBe("");
    expect(filterFromParams(new URLSearchParams("from=2026-02-30&status=draft,posted&min=12.5&cur=usd,xx&dim=nocolon&by=bot&sort=random&vt="))).toEqual({ statuses: ["posted"], currencies: ["USD"] });
    expect(activeFilterCount(f)).toBe(10);
    expect(activeFilterCount({ from: "2026-04-01", sort: "posted" })).toBe(0);
  });
  it("reads rupees as paise", () => {
    expect(rupeesToPaise("1,25,000.5")).toBe("12500050");
    expect(rupeesToPaise("₹ 450")).toBe("45000");
    expect(rupeesToPaise("12.345")).toBeUndefined();
    expect(rupeesToPaise("")).toBeUndefined();
  });
});

const T = "daybook", B = "main", P = "superuser:daybook";
let cell: Cell, db: { ownerUrl: string }, stop: () => Promise<void>, app: ReturnType<typeof buildServer>, send: ReturnType<typeof signedInject>;
const ids: Record<string, string> = {};
const post = async (key: string, date: string, narration: string, voucherType: string, amount: string, debit: string, credit: string,
  extra: { party?: string; dims?: Record<string, string>; fx?: { currency: string; amount: string; rate: string }; principal?: string } = {}) => {
  const journalId = (ids[key] = uuid());
  await cell.gl.execute(T, B, { kind: "PostJournal", journalId, txnDate: date, narration, voucherType, lines: [
    { accountId: debit, amount, dimensions: { ...(extra.dims ?? {}), memo: `${key} memo` }, ...(extra.party ? { partyId: extra.party } : {}) },
    { accountId: credit, amount: (-BigInt(amount)).toString(), dimensions: {},
      ...(extra.fx ? { fx: { currency: extra.fx.currency, amount: `-${extra.fx.amount}`, rate: extra.fx.rate, kind: "transaction" as const } } : {}) },
  ] }, { principal: extra.principal ?? P });
};
beforeAll(async () => {
  ({ cell, db, stop } = await startCell({ value: "2026-11-02" }));
  await enrol(cell, T, [P, "owner:other"]);
  await cell.gl.openBook(T, B, T, "freelancer", P);
  await post("rent", "2026-04-05", "Office rent April (ref RNT-04)", "payment", "4500000", "BIZEXP", "BANK", { dims: { project: "P-01" } });
  await post("fees", "2026-05-10", "Consulting fees May", "receipt", "12000000", "BANK", "FEES");
  await post("ink", "2026-05-10", "Printer ink", "payment", "45000", "BIZEXP", "CASH", { dims: { project: "P-02" } });
  await seedRates(cell, T, [["2026-07-20", "USD", "INR", "83.5"]]);
  await post("usd", "2026-07-20", "Software subscription", "payment", "835000", "BIZEXP", "BANK", { fx: { currency: "USD", amount: "10000", rate: "83.5" } });
  await post("tea", "2026-10-01", "Tea and snacks", "journal", "30000", "BIZEXP", "CASH");
  await post("old", "2025-12-15", "Last year's adjustment", "journal", "100000", "BIZEXP", "OPENING");
  await cell.settle();
  await cell.gl.execute(T, B, { kind: "ReverseJournal", journalId: ids.tea!, reversalJournalId: uuid(), reason: "duplicate" }, { principal: P });
  await cell.settle();
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, clock: () => "2026-11-02" });
  send = signedInject(app);
});
afterAll(async () => { await app?.close(); await stop?.(); });
const get = (qs: string, principal = P) => send({ tenant: T, principal, method: "GET", url: `/v1/tenants/${T}/books/${B}/journals/search?${qs}` });
const narrs = (r: { json: () => { items: { narration: string }[] } }) => r.json().items.map((j) => j.narration);

describe("the day book search endpoint", () => {
  it("filters by period, voucher type, account, dimension and amount over the whole selection", async () => {
    const fy = await get("from=2026-04-01&to=2027-03-31");
    expect(fy.statusCode).toBe(200);
    expect(fy.json().items.map((j: { txn_date: string }) => j.txn_date)).toEqual([...fy.json().items.map((j: { txn_date: string }) => j.txn_date)].sort().reverse());
    expect(fy.json().summary.count).toBe(6);
    expect(fy.json().facets.voucherTypes).toEqual(expect.arrayContaining([{ type: "payment", count: 3 }]));
    expect(fy.json().facets.currencies).toEqual(["USD"]);
    expect(narrs(await get("from=2026-04-01&to=2027-03-31&vt=payment&acct=CASH"))).toEqual(["Printer ink"]);
    expect(narrs(await get("dim=project:P-01"))).toEqual(["Office rent April (ref RNT-04)"]);
    expect(narrs(await get("min=1000000&max=50000000"))).toEqual(["Consulting fees May", "Office rent April (ref RNT-04)"]);
    expect(narrs(await get("from=2026-04-01&to=2027-03-31&sort=amount&limit=2"))).toEqual(["Consulting fees May", "Office rent April (ref RNT-04)"]);
  });
  it("filters by status, currency and who recorded it", async () => {
    const reversed = await get("status=reversed");
    expect(narrs(reversed)).toEqual(["Tea and snacks"]);
    expect(reversed.json().items[0].reversed_by).toBeTruthy();
    expect((await get("status=reversal")).json().items).toHaveLength(1);
    const usd = await get("cur=USD");
    expect(narrs(usd)).toEqual(["Software subscription"]);
    expect(usd.json().items[0].currencies).toEqual(["USD"]);
    expect(usd.json().items[0].lines[1].fx).toMatchObject({ currency: "USD", amount: "-10000", rate: "83.5" });
    expect(narrs(await get("cur=INR&from=2026-07-01&to=2026-07-31"))).toEqual([]);
    expect((await get("by=agent")).json().items).toHaveLength(0);
    expect((await get("by=human")).json().summary.count).toBe(7);
  });
  it("matches free text in sealed narrations, references, memos, account names and amounts", async () => {
    expect(narrs(await get("q=rnt-04"))).toEqual(["Office rent April (ref RNT-04)"]);
    expect(narrs(await get("q=ink%20memo"))).toEqual(["Printer ink"]);
    expect(narrs(await get("q=1,20,000"))).toEqual(["Consulting fees May"]);
    const q = await get("q=snacks");
    expect(q.json().summary).toBeNull();
    expect(q.json().scanned).toBeGreaterThan(0);
  });
  it("pages with a cursor, with and without free text, never repeating or skipping", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r = await get(`limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      seen.push(...r.json().items.map((j: { journal_id: string }) => j.journal_id));
      cursor = r.json().next;
    } while (cursor);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
    const text: string[] = [];
    cursor = null;
    do {
      const r = await get(`q=memo&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      text.push(...narrs(r));
      cursor = r.json().next;
    } while (cursor);
    expect(text).toHaveLength(7); // the reversal repeats its original's memo
  });
  it("fills the original currency of lines projected before it was kept, once per book", async () => {
    const owner = postgres(db.ownerUrl, { max: 1, onnotice: () => undefined });
    try {
      await owner`UPDATE reporting.lines SET fx = NULL WHERE tenant_id = ${T}`;
      await owner`DELETE FROM reporting.daybook_backfills WHERE tenant_id = ${T}`;
    } finally { await owner.end(); }
    (cell.reporting as unknown as { fxBackfilled: Set<string> }).fxBackfilled.clear();
    const usd = await get("cur=USD");
    expect(narrs(usd)).toEqual(["Software subscription"]);
    expect(usd.json().items[0].lines[1].fx).toMatchObject({ currency: "USD", rate: "83.5" });
    expect(await cell.reporting.backfillLineFx(T, B)).toBe(0);
  });
  it("refuses malformed input instead of ignoring it", async () => {
    for (const qs of ["from=2026-02-30", "from=2026-10-01&to=2026-09-01", "min=500&max=100", "cursor=bad"]) expect((await get(qs)).statusCode).toBe(400);
  });
  it("saves named views per member, shares them, and only the owner deletes", async () => {
    const url = `/v1/tenants/${T}/books/${B}/journal-views`;
    const made = await send({ tenant: T, principal: P, method: "POST", url, payload: { name: "Cash payments", query: "vt=payment&acct=CASH&cursor=x&junk=1&period=month&on=2026-01-01&from=2026-01-01" } });
    expect(made.statusCode).toBe(201);
    expect(made.json().query).toBe("vt=payment&acct=CASH&period=month");
    await send({ tenant: T, principal: P, method: "POST", url, payload: { name: "cash payments", query: "vt=payment" } });
    await send({ tenant: T, principal: P, method: "POST", url, payload: { name: "Team: USD", query: "cur=USD", shared: true } });
    const mine = (await send({ tenant: T, principal: P, method: "GET", url })).json();
    expect(mine.map((v: { name: string }) => v.name)).toEqual(["cash payments", "Team: USD"]);
    const theirs = (await send({ tenant: T, principal: "owner:other", method: "GET", url })).json();
    expect(theirs.map((v: { name: string }) => v.name)).toEqual(["Team: USD"]);
    expect((await send({ tenant: T, principal: "owner:other", method: "DELETE", url: `${url}/${theirs[0].viewId}` })).statusCode).toBe(404);
    expect((await send({ tenant: T, principal: P, method: "DELETE", url: `${url}/${theirs[0].viewId}` })).statusCode).toBe(204);
  });
});

describe("the day book page URL", async () => {
  const { coreQuery, daybookHref, foreignMajor, readDaybookUrl } = await import("../apps/web/src/lib/daybook.ts");
  const ctx = { from: "2026-04-01", to: "2026-11-02", today: "2026-11-02", spec: 4 };
  it("opens on the selected accounting period, and reads Day / Month / Quarter / Year / custom windows", () => {
    expect(readDaybookUrl(new URLSearchParams(""), ctx).window).toMatchObject({ kind: "selected", from: "2026-04-01", to: "2026-11-02" });
    expect(readDaybookUrl(new URLSearchParams("period=quarter&on=2026-08-15"), ctx).window).toMatchObject({ from: "2026-07-01", to: "2026-09-30" });
    expect(readDaybookUrl(new URLSearchParams("period=month"), ctx).window).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
    expect(readDaybookUrl(new URLSearchParams("period=custom&df=2026-05-01&dt=2026-05-07"), ctx).window).toMatchObject({ from: "2026-05-01", to: "2026-05-07" });
    expect(readDaybookUrl(new URLSearchParams("period=custom&df=2026-05-09&dt=2026-05-07"), ctx).window.kind).toBe("selected");
    // the accounting toolbar was just applied on this page: its period wins
    expect(readDaybookUrl(new URLSearchParams("period=day&preset=fy"), ctx).window.kind).toBe("selected");
  });
  it("writes the same state back, and sends the core the window's dates", () => {
    const s = readDaybookUrl(new URLSearchParams("period=year&on=2026-11-02&vt=payment&q=rent&from=2020-01-01&cursor=abc"), ctx);
    expect(s.filter.from).toBeUndefined();
    expect(daybookHref(s.window, s.filter)).toBe("?vt=payment&q=rent&period=year&on=2026-11-02");
    const q = coreQuery(s);
    expect([q.get("from"), q.get("to"), q.get("vt"), q.get("cursor"), q.get("limit")]).toEqual(["2026-04-01", "2027-03-31", "payment", "abc", "50"]);
    expect(daybookHref({ kind: "selected", on: "2026-11-02", from: "x", to: "y" }, {})).toBe("?");
  });
  it("shows foreign amounts in major units", () => {
    expect(foreignMajor("-10000", "USD")).toBe("-100.00");
    expect(foreignMajor("500", "JPY")).toBe("500");
  });
});
