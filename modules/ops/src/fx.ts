/**
 * Foreign currency (FIN-GL-04). The ledger stays in INR; a line on a monetary account carries its foreign side
 * (Line.fx) and the ledger checks it (modules/gl controls.ts checkForeignCurrency). These operations only plan:
 *
 *   voucher lines   (used by `journal`) a line given in a foreign currency: with a rate it is a transaction at that
 *                   rate; without one it settles part or all of the open position at its carrying value, and the
 *                   difference to what was paid or received is posted as a realised exchange difference
 *   fx_revalue      restate every open foreign-currency position at the closing rates on a period end (AS 11 /
 *                   Ind AS 21: monetary items at the closing rate); the change is an unrealised exchange difference.
 *                   A period operation: a person other than its preparer approves it
 *   fx_positions    open positions by account, party and currency: foreign amount, carrying value, implied rate
 *
 * Rates are rupees per unit, typed by a person from the source they name (the bank's advice, the RBI or FEDAI
 * reference rate); nothing is fetched.
 */
import { z } from "zod";
import { CURRENCY_EXPONENT, IsoDate, RATE_PATTERN, divRound, parseRate, formatForeign, isForeignCurrency, parseForeign, stableId, toBookMinor, type Account, type Line } from "@kuber/contracts";
import { fxPositions, validateJournal, type BookState, type FxPosition } from "@kuber/gl";
import type { Action, Check, OpDef } from "./types.ts";

export const FX_REALISED = "FXREAL", FX_UNREALISED = "FXUNREAL";
/** The two exchange-difference accounts, added by the plan that first needs them. A net loss shows as a debit. */
export const FX_ACCOUNTS: Record<string, Account> = {
  [FX_REALISED]: { accountId: FX_REALISED, name: "Exchange differences (realised)", nature: "income", taxonomyTag: "PL.other_income", isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] },
  [FX_UNREALISED]: { accountId: FX_UNREALISED, name: "Exchange differences (unrealised, on revaluation)", nature: "income", taxonomyTag: "PL.other_income", isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] },
};
export const addAccountActions = (s: BookState, ids: string[]): Action[] =>
  [...new Set(ids)].filter((id) => !s.accounts.has(id) && FX_ACCOUNTS[id]).map((id) => ({ type: "gl", command: { kind: "AddAccount", account: FX_ACCOUNTS[id]! } }) as Action);
/** The book's accounts with the exchange accounts a plan will add (so the ledger rules can be checked before they exist). */
export const withFxAccounts = (s: BookState, ids: string[]): BookState => {
  const add = ids.filter((id) => !s.accounts.has(id) && FX_ACCOUNTS[id]);
  if (!add.length) return s;
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, FX_ACCOUNTS[id]!);
  return { ...s, accounts };
};

const rs = (p: bigint) => { const n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const key = (accountId: string, partyId: string | null | undefined, currency: string) => `${accountId}|${partyId ?? ""}|${currency}`;
export const Currency = z.string().regex(/^[A-Z]{3}$/).refine(isForeignCurrency, { message: `a supported foreign currency: ${Object.keys(CURRENCY_EXPONENT).filter((c) => c !== "INR").join(", ")}` });
export const Rate = z.string().regex(RATE_PATTERN, "book currency per unit, up to 10 decimals");
export const VoucherFx = z.object({
  currency: Currency,
  amount: z.string().min(1).describe("the foreign amount in major units, positive, e.g. \"12500.00\""),
  rate: Rate.optional().describe("rupees per unit for a transaction; omit to settle at the carrying value"),
});

/**
 * Resolve a voucher's foreign-currency lines into paise. A line with a rate is a transaction; one without settles
 * the open position (as of `date`, plus earlier lines of the same voucher) at its carrying value.
 */
export function resolveFxLines(s: BookState, date: string, rows: { n: number; account: string; party?: string; side: "debit" | "credit"; fx: z.infer<typeof VoucherFx> }[]) {
  const checks: Check[] = [];
  const out = new Map<number, { paise: bigint; fx: NonNullable<Line["fx"]> }>();
  const running = new Map<string, { fx: bigint; paise: bigint }>();
  const positions = fxPositions(s, date);
  for (const r of rows) {
    let minor: bigint;
    try { minor = parseForeign(r.fx.amount, r.fx.currency); } catch { checks.push({ label: `Line ${r.n}: a ${r.fx.currency} amount`, ok: false, blocking: true, detail: r.fx.amount }); continue; }
    if (minor <= 0n) { checks.push({ label: `Line ${r.n}: the ${r.fx.currency} amount is positive`, ok: false, blocking: true }); continue; }
    const signed = r.side === "debit" ? minor : -minor;
    const k = key(r.account, r.party, r.fx.currency);
    if (!running.has(k)) { const p = positions.find((x) => key(x.accountId, x.partyId, x.currency) === k); running.set(k, { fx: p?.fx ?? 0n, paise: p?.paise ?? 0n }); }
    const pos = running.get(k)!;
    let paise: bigint;
    if (r.fx.rate) {
      paise = toBookMinor(signed, r.fx.currency, r.fx.rate);
      out.set(r.n, { paise, fx: { currency: r.fx.currency, amount: signed.toString(), rate: r.fx.rate, kind: "transaction" } });
    } else {
      const open = pos.fx < 0n ? -pos.fx : pos.fx;
      const ok = pos.fx !== 0n && (signed > 0n) !== (pos.fx > 0n) && minor <= open;
      checks.push({ label: `Line ${r.n}: settles what is open in ${r.fx.currency}`, ok, blocking: true,
        detail: pos.fx === 0n ? `nothing open in ${r.fx.currency} on ${r.account}${r.party ? ` for ${r.party}` : ""}` : `${formatForeign(open, r.fx.currency)} open, carried at ${rs(pos.paise < 0n ? -pos.paise : pos.paise)}; this settles ${formatForeign(minor, r.fx.currency)}` });
      if (!ok) continue;
      paise = pos.fx + signed === 0n ? -pos.paise : divRound(pos.paise * signed, pos.fx);
      out.set(r.n, { paise, fx: { currency: r.fx.currency, amount: signed.toString(), kind: "settlement" } });
    }
    pos.fx += signed; pos.paise += paise;
  }
  return { checks, out };
}

function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}

const positionRow = (s: BookState, p: FxPosition) => [s.accounts.get(p.accountId)?.name ?? p.accountId, p.partyId ?? "", formatForeign(p.fx, p.currency), p.paise.toString(),
  p.fx === 0n ? "" : (Number(p.paise) / 100 / (Number(p.fx) / 10 ** (CURRENCY_EXPONENT[p.currency] ?? 2))).toFixed(4), p.lastDate];

// ---------------------------------------------------------------- revaluation
const RevalueInput = z.object({
  asOf: IsoDate.describe("the period end"),
  rates: z.record(Currency, Rate).default({}).describe("closing rate per currency (book currency per unit); omitted, the rates table's closing rate for the date is used, and a rate given must equal it"),
  source: z.string().min(3).max(200).optional().describe("where given rates come from, e.g. \"RBI reference rate, 31 Oct 2026\"; omitted with the rates table"),
});

export const fxRevalue: OpDef<z.infer<typeof RevalueInput>> = {
  name: "fx_revalue", title: "Revalue foreign-currency balances", kind: "write", gate: "human",
  description: "At a period end, restate every open foreign-currency position (receivables, payables, foreign bank balances) at the closing rate given, with its source. The change in each position's rupee value is posted against the unrealised exchange difference account; the foreign amounts do not change. A period operation: a person other than its preparer approves it.",
  input: RevalueInput,
  async plan(ctx, i) {
    const s = ctx.state, checks: Check[] = [];
    const open = fxPositions(s, i.asOf).filter((p) => p.fx !== 0n);
    const currencies = [...new Set(open.map((p) => p.currency))];
    // FIN-FX-02: the closing rates come from the tenant's rates table (the ledger checks a given rate against it).
    const rates: Record<string, string> = { ...i.rates }, sources = new Set<string>(i.source ? [i.source] : []);
    const disagree: string[] = [];
    for (const c of currencies) {
      if (!ctx.svc.fxRate) continue;
      const r = await ctx.svc.fxRate(ctx.tenant, c, s.config.functionalCurrency.code, "closing", i.asOf);
      if (!r) continue;
      if (rates[c] && parseRate(rates[c]!) !== parseRate(r.rate)) disagree.push(`${c}: ${rates[c]} given, the table has ${r.rate} (${r.rateSource}, ${r.rateDate})`);
      else if (!rates[c]) { rates[c] = r.rate; sources.add(`${r.rateSource} ${r.rateType} ${r.rateDate}`); }
    }
    checks.push({ label: "Closing rates agree with the rates table", ok: !disagree.length, blocking: true, detail: disagree.length ? disagree.join("; ") : undefined });
    const source = [...sources].join("; ") || "no rates";
    const missing = currencies.filter((c) => !rates[c]);
    checks.push({ label: "A closing rate for every currency held", ok: missing.length === 0, blocking: true, detail: missing.length ? `missing: ${missing.join(", ")}` : currencies.join(", ") || "no foreign-currency balances" });
    const later = open.filter((p) => { for (const j of s.journals.values()) if (j.txnDate > i.asOf && j.lines.some((l) => l.fx && key(l.accountId, l.partyId, l.fx.currency) === key(p.accountId, p.partyId, p.currency))) return true; return false; });
    checks.push({ label: "No position has moved after the period end", ok: later.length === 0, blocking: true,
      detail: later.length ? `moved after ${i.asOf}: ${later.map((p) => `${p.accountId} ${p.partyId ?? ""} ${p.currency}`).join("; ")}; revalue each period end in turn` : undefined });
    const lines: Line[] = [];
    const rows: unknown[][] = [];
    let total = 0n;
    for (const p of open) {
      const rate = rates[p.currency];
      if (!rate) continue;
      const restated = toBookMinor(p.fx, p.currency, rate), change = restated - p.paise;
      rows.push([s.accounts.get(p.accountId)?.name ?? p.accountId, p.partyId ?? "", formatForeign(p.fx, p.currency), p.paise.toString(), rate, restated.toString(), change.toString()]);
      if (change === 0n) continue;
      lines.push({ accountId: p.accountId, amount: change.toString(), ...(p.partyId ? { partyId: p.partyId } : {}), dimensions: { fx_revaluation: i.asOf }, fx: { currency: p.currency, amount: "0", rate, kind: "revaluation" } });
      total += change;
    }
    if (total !== 0n) lines.push({ accountId: FX_UNREALISED, amount: (-total).toString(), dimensions: { fx_revaluation: i.asOf } });
    checks.push({ label: "Something to restate", ok: lines.length > 0, blocking: true, detail: lines.length ? undefined : "every position is already at these rates" });
    const adds = addAccountActions(s, lines.length ? [FX_UNREALISED] : []);
    if (lines.length && checks.every((c) => c.ok)) validates(withFxAccounts(s, [FX_UNREALISED]), i.asOf, lines, checks);
    const journalId = stableId("fx-revaluation", `${ctx.tenant}/${ctx.book}/${i.asOf}/${lines.map((l) => `${l.accountId}:${l.partyId ?? ""}:${l.amount}`).join(",")}`);
    return {
      title: `Revalue foreign-currency balances at ${i.asOf}`,
      summary: `${open.length} open position(s) restated at the closing rates (${source}): ${total === 0n ? "no change" : `${total > 0n ? "gain" : "loss"} of ${rs(total < 0n ? -total : total)}`} on revaluation.`,
      actions: lines.length ? [...adds, { type: "gl", command: { kind: "PostJournal", journalId, txnDate: i.asOf, narration: `Revaluation of foreign-currency balances at ${i.asOf} (${source})`, voucherType: "journal", lines, autonomy: "human" } } as Action] : [],
      checks, amountPaise: total < 0n ? -total : total,
      sections: [{ title: "Positions", kind: "table", columns: ["Account", "Party", "Foreign amount", "Carrying (₹)", "Closing rate", "Restated (₹)", "Change (₹)"], money: [3, 5, 6], rows: rows as string[][] }],
      data: { asOf: i.asOf, source, rates, change: total.toString(), journalId: lines.length ? journalId : null },
    };
  },
};

// ---------------------------------------------------------------- positions
export const fxPositionsReport: OpDef<{ asOf?: string }> = {
  name: "fx_positions", title: "Foreign-currency positions", kind: "read", gate: "policy",
  description: "Open foreign-currency positions by account, party and currency: the foreign amount, its carrying value in rupees and the rate it implies, and when each last moved.",
  input: z.object({ asOf: IsoDate.optional() }),
  async plan(ctx, i) {
    const s = ctx.state, asOf = i.asOf ?? ctx.today;
    const open = fxPositions(s, asOf).filter((p) => p.fx !== 0n || p.paise !== 0n);
    return {
      title: `Foreign-currency positions at ${asOf}`, summary: `${open.length} open position(s).`, actions: [], checks: [],
      sections: [{ title: "Positions", kind: "table", columns: ["Account", "Party", "Foreign amount", "Carrying (₹)", "Implied rate", "Last movement"], money: [3], rows: open.map((p) => positionRow(s, p)) as string[][] }],
      data: { asOf, positions: open.map((p) => ({ ...p, fx: p.fx.toString(), paise: p.paise.toString() })) },
    };
  },
};

export const FX_OPERATIONS = [fxRevalue, fxPositionsReport] as OpDef<any>[];
