/**
 * Governed recurring cash flows proposed from repeated confirmed payment messages (docs/Mobile-Web-Parity-Plan.md,
 * open work item 1). A payment message (SMS, notification, email) shared explicitly by a person posts a provisional
 * entry; a bank statement confirms it. Three or more confirmed captures of the same amount to the same payee on a steady
 * weekly or monthly rhythm are proposed as a recurring forecast assumption. Nothing changes until a person with
 * cash.manage accepts it, and then it is projected cash only: never a journal, never counted as bank cash.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { detectRecurring, monthDate, payeeKey, type ConfirmedCapture } from "@kuber/cash";
import { buildServer, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, signed, startCell } from "./helpers.ts";

const req = (method: string, url: string, principal: string, payload?: unknown) =>
  signed({ method, url, headers: { "x-kuber-tenant": T, "x-kuber-principal": principal }, payload });

// ---------------------------------------------------------------- the rules, pure
const cap = (journalId: string, txnDate: string, extra: Partial<ConfirmedCapture> = {}): ConfirmedCapture => ({
  journalId, txnDate, direction: "out", amount: 2_500_000n, cashAccount: "BANK", counterAccount: "RENT", partyId: null, payee: "Sharma Estates", channel: "sms", ...extra });

describe("recurring proposals: the rules", () => {
  it("three consecutive months on a steady day, same amount and payee, are one monthly proposal starting at the next date", () => {
    const [p, ...rest] = detectRecurring("main", [cap("j1", "2026-07-05"), cap("j2", "2026-08-04"), cap("j3", "2026-09-06")], "2026-09-20");
    expect(rest).toHaveLength(0);
    expect(p).toMatchObject({ recurrence: "monthly", direction: "out", amount: "2500000", cashAccount: "BANK", counterAccount: "RENT", payee: "Sharma Estates",
      nextDate: "2026-10-06", day: 6, occurrences: 3, firstDate: "2026-07-05", lastDate: "2026-09-06", confidence: "medium" });
    expect(p!.evidence.map((e) => e.journalId)).toEqual(["j1", "j2", "j3"]);
    expect(p!.description).toBe("Pay ₹25,000 to Sharma Estates every month (seen 3 times in confirmed payment messages)");
    // the id is the pattern's, not the evidence's: a fourth month keeps it, so a decision on it stands
    const again = detectRecurring("main", [cap("j1", "2026-07-05"), cap("j2", "2026-08-04"), cap("j3", "2026-09-06"), cap("j4", "2026-10-05")], "2026-10-20");
    expect(again[0]!.proposalId).toBe(p!.proposalId);
  });

  it("month ends are one day; an exact day is high confidence; Indian digit grouping in the description", () => {
    const [p] = detectRecurring("main", [cap("a", "2026-01-31", { amount: 123_456_700n }), cap("b", "2026-02-28", { amount: 123_456_700n }), cap("c", "2026-03-31", { amount: 123_456_700n })], "2026-04-10");
    expect(p).toMatchObject({ day: "last", nextDate: "2026-04-30", confidence: "high" });
    expect(p!.description).toContain("₹12,34,567");
    expect(monthDate("2026-01-31", 1, 31)).toBe("2026-02-28");
  });

  it("weekly rhythm: every 7 days (±1)", () => {
    const [p] = detectRecurring("main", [cap("a", "2026-09-01", { direction: "in", payee: "Cafe Lease" }), cap("b", "2026-09-08", { direction: "in", payee: "Cafe Lease" }),
      cap("c", "2026-09-16", { direction: "in", payee: "Cafe Lease" })], "2026-09-18");
    expect(p).toMatchObject({ recurrence: "weekly", direction: "in", nextDate: "2026-09-23", day: null });
    expect(p!.description).toMatch(/^Receive ₹25,000 from Cafe Lease every week/);
  });

  it("not proposed: two occurrences, a varying amount, a drifting day, a gap month, two in one month, no payee, or a stopped rhythm", () => {
    const none = (c: ConfirmedCapture[], asOf = "2026-09-20") => expect(detectRecurring("main", c, asOf)).toEqual([]);
    none([cap("a", "2026-08-05"), cap("b", "2026-09-05")]);
    none([cap("a", "2026-07-05"), cap("b", "2026-08-05", { amount: 2_500_100n }), cap("c", "2026-09-05")]);
    none([cap("a", "2026-07-05"), cap("b", "2026-08-12"), cap("c", "2026-09-19")]);
    none([cap("a", "2026-06-05"), cap("b", "2026-07-05"), cap("c", "2026-09-05")]);
    none([cap("a", "2026-07-05"), cap("b", "2026-08-05"), cap("b2", "2026-08-20"), cap("c", "2026-09-05")]);
    none([cap("a", "2026-07-05", { payee: null }), cap("b", "2026-08-05", { payee: " " }), cap("c", "2026-09-05", { payee: null })]);
    none([cap("a", "2026-05-05"), cap("b", "2026-06-05"), cap("c", "2026-07-05")]);                      // August and September both missed
    // one missed occurrence is tolerated (the statement may not have arrived yet); the projection starts after asOf
    expect(detectRecurring("main", [cap("a", "2026-06-05"), cap("b", "2026-07-05"), cap("c", "2026-08-05")], "2026-09-20")[0]!.nextDate).toBe("2026-10-05");
  });

  it("groups by party when there is one, otherwise by the normalised payee; different counter accounts are different arrangements", () => {
    expect(payeeKey("  Sharma-Estates! ")).toBe("sharma estates");
    const ps = detectRecurring("main", [
      cap("a", "2026-07-05", { payee: "sharma estates" }), cap("b", "2026-08-05", { payee: "SHARMA ESTATES" }), cap("c", "2026-09-05", { payee: "Sharma-Estates" }),
      cap("d", "2026-07-10", { counterAccount: "BIZEXP", partyId: "V-1", payee: null }), cap("e", "2026-08-10", { counterAccount: "BIZEXP", partyId: "V-1", payee: "x" }),
      cap("f", "2026-09-10", { counterAccount: "BIZEXP", partyId: "V-1", payee: null }),
    ], "2026-09-20");
    expect(ps.map((p) => p.counterAccount).sort()).toEqual(["BIZEXP", "RENT"]);
    expect(ps.find((p) => p.counterAccount === "BIZEXP")).toMatchObject({ partyId: "V-1", payee: "V-1" });
  });
});

// ---------------------------------------------------------------- end to end through the ledger
const T = "recur", B = "main", OWNER = "owner:recur", STAFF = "staff:recur";
const clock = { value: "2026-10-12" };
let cell: Cell, stop: () => Promise<void>, app: FastifyInstance;
const csvNoBal = (...rows: string[]) => "Date,Narration,Withdrawal Amt,Deposit Amt\n" + rows.join("\n") + "\n";

async function confirmedMessage(text: string, on: string, statementRow: string, channel: "sms" | "notification" | "email" = "sms") {
  const r = await cell.channels.submitMessage(T, B, channel, text, OWNER, on);
  expect(r).not.toBeNull();
  await cell.settle();
  for (const d of await cell.agent.queue(T, { bookId: B })) await cell.agent.approveDraft(T, d.draft_id, OWNER, "RENT");
  await cell.settle();
  await cell.channels.submitStatement(T, B, csvNoBal(statementRow), OWNER);
  await cell.settle();
}
const journals = async () => [...(await cell.gl.state(T, B)).journals.entries()];

beforeAll(async () => {
  const f = await startCell(clock);
  ({ cell, stop } = f);
  await enrol(cell, T, [OWNER, STAFF]);
  await cell.identity.setSettings(T, OWNER, { soloOwner: true, sodLimitPaise: null });
  await cell.gl.openBook(T, B, T, "individual", OWNER);
  await cell.gl.execute(T, B, { kind: "AddAccount", account: { accountId: "RENT", name: "Rent", nature: "expense", taxonomyTag: "PL.expense", isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] } }, { principal: OWNER });
  await cell.settle();
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
});
afterAll(async () => { await app?.close(); await stop(); });

describe("recurring proposals: from confirmed payment messages to a governed forecast assumption", () => {
  it("only confirmed message captures count: two months, or a typed statement, are not evidence", async () => {
    await confirmedMessage("Paid ₹25,000 to Sharma Estates via PhonePe", "2026-07-05", "05/07/2026,UPI/DR/SHARMA ESTATES/rent,25000,");
    await confirmedMessage("Paid ₹25,000 to Sharma Estates via PhonePe", "2026-08-05", "05/08/2026,UPI/DR/SHARMA ESTATES/rent,25000,", "notification");
    // the same payment typed in chat is the person's own statement, not a payment message, even once the bank confirms it
    await cell.channels.submitChat(T, B, "Paid 25000 to Sharma Estates via bank", OWNER, "2026-06-05");
    await cell.settle();
    await cell.channels.submitStatement(T, B, csvNoBal("05/06/2026,UPI/DR/SHARMA ESTATES/rent jun,25000,"), OWNER);
    await cell.settle();
    expect((await journals()).filter(([, j]) => j.confirmedBy)).toHaveLength(3);
    expect((await cell.cash.recurringProposals(T, B, OWNER, "2026-09-20")).proposals).toEqual([]);
  });

  it("the third confirmed month proposes a monthly payment; proposing writes nothing", async () => {
    await confirmedMessage("Paid ₹25,000 to Sharma Estates via GPay", "2026-09-05", "05/09/2026,UPI/DR/SHARMA ESTATES/rent sep,25000,", "email");
    const before = (await cell.cash.state(T, B)).version;
    const { proposals } = await cell.cash.recurringProposals(T, B, OWNER, "2026-10-12");
    const msgs = (await journals()).filter(([, j]) => j.confirmedBy && j.narration.includes("Sharma")).map(([id]) => id);
    // the confirmed June chat entry would make four months; only the three message captures are evidence
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ recurrence: "monthly", direction: "out", amount: "2500000", cashAccount: "BANK", counterAccount: "RENT",
      nextDate: "2026-11-05", occurrences: 3, payee: "sharma estates" });
    expect(proposals[0]!.evidence.map((e) => e.channel)).toEqual(["sms", "notification", "email"]);
    expect(proposals[0]!.evidence.every((e) => msgs.includes(e.journalId))).toBe(true);
    expect((await cell.cash.state(T, B)).version).toBe(before);
  });

  it("over HTTP: anyone who can read sees the proposal; only cash.manage accepts; accepting makes a recurring forecast item, not a journal", async () => {
    const base = `/v1/tenants/${T}/books/${B}/cash/forecast/recurring-proposals`;
    const list = await app.inject(req("GET", `${base}?asOf=2026-10-12`, STAFF));
    expect(list.statusCode).toBe(200);
    const p = list.json().proposals[0];
    const denied = await app.inject(req("POST", `${base}/${p.proposalId}/accept`, STAFF, {}));
    expect(denied.statusCode).toBe(403);

    const seq = (await cell.gl.state(T, B)).seq;
    const ok = await app.inject(req("POST", `${base}/${p.proposalId}/accept`, OWNER, { owner: "Household", probabilityPercent: 90 }));
    expect(ok.statusCode).toBe(201);
    expect(ok.json().item).toMatchObject({ itemId: p.proposalId, kind: "manual", direction: "out", amount: "2500000", date: "2026-11-05", recurrence: "monthly",
      owner: "Household", probabilityBp: 9000, ref: `recurring-proposal:${p.proposalId}` });
    expect((await cell.gl.state(T, B)).seq).toBe(seq);                          // projected cash only: nothing posted

    const f = await cell.cash.forecast(T, B, OWNER, "2026-10-12");
    const lines = f.lines.filter((l) => l.ref === p.proposalId);
    expect(lines.map((l) => l.date)).toEqual(["2026-11-05", "2026-12-05", "2027-01-05"]);
    expect(lines[0]).toMatchObject({ source: "manual", direction: "out", expected: "2250000", assumption: "monthly" });
    const stream = await cell.store.readStream(T, `${T}/cash/${B}`);
    expect(stream.at(-1)).toMatchObject({ type: "RecurringProposalAccepted", data: { proposalId: p.proposalId, itemId: p.proposalId, journalIds: p.evidence.map((e: { journalId: string }) => e.journalId) } });

    // decided: no longer proposed, and cannot be accepted or dismissed again
    expect((await cell.cash.recurringProposals(T, B, OWNER, "2026-10-12")).proposals).toEqual([]);
    const twice = await app.inject(req("POST", `${base}/${p.proposalId}/accept`, OWNER, {}));
    expect(twice.statusCode).toBe(409);
    await expect(cell.cash.dismissRecurringProposal(T, B, OWNER, p.proposalId, "changed my mind")).rejects.toMatchObject({ code: "decided" });
  });

  it("a dismissed pattern is not proposed again; an unknown proposal is 404", async () => {
    for (const [d, row] of [["2026-07-10", "10/07/2026"], ["2026-08-10", "10/08/2026"], ["2026-09-10", "10/09/2026"]])
      await confirmedMessage("Paid ₹649 to Netflix via Paytm", d!, `${row},UPI/DR/NETFLIX/subscription,649,`);
    const { proposals } = await cell.cash.recurringProposals(T, B, OWNER, "2026-10-12");
    expect(proposals.map((p) => p.amount)).toEqual(["64900"]);
    await expect(cell.cash.dismissRecurringProposal(T, B, STAFF, proposals[0]!.proposalId, "family plan, shared")).rejects.toThrow();
    const r = await cell.cash.dismissRecurringProposal(T, B, OWNER, proposals[0]!.proposalId, "family plan, shared");
    expect(r).toMatchObject({ status: "dismissed" });
    expect((await cell.cash.recurringProposals(T, B, OWNER, "2026-10-12")).proposals).toEqual([]);
    await expect(cell.cash.acceptRecurringProposal(T, B, OWNER, "no-such-proposal")).rejects.toMatchObject({ code: "no_proposal", status: 404 });
  });

  it("a live recurring assumption of the same amount and rhythm already covers a pattern; reversed evidence does not count", async () => {
    for (const [d, row] of [["2026-07-20", "20/07/2026"], ["2026-08-20", "20/08/2026"], ["2026-09-20", "20/09/2026"]])
      await confirmedMessage("Paid ₹1,200 to Jio Fiber via PhonePe", d!, `${row},UPI/DR/JIO FIBER/broadband,1200,`);
    const open = async () => (await cell.cash.recurringProposals(T, B, OWNER, "2026-10-12")).proposals.filter((p) => p.amount === "120000");
    expect(await open()).toHaveLength(1);
    const item = await cell.cash.setItem(T, B, OWNER, { kind: "manual", ref: null, direction: "out", amount: "120000", date: "2026-10-20", probabilityBp: 10_000,
      owner: "Household", confidence: "high", description: "Broadband", recurrence: "monthly", until: null });
    expect(await open()).toHaveLength(0);
    await cell.cash.removeItem(T, B, OWNER, item.itemId, "covered by the proposal instead");
    expect(await open()).toHaveLength(1);
    // reverse one confirmed entry: the run breaks and the pattern is no longer evidenced
    const ev = (await open())[0]!.evidence[1]!.journalId;
    await cell.gl.execute(T, B, { kind: "ReverseJournal", journalId: ev, reversalJournalId: `rev-${ev}`.slice(0, 60), reason: "duplicate capture", onDate: "2026-10-01" }, { principal: OWNER });
    await cell.settle();
    expect(await open()).toHaveLength(0);
  });

  it("captures recorded before the channel column are backfilled from their TransactionExtracted event", async () => {
    await cell.store.tenantTx(T, (tx) => tx`UPDATE agent.provisional_sources SET channel = NULL WHERE tenant_id = ${T}`);
    const ids = (await journals()).filter(([, j]) => j.confirmedBy).map(([id]) => id);
    const src = await cell.agent.captureSources(T, B, ids);
    expect(new Set([...src.values()].map((s) => s.channel))).toEqual(new Set(["sms", "notification", "email", "chat"]));
    expect(src.size).toBe(ids.length);
    const [row] = await cell.store.tenantTx(T, (tx) => tx<{ n: number }[]>`SELECT count(*)::int AS n FROM agent.provisional_sources WHERE tenant_id = ${T} AND channel IS NULL AND journal_id IN ${tx(ids)}`);
    expect(row!.n).toBe(0);
  });
});
