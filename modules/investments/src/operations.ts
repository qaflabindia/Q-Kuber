/**
 * Investment operations (FIN-INS-01), registered with the ops service by the cell. Each is approved by a person other than
 * its preparer and records itself in the investments stream in the same commit as its journal.
 *
 *   buy_investment            a purchase, at cost including charges: Dr investments (cost), Cr bank; the purchase is a lot
 *   sell_investment           a sale: the lots named, or the oldest first, each consumed once; Dr bank, Cr cost of the lots
 *                             and their share of the fair value adjustment; the difference is the realised gain or loss.
 *                             FVOCI: the reserve's share goes to profit or loss for debt, to retained surplus for equity
 *   record_investment_income  a dividend or interest received: Dr bank, Cr dividend or interest income
 *   revalue_investments       instruments at fair value, at the latest price on or before the date: the change in the fair
 *                             value adjustment to profit or loss (FVTPL; AS 13 current investments only down to cost) or
 *                             to the FVOCI reserve; a missing price blocks, a stale one is flagged
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { consume, isStale, price as priceOf, share, units, unitsText, valueOf } from "./lots.ts";
import {
  DIVIDEND, FVPL, GAIN, INSTRUMENT_DIM, INTEREST, INVESTMENT_ACCOUNTS, InvestmentError, OCI, RETAINED, atFairValue, balanceOf, costAccount, fvAccount, isDebt, lotsOf, priceOn, quantityOf,
  type InvestmentsService,
} from "./service.ts";

export const INVESTMENTS_EXT = "investments";
const rs = (v: bigint) => { const n = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const Qty = z.union([z.string(), z.number()]).transform(String).pipe(z.string().regex(/^\d{1,15}(\.\d{1,4})?$/, "a quantity with up to 4 decimals"));
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && INVESTMENT_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, INVESTMENT_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: INVESTMENT_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Investments", "/investments"]];
const L = (accountId: string, amount: bigint, instrumentId: string): Line => ({ accountId, amount: amount.toString(), dimensions: { [INSTRUMENT_DIM]: instrumentId } });
const bank = (accountId: string, amount: bigint): Line => ({ accountId, amount: amount.toString(), dimensions: {} });
function bankCheck(s: BookState, id: string, checks: Check[]) {
  const a = s.accounts.get(id);
  checks.push({ label: "Through a bank or cash account", ok: !!a && a.nature === "asset" && !!a.isCashLike, blocking: true, detail: a ? a.name : `no account ${id}` });
}
async function instrumentOf(svc: InvestmentsService, ctx: OpContext, instrumentId: string) {
  const st = await svc.state(ctx.tenant, ctx.book), i = st.instruments.get(instrumentId);
  if (!i) throw new OpsError("no_instrument", `no instrument ${instrumentId}`, 404);
  return { st, i };
}
const movement = (p: Record<string, unknown>): Action => ({ type: "ext", module: INVESTMENTS_EXT, kind: "movement",
  payload: { quantity: "0", amount: "0", cost: "0", gain: "0", fair: "0", oci: "0", lots: [], incomeKind: null, priceId: null, ...p } });

export function investmentOperations(svc: InvestmentsService): OpDef<any>[] {
  const BuyInput = z.object({ instrumentId: Id, quantity: Qty, amount: Rupees.describe("total paid, charges included"), date: IsoDate.optional(), bankAccountId: Id });
  const buy: OpDef<z.infer<typeof BuyInput>> = {
    name: "buy_investment", title: "Record an investment purchase", kind: "write", gate: "policy",
    personChecker: "an investment purchase is approved by a person other than its preparer",
    description: "Record a purchase of units of an instrument at its total cost: Dr non-current or current investments, Cr the bank. The purchase becomes a lot that later sales consume. Approved by a person other than the preparer.",
    input: BuyInput,
    async plan(ctx, i): Promise<Draft> {
      const { i: ins } = await instrumentOf(svc, ctx, i.instrumentId), checks: Check[] = [], date = i.date ?? ctx.today, q = units(i.quantity);
      checks.push({ label: "A quantity and an amount", ok: q > 0n && i.amount > 0n, blocking: true });
      checks.push({ label: "The instrument is open", ok: !ins.closedOn || date < ins.closedOn, blocking: true, detail: ins.closedOn ? `closed on ${ins.closedOn}` : undefined });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const journalId = jid(ctx, `buy/${ins.instrumentId}/${i.quantity}/${i.amount}`), lines = [L(costAccount(ins), i.amount, ins.instrumentId), bank(i.bankAccountId, -i.amount)];
      const { state, actions } = withAccounts(ctx.state, [costAccount(ins)]);
      validates(state, date, lines, checks);
      return { title: `Buy ${i.quantity} units of ${ins.name} for ${rs(i.amount)}`, summary: `${rs(q > 0n ? (i.amount * 10_000n) / q : 0n)} a unit; a new lot`, checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Purchase: ${i.quantity} ${ins.name}`, lines),
          movement({ movementId: journalId, journalId, instrumentId: ins.instrumentId, kind: "purchase", date, quantity: unitsText(q), amount: i.amount.toString(), cost: i.amount.toString() })],
        data: { journalId, lotId: journalId }, links };
    },
  };

  const SellInput = z.object({ instrumentId: Id, quantity: Qty, proceeds: Rupees.describe("net amount received"), date: IsoDate.optional(), bankAccountId: Id,
    lots: z.array(Id).max(200).optional().describe("specific lots to sell from, in order; the oldest first when omitted") });
  const sell: OpDef<z.infer<typeof SellInput>> = {
    name: "sell_investment", title: "Record an investment sale", kind: "write", gate: "policy",
    personChecker: "an investment sale is approved by a person other than its preparer",
    description: "Record a sale: the lots named, or the oldest first (FIFO), each consumed once. Dr the bank, Cr the lots' cost and their share of the fair value adjustment; the difference is the realised gain or loss. For FVOCI, the reserve's share is reclassified to profit or loss (debt) or transferred to retained surplus (equity). Approved by a person other than the preparer.",
    input: SellInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, i: ins } = await instrumentOf(svc, ctx, i.instrumentId), checks: Check[] = [], date = i.date ?? ctx.today, q = units(i.quantity);
      const lots = lotsOf(st, ins.instrumentId).filter((l) => l.date <= date), held = lots.reduce((t, l) => t + l.remaining, 0n);
      checks.push({ label: "A quantity", ok: q > 0n, blocking: true });
      checks.push({ label: "Not more units than are held", ok: q <= held, blocking: true, detail: `${unitsText(held)} held on ${date}` });
      const takes = q > 0n && q <= held ? consume(lots, q, i.lots) : null;
      checks.push({ label: "The lots hold the units", ok: !!takes, blocking: true, detail: takes ? takes.map((t) => `${unitsText(t.quantity)} from lot of ${lots.find((l) => l.lotId === t.lotId)!.date}`).join("; ") : i.lots?.length ? "the named lots do not hold enough units, or one is named twice" : undefined });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const cost = (takes ?? []).reduce((t, x) => t + x.cost, 0n), all = quantityOf(st, ins.instrumentId);
      const fair = share(balanceOf(ctx.state, fvAccount(ins), ins.instrumentId, date), q, all), oci = share(-balanceOf(ctx.state, OCI, ins.instrumentId, date), q, all);
      const gain = i.proceeds - cost - fair, recycled = isDebt(ins) ? oci : 0n;
      const lines: Line[] = [bank(i.bankAccountId, i.proceeds), L(costAccount(ins), -cost, ins.instrumentId)];
      if (fair) lines.push(L(fvAccount(ins), -fair, ins.instrumentId));
      if (gain) lines.push(L(GAIN, -gain, ins.instrumentId));
      if (oci) lines.push(L(OCI, oci, ins.instrumentId), L(isDebt(ins) ? GAIN : RETAINED, -oci, ins.instrumentId));
      const journalId = jid(ctx, `sell/${ins.instrumentId}/${i.quantity}/${i.proceeds}/${(i.lots ?? []).join(",")}`);
      const { state, actions } = withAccounts(ctx.state, [costAccount(ins), fvAccount(ins), GAIN, OCI, RETAINED]);
      if (takes) validates(state, date, lines, checks);
      return { title: `Sell ${i.quantity} units of ${ins.name} for ${rs(i.proceeds)}`, summary: `Cost ${rs(cost)}; realised ${gain + recycled >= 0n ? "gain" : "loss"} ${rs(gain + recycled < 0n ? -(gain + recycled) : gain + recycled)}`,
        checks, amountPaise: i.proceeds,
        sections: [{ title: "Lots consumed", kind: "table", columns: ["Lot bought", "Units", "Cost"], rows: (takes ?? []).map((t) => [lots.find((l) => l.lotId === t.lotId)!.date, unitsText(t.quantity), rs(t.cost)]) }],
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Sale: ${i.quantity} ${ins.name}`, lines),
          movement({ movementId: journalId, journalId, instrumentId: ins.instrumentId, kind: "sale", date, quantity: unitsText(q), amount: i.proceeds.toString(), cost: cost.toString(),
            gain: (gain + recycled).toString(), fair: (-fair).toString(), oci: (-oci).toString(), lots: (takes ?? []).map((t) => ({ lotId: t.lotId, quantity: unitsText(t.quantity), cost: t.cost.toString() })) })],
        data: { journalId, cost: cost.toString(), gain: (gain + recycled).toString(), lots: takes?.map((t) => ({ lotId: t.lotId, quantity: unitsText(t.quantity), cost: t.cost.toString() })) ?? [] }, links };
    },
  };

  const IncomeInput = z.object({ instrumentId: Id, kind: z.enum(["dividend", "interest"]), amount: Rupees, date: IsoDate.optional(), bankAccountId: Id });
  const income: OpDef<z.infer<typeof IncomeInput>> = {
    name: "record_investment_income", title: "Record investment income", kind: "write", gate: "policy",
    personChecker: "investment income is approved by a person other than its preparer",
    description: "Record a dividend or interest received on an instrument: Dr the bank, Cr dividend income or interest income, kept apart from gains and fair value changes. Approved by a person other than the preparer.",
    input: IncomeInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, i: ins } = await instrumentOf(svc, ctx, i.instrumentId), checks: Check[] = [], date = i.date ?? ctx.today;
      checks.push({ label: "A positive amount", ok: i.amount > 0n, blocking: true });
      checks.push({ label: "Held at some time", ok: st.movements.some((m) => m.instrumentId === ins.instrumentId && m.kind === "purchase" && m.date <= date), blocking: false, detail: "income on an instrument never bought here" });
      bankCheck(ctx.state, i.bankAccountId, checks);
      const account = i.kind === "dividend" ? DIVIDEND : INTEREST, journalId = jid(ctx, `income/${ins.instrumentId}/${i.kind}/${i.amount}`);
      const lines = [bank(i.bankAccountId, i.amount), L(account, -i.amount, ins.instrumentId)];
      const { state, actions } = withAccounts(ctx.state, [account]);
      validates(state, date, lines, checks);
      return { title: `${i.kind === "dividend" ? "Dividend" : "Interest"} of ${rs(i.amount)} on ${ins.name}`, summary: `Credited to ${INVESTMENT_ACCOUNTS[account]!.name}`, checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `${i.kind === "dividend" ? "Dividend" : "Interest"}: ${ins.name}`, lines),
          movement({ movementId: journalId, journalId, instrumentId: ins.instrumentId, kind: "income", date, amount: i.amount.toString(), incomeKind: i.kind })],
        data: { journalId }, links };
    },
  };

  const RevalueInput = z.object({ asOf: IsoDate.optional().describe("the valuation date (default today)"), instrumentId: Id.optional() });
  const revalue: OpDef<z.infer<typeof RevalueInput>> = {
    name: "revalue_investments", title: "Revalue investments at fair value", kind: "write", gate: "policy",
    personChecker: "a revaluation is approved by a person other than its preparer",
    description: "Measure every instrument carried at fair value at the latest price on or before the date: the change in its fair value adjustment goes to profit or loss (FVTPL; for AS 13 current investments only a fall below cost) or to the FVOCI reserve. Instruments at cost or amortised cost are not revalued. A missing price blocks; a price older than the instrument allows is flagged. Approved by a person other than the preparer.",
    input: RevalueInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), asOf = i.asOf ?? ctx.today, checks: Check[] = [], lines: Line[] = [], ext: Action[] = [], rows: string[][] = [];
      const all = [...st.instruments.values()].filter((x) => (i.instrumentId ? x.instrumentId === i.instrumentId : true) && atFairValue(x));
      if (i.instrumentId && !st.instruments.has(i.instrumentId)) throw new OpsError("no_instrument", `no instrument ${i.instrumentId}`, 404);
      const journalId = jid(ctx, `revalue/${i.instrumentId ?? "all"}/${asOf}`), missing: string[] = [], stale: string[] = [];
      for (const ins of all) {
        const q = quantityOf(st, ins.instrumentId, asOf), have = balanceOf(ctx.state, fvAccount(ins), ins.instrumentId, asOf);
        if (q === 0n && have === 0n) continue;
        const p = priceOn(st, ins.instrumentId, asOf);
        if (!p) { missing.push(ins.name); rows.push([ins.name, unitsText(q), "no price", "", "", ""]); continue; }
        if (isStale(p.date, asOf, ins.maxPriceAgeDays)) stale.push(`${ins.name} (${p.date})`);
        const market = valueOf(q, priceOf(p.price)), cost = balanceOf(ctx.state, costAccount(ins), ins.instrumentId, asOf);
        let target = market - cost;
        if (ins.classification === "lower_of_cost_fv" && target > 0n) target = 0n;
        const delta = target - have;
        rows.push([ins.name, unitsText(q), `${p.price} on ${p.date} (${p.source})`, rs(market), rs(cost), rs(delta)]);
        if (!delta) continue;
        const toOci = ins.classification === "fvoci";
        lines.push(L(fvAccount(ins), delta, ins.instrumentId), L(toOci ? OCI : FVPL, -delta, ins.instrumentId));
        ext.push(movement({ movementId: `${journalId}-${ins.instrumentId}`.slice(0, 200), journalId, instrumentId: ins.instrumentId, kind: "revaluation", date: asOf, quantity: unitsText(q),
          amount: delta.toString(), fair: toOci ? "0" : delta.toString(), oci: toOci ? delta.toString() : "0", priceId: p.priceId }));
      }
      checks.push({ label: "A price for every instrument at fair value", ok: missing.length === 0, blocking: true, detail: missing.length ? `no price on or before ${asOf}: ${missing.join(", ")}` : undefined });
      checks.push({ label: "Prices are current", ok: stale.length === 0, blocking: false, detail: stale.length ? `stale: ${stale.join(", ")}` : undefined });
      checks.push({ label: "Something to revalue", ok: lines.length > 0, blocking: true, detail: lines.length ? undefined : "carrying amounts already agree with the prices" });
      const { state, actions } = withAccounts(ctx.state, [...new Set(all.map(fvAccount)), FVPL, OCI]);
      if (lines.length) validates(state, asOf, lines, checks);
      return { title: `Fair value of investments at ${asOf}`, summary: `${rows.length} instrument(s)${stale.length ? `; ${stale.length} stale price(s) flagged` : ""}`, checks,
        sections: [{ title: "By instrument", kind: "table", columns: ["Instrument", "Units", "Price", "Fair value", "Cost", "Change"], rows }],
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, asOf, `Investments at fair value, ${asOf}`, lines), ...ext], data: { journalId, stale }, links };
    },
  };
  return [buy, sell, income, revalue];
}

export const investmentsExtension = (svc: InvestmentsService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof InvestmentError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
