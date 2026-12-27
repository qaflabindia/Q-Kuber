/**
 * Fund accounting for not-for-profit organisations (FIN-FUND-01..03): one stream per book (`<tenant>/funds/<book>`).
 *
 *   Funds        unrestricted (general or designated by the board), restricted (by the donor, to a purpose and period)
 *                and endowment (corpus: the principal is kept, only what it earns may be spent, as its terms say).
 *                Every line that belongs to a fund carries the dimension fund=<id>; a line with none is the general fund.
 *   Balances     a fund's balance is its income less its expenditure, plus corpus received and transfers in, from the
 *                ledger. Grants whose conditions are not yet met are a liability (deferred), not a fund, until recognised.
 *   Controls     postings to an unknown or closed fund, and spending charged to an endowment's principal, are refused at
 *                the ledger; overspent restricted funds, spending outside a fund's period and spending from a bank account
 *                the fund may not use (for example foreign contributions outside the FCRA account) are reported.
 *   Receipts     donation receipts numbered without gaps per fiscal year, each tied to the journal that recorded the money,
 *                never more than it received; a receipt is cancelled with a reason, never deleted.
 */
import type { TransactionSql } from "postgres";
import { fiscalCalendarOf, fiscalYearIn, stableId, type Account, type Envelope, type EventData, type Line } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";

export class FundError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const fundsStream = (tenant: string, book: string) => `${tenant}/funds/${book}`;
export const FUND_DIM = "fund", GENERAL = "GENERAL";
export const CORPUS = "CORPUS", FUND_TRANSFERS = "FUNDTRF", GRANT_DEFERRED = "GRANTDEF", GRANT_INCOME = "GRANTINC", DONATIONS = "DONATIONS";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
export const FUND_ACCOUNTS: Record<string, Account> = {
  [CORPUS]: acct(CORPUS, "Corpus and endowment funds", "equity", "BS.capital"),
  [FUND_TRANSFERS]: acct(FUND_TRANSFERS, "Transfers between funds", "equity", "BS.reserves"),
  [GRANT_DEFERRED]: acct(GRANT_DEFERRED, "Grants received, conditions not yet met", "liability", "BS.other_current_liabilities"),
  [GRANT_INCOME]: acct(GRANT_INCOME, "Grant income", "income", "PL.revenue"),
  [DONATIONS]: acct(DONATIONS, "Donations", "income", "PL.revenue"),
};

export type Fund = Omit<EventData<"FundSet">, "bookId">;
type Receipt = EventData<"DonationReceiptIssued"> & { by: string; cancelled: { reason: string; by: string } | null };
type Movement = EventData<"FundMovementRecorded"> & { by: string };
export interface FundsState { version: number; funds: Map<string, Fund>; receipts: Receipt[]; movements: Movement[] }
const empty = (): FundsState => ({ version: 0, funds: new Map(), receipts: [], movements: [] });

function evolve(s: FundsState, e: Envelope): FundsState {
  const n = { ...s, version: e.streamVersion };
  switch (e.type) {
    case "FundSet": { const { bookId: _b, ...d } = e.data as EventData<"FundSet">; n.funds = new Map(s.funds).set(d.fundId, d); break; }
    case "DonationReceiptIssued": n.receipts = [...s.receipts, { ...(e.data as EventData<"DonationReceiptIssued">), by: e.meta.principal, cancelled: null }]; break;
    case "FundMovementRecorded": n.movements = [...s.movements, { ...(e.data as EventData<"FundMovementRecorded">), by: e.meta.principal }]; break;
    case "DonationReceiptCancelled": { const d = e.data as EventData<"DonationReceiptCancelled">; n.receipts = s.receipts.map((r) => (r.receiptId === d.receiptId ? { ...r, cancelled: { reason: d.reason, by: e.meta.principal } } : r)); break; }
  }
  return n;
}
export async function fundsState(store: EventStore, tenant: string, book: string, tx?: TransactionSql) {
  return (await store.readStream(tenant, fundsStream(tenant, book), 0, tx)).reduce(evolve, empty());
}

/** Fund balances from the ledger: income, expenditure, corpus received and transfers by fund, in [from, to] (null: since inception). */
export function fundMovements(gl: BookState, from: string | null, to: string) {
  type M = { income: bigint; expenditure: bigint; corpus: bigint; transfers: bigint; deferred: bigint; reserves: bigint };
  const out = new Map<string, M>();
  const row = (f: string) => out.get(f) ?? (out.set(f, { income: 0n, expenditure: 0n, corpus: 0n, transfers: 0n, deferred: 0n, reserves: 0n }), out.get(f)!);
  for (const [, j] of gl.journals) {
    if (j.voucherType === "closing" || j.txnDate > to || (from && j.txnDate < from)) continue;
    for (const l of j.lines) {
      const a = gl.accounts.get(l.accountId), f = l.dimensions?.[FUND_DIM] ?? GENERAL, v = BigInt(l.amount);
      if (a?.nature === "income") row(f).income += -v;
      else if (a?.nature === "expense") row(f).expenditure += v;
      else if (l.accountId === CORPUS) row(f).corpus += -v;
      else if (l.accountId === FUND_TRANSFERS) row(f).transfers += -v;
      else if (l.accountId === GRANT_DEFERRED) row(f).deferred += -v;
      else if (a?.nature === "equity") row(f).reserves += -v; // the accumulated fund brought forward, by fund
    }
  }
  return out;
}
const bal = (m: { income: bigint; expenditure: bigint; corpus: bigint; transfers: bigint; reserves: bigint } | undefined) => (m ? m.reserves + m.income - m.expenditure + m.corpus + m.transfers : 0n);
export { bal as fundBalanceOf };
export const fundBalance = (gl: BookState, fundId: string, asOf: string) => bal(fundMovements(gl, null, asOf).get(fundId));
export const deferredOf = (gl: BookState, fundId: string, asOf: string) => fundMovements(gl, null, asOf).get(fundId)?.deferred ?? 0n;

/** Called at the GL effect boundary: postings to unknown or closed funds, and spending of an endowment's principal, are refused. */
export async function validateFundPosting(store: EventStore, tenant: string, book: string, date: string, lines: Line[], tx: TransactionSql, accounts: ReadonlyMap<string, Account>) {
  if (!lines.some((l) => l.dimensions?.[FUND_DIM])) return;
  const s = await fundsState(store, tenant, book, tx);
  for (const l of lines) {
    const id = l.dimensions?.[FUND_DIM];
    if (!id) continue;
    const f = s.funds.get(id);
    if (!f) throw new FundError("fund_unknown", `Unknown fund ${id}: set the fund up before posting to it`, 422);
    if (date < f.startDate) throw new FundError("fund_not_started", `${f.name} starts on ${f.startDate}`, 422);
    if (f.closedOn && date > f.closedOn) throw new FundError("fund_closed", `${f.name} was closed on ${f.closedOn}`, 422);
    if (f.kind === "endowment" && accounts.get(l.accountId)?.nature === "expense")
      throw new FundError("endowment_principal", `${f.name} is an endowment: its principal is not spent. Charge spending to the fund its income goes to`, 422);
  }
}

export interface FundsDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string }

export class FundsService {
  constructor(private d: FundsDeps) {}
  state(tenant: string, book: string, tx?: TransactionSql) { return fundsState(this.d.store, tenant, book, tx); }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: FundsState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[], tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = fundsStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("funds", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }
  /** Ops extension: a transfer between funds or a grant recognised, recorded with its evidence in the same commit as its journal. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      if (kind !== "transferred" && kind !== "grant_recognised") throw new FundError("bad_ext", `unknown funds action ${kind}`);
      if (st.movements.some((m) => m.journalId === p.journalId)) return [];
      return [{ type: "FundMovementRecorded", data: { ...p, kind: kind === "transferred" ? "transfer" : "grant", bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `funds ${kind} recorded`;
  }
  private async book(tenant: string, book: string) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new FundError("no_book", `no book ${book}`, 404);
    return gl;
  }

  async setFund(tenant: string, book: string, principal: string, f: Omit<Fund, "fundId"> & { fundId?: string }) {
    const gl = await this.book(tenant, book);
    const fundId = (f.fundId ?? f.name.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)) || stableId("fund", f.name);
    if (fundId === GENERAL) throw new FundError("reserved", "GENERAL is the unrestricted general fund", 400);
    for (const b of f.allowedBanks) if (!gl.accounts.get(b)?.isCashLike) throw new FundError("bad_bank", `${b} is not a bank or cash account`, 400);
    if (f.kind === "unrestricted" && f.allowedBanks.length) throw new FundError("bad_bank", "an unrestricted fund may use any bank account", 400);
    const s = await this.run(tenant, book, principal, "funds.manage", (st) => {
      const old = st.funds.get(fundId);
      if (old && old.kind !== f.kind && fundMovements(gl, null, "9999-12-31").has(fundId))
        throw new FundError("kind_locked", `${old.name} has postings: its restriction changes only by a transfer between funds with the donor's release`);
      const { fundId: _x, ...rest } = f;
      return [{ type: "FundSet", data: { ...rest, fundId, bookId: book } }];
    });
    return s.funds.get(fundId)!;
  }

  // ---------------------------------------------------------------- donation receipts (FIN-FUND-03)
  async issueReceipt(tenant: string, book: string, principal: string, r: { journalId: string; donorName: string; donorPartyId: string | null; pan: string | null; address: string | null;
    amount: string; mode: "cash" | "cheque" | "bank" | "upi" | "kind"; fundId: string | null; date: string; section80G: boolean }) {
    const gl = await this.book(tenant, book);
    const j = gl.journals.get(r.journalId);
    if (!j) throw new FundError("no_journal", `no journal ${r.journalId}`, 404);
    if (r.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(r.pan)) throw new FundError("bad_pan", "a PAN is five letters, four digits and a letter", 400);
    const fund = r.fundId ?? GENERAL;
    // What the journal received for that fund: credits to income, corpus or deferred grants carrying the fund.
    const received = j.lines.filter((l) => (l.dimensions?.[FUND_DIM] ?? GENERAL) === fund && BigInt(l.amount) < 0n
      && (gl.accounts.get(l.accountId)?.nature === "income" || l.accountId === CORPUS || l.accountId === GRANT_DEFERRED)).reduce((t, l) => t - BigInt(l.amount), 0n);
    const fy = fiscalYearIn(fiscalCalendarOf(gl.config), r.date), label = `${fy.from.slice(0, 4)}-${fy.to.slice(2, 4)}`;
    let receiptId = "";
    await this.run(tenant, book, principal, "funds.manage", (st) => {
      if (fund !== GENERAL && !st.funds.has(fund)) throw new FundError("no_fund", `no fund ${fund}`, 404);
      const already = st.receipts.filter((x) => x.journalId === r.journalId && (x.fundId ?? GENERAL) === fund && !x.cancelled).reduce((t, x) => t + BigInt(x.amount), 0n);
      if (already + BigInt(r.amount) > received) throw new FundError("over_receipted", `the journal received ₹${(Number(received) / 100).toFixed(2)} for ${fund}; ₹${(Number(already) / 100).toFixed(2)} is already receipted`);
      const seq = st.receipts.filter((x) => x.fiscalYear === label).length + 1;
      const number = `DR/${label}/${String(seq).padStart(4, "0")}`;
      receiptId = stableId("donation-receipt", `${tenant}/${book}/${number}`);
      const cashLimit = r.mode === "cash" && BigInt(r.amount) > 200_000n;
      return [{ type: "DonationReceiptIssued", data: { receiptId, bookId: book, number, fiscalYear: label, journalId: r.journalId, donorName: r.donorName, donorPartyId: r.donorPartyId, pan: r.pan,
        address: r.address, amount: r.amount, mode: r.mode, fundId: r.fundId, date: r.date, section80G: r.section80G && !cashLimit && r.mode !== "kind",
        note: cashLimit ? "Cash over ₹2,000: no deduction under section 80G" : r.mode === "kind" ? "Donation in kind: no deduction under section 80G" : null } }];
    });
    return (await this.state(tenant, book)).receipts.find((x) => x.receiptId === receiptId)!;
  }
  async cancelReceipt(tenant: string, book: string, principal: string, receiptId: string, reason: string) {
    await this.run(tenant, book, principal, "funds.manage", (st) => {
      const r = st.receipts.find((x) => x.receiptId === receiptId);
      if (!r) throw new FundError("no_receipt", `no receipt ${receiptId}`, 404);
      if (r.cancelled) return [];
      return [{ type: "DonationReceiptCancelled", data: { receiptId, bookId: book, reason } }];
    });
  }

  // ---------------------------------------------------------------- statements (FIN-FUND-01/02)
  async view(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    return fundsView(gl, s, from, to);
  }
}

export function fundsView(gl: BookState, s: FundsState, from: string, to: string) {
  const dayBefore = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const opening = fundMovements(gl, null, dayBefore), period = fundMovements(gl, from, to), closing = fundMovements(gl, null, to);
  const ids = [GENERAL, ...[...s.funds.keys()].sort()];
  for (const k of [...closing.keys()]) if (!ids.includes(k)) ids.push(k);
  const kindOf = (id: string) => (id === GENERAL ? "unrestricted" : s.funds.get(id)?.kind ?? "unknown");
  const rows = ids.map((id) => {
    const f = s.funds.get(id), p = period.get(id);
    const o = bal(opening.get(id)), c = bal(closing.get(id));
    return { fundId: id, name: id === GENERAL ? "General fund" : f?.name ?? `Unregistered: ${id}`, kind: kindOf(id), purpose: f?.purpose ?? null, donor: f?.donor ?? null,
      opening: o.toString(), broughtIn: (p?.reserves ?? 0n).toString(), income: (p?.income ?? 0n).toString(), expenditure: (p?.expenditure ?? 0n).toString(), corpus: (p?.corpus ?? 0n).toString(), transfers: (p?.transfers ?? 0n).toString(),
      closing: c.toString(), deferred: (closing.get(id)?.deferred ?? 0n).toString(), ties: o + (p ? bal(p) : 0n) === c };
  });
  const total = (k: string) => rows.filter((r) => r.kind === k).reduce((t, r) => t + BigInt(r.closing), 0n);
  // The tie to the ledger: every fund together is the accumulated fund (equity) plus the surplus, whatever fund a line names.
  let ledger = 0n;
  for (const [, j] of gl.journals) {
    if (j.voucherType === "closing" || j.txnDate > to) continue;
    for (const l of j.lines) { const a = gl.accounts.get(l.accountId); if (a?.nature === "income" || a?.nature === "expense" || a?.nature === "equity") ledger -= BigInt(l.amount); }
  }
  // Breaches: overspent restricted funds, endowment principal below what was given, spending outside the period, from a bank the fund may not use.
  const breaches: { fundId: string; kind: string; detail: string; journalId?: string }[] = [];
  for (const r of rows) {
    const f = s.funds.get(r.fundId);
    if (!f) { if (r.fundId !== GENERAL) breaches.push({ fundId: r.fundId, kind: "unregistered", detail: "postings name a fund that is not set up" }); continue; }
    if (f.kind === "restricted" && BigInt(r.closing) < 0n) breaches.push({ fundId: f.fundId, kind: "overspent", detail: `spent ${BigInt(r.closing) < 0n ? -BigInt(r.closing) : 0n} paise more than the fund holds` });
    if (f.kind === "endowment") { const m = closing.get(f.fundId); if (m && bal(m) < m.corpus) breaches.push({ fundId: f.fundId, kind: "principal", detail: "the endowment is below the corpus given" }); }
  }
  for (const [journalId, j] of gl.journals) {
    if (j.txnDate < from || j.txnDate > to) continue;
    const spent = j.lines.filter((l) => gl.accounts.get(l.accountId)?.nature === "expense" && l.dimensions?.[FUND_DIM]);
    for (const l of spent) {
      const f = s.funds.get(l.dimensions![FUND_DIM]!);
      if (!f) continue;
      if (f.endDate && j.txnDate > f.endDate) breaches.push({ fundId: f.fundId, kind: "outside_period", detail: `spent on ${j.txnDate}, after the fund's period ended on ${f.endDate}`, journalId });
      if (f.allowedBanks.length) {
        const banks = j.lines.filter((x) => gl.accounts.get(x.accountId)?.isCashLike && BigInt(x.amount) < 0n).map((x) => x.accountId);
        const wrong = banks.filter((b) => !f.allowedBanks.includes(b));
        if (wrong.length) breaches.push({ fundId: f.fundId, kind: "wrong_bank", detail: `paid from ${wrong.join(", ")}; ${f.name} may use only ${f.allowedBanks.join(", ")}`, journalId });
      }
    }
  }
  const sum = rows.reduce((t, r) => t + BigInt(r.closing), 0n);
  return {
    from, to, funds: rows, totals: { unrestricted: total("unrestricted").toString(), restricted: total("restricted").toString(), endowment: total("endowment").toString(), all: sum.toString(),
      deferred: rows.reduce((t, r) => t + BigInt(r.deferred), 0n).toString() },
    ties: sum === ledger && rows.every((r) => r.ties), breaches: dedupe(breaches),
    register: [...s.funds.values()], receipts: s.receipts, movements: s.movements.filter((m) => m.date >= from && m.date <= to),
  };
}
const dedupe = <X extends { fundId: string; kind: string; journalId?: string }>(xs: X[]) => { const seen = new Set<string>(); return xs.filter((x) => { const k = `${x.fundId}|${x.kind}|${x.journalId ?? ""}`; if (seen.has(k)) return false; seen.add(k); return true; }); };
