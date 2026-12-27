/**
 * Investments (FIN-INS-01): one stream per book (`<tenant>/investments/<book>`).
 *
 *   Instrument   name, ISIN, kind (equity, mutual fund, bond, debenture, fixed deposit), classification (Ind AS 109 / IFRS 9
 *                / ASC 320-321: fair value through profit or loss, through OCI, amortised cost; AS 13 and FRS 102 cost
 *                models: long-term at cost, current at the lower of cost and fair value), term (non-current or current),
 *                holder (in whose name it is held), custodian and account (demat, folio), price source and the age after
 *                which a price is stale.
 *   Prices       per instrument and date, with the source and the time recorded; the latest on or before a date is used.
 *   Ledger       every line carries instrument=<id>: cost on Non-current or Current investments, the fair value adjustment
 *                on its own account under the same heading; realised gains, fair value changes (profit or loss), the FVOCI
 *                reserve, dividends and interest each on their own account, so gains, income and valuation changes stay
 *                distinguishable.
 *   Lots         each purchase is a lot; a sale consumes named lots or the oldest first, and each lot only once.
 *   Custodian    a custodian's holding statement is reconciled by quantity and value; every difference is listed.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Account, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import { UNIT, isStale, units, unitsText, valueOf, price as priceOf, type Lot } from "./lots.ts";

export class InvestmentError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const investmentsStream = (tenant: string, book: string) => `${tenant}/investments/${book}`;
export const INSTRUMENT_DIM = "instrument";
export const COST_NC = "INVNC", COST_CUR = "INVCUR", FV_NC = "INVFVNC", FV_CUR = "INVFVCUR", GAIN = "INVGAIN", FVPL = "INVFVPL", OCI = "INVOCI",
  DIVIDEND = "INVDIV", INTEREST = "INVINT", RETAINED = "RETAINED";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });
export const INVESTMENT_ACCOUNTS: Record<string, Account> = {
  [COST_NC]: acct(COST_NC, "Non-current investments", "asset", "BS.investments"),
  [COST_CUR]: acct(COST_CUR, "Current investments", "asset", "BS.current_investments"),
  [FV_NC]: acct(FV_NC, "Fair value adjustment, non-current investments", "asset", "BS.investments"),
  [FV_CUR]: acct(FV_CUR, "Fair value adjustment, current investments", "asset", "BS.current_investments"),
  [GAIN]: acct(GAIN, "Gain or loss on sale of investments", "income", "PL.other_income"),
  [FVPL]: acct(FVPL, "Net gain or loss on fair value changes of investments", "income", "PL.other_income"),
  [OCI]: acct(OCI, "Fair value through OCI reserve", "equity", "BS.reserves"),
  [DIVIDEND]: acct(DIVIDEND, "Dividend income", "income", "PL.dividend_income"),
  [INTEREST]: acct(INTEREST, "Interest income on investments", "income", "PL.interest_income"),
  [RETAINED]: acct(RETAINED, "Retained surplus", "equity", "BS.reserves"),
};
export const costAccount = (i: Pick<Instrument, "term">) => (i.term === "current" ? COST_CUR : COST_NC);
export const fvAccount = (i: Pick<Instrument, "term">) => (i.term === "current" ? FV_CUR : FV_NC);
export const atFairValue = (i: Pick<Instrument, "classification">) => i.classification === "fvtpl" || i.classification === "fvoci" || i.classification === "lower_of_cost_fv";
export const isDebt = (i: Pick<Instrument, "kind">) => ["bond", "debenture", "fixed_deposit"].includes(i.kind);

export type Instrument = Omit<EventData<"InstrumentSet">, "bookId">;
type Price = Omit<EventData<"InvestmentPriceRecorded">, "bookId"> & { by: string };
type Movement = EventData<"InvestmentMovementRecorded"> & { by: string };
type Recon = EventData<"CustodianReconciled"> & { by: string };
export interface InvestmentsState { version: number; instruments: Map<string, Instrument>; prices: Price[]; movements: Movement[]; recons: Recon[] }
const empty = (): InvestmentsState => ({ version: 0, instruments: new Map(), prices: [], movements: [], recons: [] });

function evolve(s: InvestmentsState, e: Envelope): InvestmentsState {
  const n = { ...s, version: e.streamVersion }, by = e.meta.principal;
  switch (e.type) {
    case "InstrumentSet": { const { bookId: _b, ...d } = e.data as EventData<"InstrumentSet">; n.instruments = new Map(s.instruments).set(d.instrumentId, d); break; }
    case "InvestmentPriceRecorded": { const { bookId: _b, ...d } = e.data as EventData<"InvestmentPriceRecorded">; n.prices = [...s.prices, { ...d, by }]; break; }
    case "InvestmentMovementRecorded": n.movements = [...s.movements, { ...(e.data as EventData<"InvestmentMovementRecorded">), by }]; break;
    case "CustodianReconciled": n.recons = [...s.recons, { ...(e.data as EventData<"CustodianReconciled">), by }]; break;
  }
  return n;
}
export async function investmentsState(store: EventStore, tenant: string, book: string, tx?: TransactionSql) {
  return (await store.readStream(tenant, investmentsStream(tenant, book), 0, tx)).reduce(evolve, empty());
}

// ---------------------------------------------------------------- holdings
/** The lots of an instrument at the end of `asOf`, each with what is left of it after the sales up to then. */
export function lotsOf(st: InvestmentsState, instrumentId: string, asOf = "9999-12-31"): Lot[] {
  const mv = st.movements.filter((m) => m.instrumentId === instrumentId && m.date <= asOf);
  const lots = new Map<string, Lot>();
  for (const m of mv) if (m.kind === "purchase") lots.set(m.movementId, { lotId: m.movementId, date: m.date, quantity: units(m.quantity), cost: BigInt(m.amount), remaining: units(m.quantity), remainingCost: BigInt(m.amount) });
  for (const m of mv) if (m.kind === "sale") for (const t of m.lots) { const l = lots.get(t.lotId); if (l) { l.remaining -= units(t.quantity); l.remainingCost -= BigInt(t.cost); } }
  return [...lots.values()].sort((a, b) => a.date.localeCompare(b.date) || a.lotId.localeCompare(b.lotId));
}
export const quantityOf = (st: InvestmentsState, instrumentId: string, asOf?: string) => lotsOf(st, instrumentId, asOf).reduce((t, l) => t + l.remaining, 0n);

const instrumentOf = (l: { dimensions?: Record<string, string> }) => l.dimensions?.[INSTRUMENT_DIM] ?? null;
/** The ledger balance (debit positive) of `accountId` for an instrument at the end of `asOf`. */
export function balanceOf(gl: BookState, accountId: string, instrumentId: string, asOf: string) {
  let v = 0n;
  for (const j of gl.journals.values()) if (j.txnDate <= asOf) for (const l of j.lines) if (l.accountId === accountId && instrumentOf(l) === instrumentId) v += BigInt(l.amount);
  return v;
}
/** The latest price on or before `asOf`. */
export function priceOn(st: InvestmentsState, instrumentId: string, asOf: string): Price | null {
  return st.prices.filter((p) => p.instrumentId === instrumentId && p.date <= asOf).sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at)).at(-1) ?? null;
}

/** One instrument at `to`, with what happened to it in [from, to]. */
export function holding(gl: BookState, st: InvestmentsState, i: Instrument, from: string, to: string) {
  const qty = quantityOf(st, i.instrumentId, to), lots = lotsOf(st, i.instrumentId, to).filter((l) => l.remaining > 0n);
  const cost = balanceOf(gl, costAccount(i), i.instrumentId, to), fair = balanceOf(gl, fvAccount(i), i.instrumentId, to);
  const p = priceOn(st, i.instrumentId, to), market = p ? valueOf(qty, priceOf(p.price)) : null;
  const mv = st.movements.filter((m) => m.instrumentId === i.instrumentId && m.date >= from && m.date <= to);
  const sum = (k: Movement["kind"], f: "amount" | "gain" | "fair" | "oci" | "cost", inc?: "dividend" | "interest") =>
    mv.filter((m) => m.kind === k && (!inc || m.incomeKind === inc)).reduce((t, m) => t + BigInt(m[f]), 0n).toString();
  return {
    quantity: unitsText(qty), cost: cost.toString(), fairValueAdjustment: fair.toString(), carrying: (cost + fair).toString(),
    oci: (-balanceOf(gl, OCI, i.instrumentId, to)).toString(),
    price: p ? { price: p.price, date: p.date, source: p.source, at: p.at, stale: isStale(p.date, to, i.maxPriceAgeDays) } : null,
    marketValue: market?.toString() ?? null, unrealised: market === null ? null : (market - cost).toString(),
    lots: lots.map((l) => ({ lotId: l.lotId, date: l.date, quantity: unitsText(l.quantity), remaining: unitsText(l.remaining), cost: l.cost.toString(), remainingCost: l.remainingCost.toString() })),
    period: { purchases: sum("purchase", "amount"), proceeds: sum("sale", "amount"), costSold: sum("sale", "cost"), realised: sum("sale", "gain"),
      dividends: sum("income", "amount", "dividend"), interest: sum("income", "amount", "interest"), fairValueProfitOrLoss: sum("revaluation", "fair"), fairValueOci: sum("revaluation", "oci") },
    ties: cost === lots.reduce((t, l) => t + l.remainingCost, 0n),
  };
}

export interface InvestmentsDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string; now?: () => string }

const InstrumentInput = (i: Instrument) => {
  if (i.classification === "amortised_cost" && !isDebt(i)) throw new InvestmentError("bad_instrument", "only a debt instrument (bond, debenture, fixed deposit) is held at amortised cost", 400);
  if (i.kind === "fixed_deposit" && i.classification !== "amortised_cost" && i.classification !== "cost") throw new InvestmentError("bad_instrument", "a fixed deposit is held at amortised cost (or cost)", 400);
};

export class InvestmentsService {
  constructor(private d: InvestmentsDeps) {}
  state(tenant: string, book: string, tx?: TransactionSql) { return investmentsState(this.d.store, tenant, book, tx); }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: InvestmentsState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[], tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = investmentsStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("investments", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** An instrument (new, or amended: classification and term are fixed once it has been bought). */
  async setInstrument(tenant: string, book: string, principal: string, i: Omit<Instrument, "instrumentId" | "closedOn"> & { instrumentId?: string; closedOn?: string | null }) {
    const instrumentId = i.instrumentId ?? stableId("instrument", `${tenant}/${book}/${i.isin ?? i.name}/${i.account ?? ""}`);
    const ins: Instrument = { ...i, instrumentId, closedOn: i.closedOn ?? null };
    InstrumentInput(ins);
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new InvestmentError("no_book", `book ${book} does not exist`, 404);
    const s = await this.run(tenant, book, principal, "investments.manage", (st) => {
      const old = st.instruments.get(instrumentId), held = st.movements.some((m) => m.instrumentId === instrumentId);
      if (old && held && (old.classification !== ins.classification || old.term !== ins.term))
        throw new InvestmentError("reclassify", "classification and term are fixed once the instrument is held; a reclassification is a separate, approved change");
      if (ins.closedOn && quantityOf(st, instrumentId) !== 0n) throw new InvestmentError("held", `${unitsText(quantityOf(st, instrumentId))} units are still held`);
      return [{ type: "InstrumentSet", data: { ...ins, bookId: book } }];
    });
    return s.instruments.get(instrumentId)!;
  }

  /** Prices with their source and the time they were recorded; a later price for the same date and source supersedes. */
  async recordPrices(tenant: string, book: string, principal: string, prices: { instrumentId: string; date: string; price: string; source: string }[]) {
    const at = (this.d.now ?? (() => new Date().toISOString()))();
    let recorded = 0;
    await this.run(tenant, book, principal, "investments.manage", (st) => prices.map((p) => {
      if (!st.instruments.has(p.instrumentId)) throw new InvestmentError("no_instrument", `no instrument ${p.instrumentId}`, 404);
      if (priceOf(p.price) <= 0n) throw new InvestmentError("bad_price", `a price is positive (${p.instrumentId} on ${p.date})`, 400);
      recorded++;
      return { type: "InvestmentPriceRecorded", data: { ...p, priceId: stableId("price", `${p.instrumentId}/${p.date}/${p.source}/${at}/${p.price}`), at, bookId: book } };
    }));
    return { recorded, at };
  }

  /**
   * A custodian's holding statement against the books at `asOf`: every instrument kept with that custodian and every line
   * of the statement, by ISIN or instrument id; quantity always, value when the statement gives one.
   */
  async reconcile(tenant: string, book: string, principal: string, r: { custodian: string; asOf: string; holdings: { instrumentId?: string | null; isin?: string | null; name?: string; quantity: string; value?: string | null }[] }) {
    const gl = await this.d.gl.state(tenant, book);
    const reconId = stableId("custodian-recon", `${tenant}/${book}/${r.custodian}/${r.asOf}/${(this.d.now ?? (() => new Date().toISOString()))()}`);
    const s = await this.run(tenant, book, principal, "investments.manage", (st) => {
      const ours = [...st.instruments.values()].filter((i) => (i.custodian ?? "").toLowerCase() === r.custodian.toLowerCase());
      const used = new Set<number>(), lines: EventData<"CustodianReconciled">["lines"] = [];
      const find = (i: Instrument) => r.holdings.findIndex((h, k) => !used.has(k) && (h.instrumentId === i.instrumentId || (!!i.isin && h.isin === i.isin)));
      for (const i of ours) {
        const k = find(i), h = k >= 0 ? r.holdings[k]! : null;
        if (k >= 0) used.add(k);
        const bq = quantityOf(st, i.instrumentId, r.asOf), cq = h ? units(h.quantity) : 0n;
        const bv = balanceOf(gl, costAccount(i), i.instrumentId, r.asOf) + balanceOf(gl, fvAccount(i), i.instrumentId, r.asOf);
        const cv = h?.value != null ? BigInt(h.value) : null;
        if (bq === 0n && !h) continue;
        lines.push({ instrumentId: i.instrumentId, isin: i.isin, name: i.name, bookQuantity: unitsText(bq), custodianQuantity: unitsText(cq), bookValue: bv.toString(), custodianValue: cv?.toString() ?? null,
          quantityDiff: unitsText(cq - bq).replace(/^(?!-)/, cq - bq > 0n ? "+" : ""), valueDiff: cv === null ? null : (cv - bv).toString() });
      }
      r.holdings.forEach((h, k) => {
        if (used.has(k)) return;
        lines.push({ instrumentId: h.instrumentId ?? null, isin: h.isin ?? null, name: h.name ?? h.isin ?? h.instrumentId ?? "unknown", bookQuantity: "0", custodianQuantity: unitsText(units(h.quantity)), bookValue: "0",
          custodianValue: h.value ?? null, quantityDiff: `+${unitsText(units(h.quantity))}`, valueDiff: h.value ?? null });
      });
      const matched = lines.every((l) => units(l.bookQuantity) === units(l.custodianQuantity) && (l.valueDiff === null || l.valueDiff === "0"));
      return [{ type: "CustodianReconciled", data: { reconId, bookId: book, custodian: r.custodian, asOf: r.asOf, matched, lines } }];
    });
    return s.recons.find((x) => x.reconId === reconId)!;
  }

  /** Ops extension: a movement, in the same commit as its journal. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      if (kind !== "movement") throw new InvestmentError("bad_ext", `unknown investments action ${kind}`);
      if (st.movements.some((m) => m.movementId === p.movementId)) return [];
      if (p.kind === "sale") {
        // A lot is consumed once: re-check against the lots as they stand inside the commit.
        const lots = lotsOf(st, String(p.instrumentId));
        for (const t of p.lots as { lotId: string; quantity: string }[]) {
          const l = lots.find((x) => x.lotId === t.lotId);
          if (!l || l.remaining < units(t.quantity)) throw new InvestmentError("lot_consumed", `lot ${t.lotId} no longer holds ${t.quantity} units`);
        }
      }
      return [{ type: "InvestmentMovementRecorded", data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `Investment ${String(p.instrumentId)}: ${String(p.kind)} recorded`;
  }

  /** Every instrument with its holding, lots, carrying and market value, price freshness and the period's figures. */
  async view(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [st, gl] = await Promise.all([this.state(tenant, book), this.d.gl.state(tenant, book)]);
    const instruments = [...st.instruments.values()].map((i) => ({ ...i, ...holding(gl, st, i, from, to),
      prices: st.prices.filter((p) => p.instrumentId === i.instrumentId).slice(-10).reverse() }));
    const sum = (f: (x: (typeof instruments)[number]) => string | null) => instruments.reduce((t, x) => t + BigInt(f(x) ?? "0"), 0n).toString();
    return { from, to, instruments, recons: [...st.recons].reverse().slice(0, 20),
      stale: instruments.filter((i) => Number(i.quantity) > 0 && atFairValue(i) && (!i.price || i.price.stale)).map((i) => ({ instrumentId: i.instrumentId, name: i.name, priceDate: i.price?.date ?? null })),
      totals: { cost: sum((x) => x.cost), carrying: sum((x) => x.carrying), market: sum((x) => x.marketValue), realised: sum((x) => x.period.realised), dividends: sum((x) => x.period.dividends),
        interest: sum((x) => x.period.interest), fairValueProfitOrLoss: sum((x) => x.period.fairValueProfitOrLoss), fairValueOci: sum((x) => x.period.fairValueOci),
        nonCurrent: sum((x) => (x.term === "non_current" ? x.carrying : "0")), current: sum((x) => (x.term === "current" ? x.carrying : "0")) } };
  }
}
export { UNIT };
