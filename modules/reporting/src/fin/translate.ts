/**
 * FIN-FX-04: a book's ledger presented in another currency (IAS 21.39-41, Ind AS 21.39, ASC 830-30-45, FRS 102
 * s.30.18): the same LedgerData interface, so the five statements, their checks and exports are computed by the
 * same evaluators, in the presentation currency.
 *
 *   assets and liabilities       the balance on a date at the closing rate of that date;
 *   income, expenses, equity     each journal at the rate of its date: the line's own reporting amount when every line
 *                                carries one in this currency (FIN-FX-02), else the table's spot rate for the journal
 *                                date (the month's average when no spot rate is near), balanced journal by journal
 *                                (largest remainder), so every translated journal still balances;
 *   closing vouchers             a P&L account's transfer is its translated balance in the same proportion, and the
 *                                reserves take what the P&L accounts gave up, so a closed account is nil in both currencies;
 *   translation reserve          FX.CTA (equity, other comprehensive income): minus the sum of everything else, so the
 *                                translated trial balance balances; its movement is the period's exchange difference.
 *
 * Movements (`sums` with a `from`) are flows at transaction-date rates; balances (`sums(null, d)`) are positions. The
 * difference for an account between its opening and closing positions and its flows is its exchange difference
 * (`translation`): it is what the cash flow shows as the effect of exchange rate changes on cash, what the statement of
 * changes in equity shows for the translation reserve, and what the fund flow shows for working capital.
 * No rate for a date that needs one: the statements are refused, naming the pair and dates to add.
 */
import { divRound, parseRate } from "@kuber/contracts";
import type { JournalAgg, LedgerData } from "./data.ts";
import type { AccountInfo } from "./mapping.ts";

export const CTA_ACCOUNT = "FX.CTA";
export type RateType = "spot" | "average" | "closing";
export interface RateUsed { rate: string; rateId: string; rateType: string; rateDate: string; rateSource: string }
/** Units of `to` per one unit of `from` on `date`, from the approved rates table, or null. */
export type RateFn = (from: string, to: string, type: RateType, date: string) => RateUsed | null;

export class TranslationError extends Error {
  code = "fx_rate_missing";
  statusCode = 409;
  constructor(public missing: string[]) {
    super(`no approved rate in the rates table for ${missing.slice(0, 8).join("; ")}${missing.length > 8 ? ` and ${missing.length - 8} more` : ""}: add the rates (Exchange rates) and run the statements again`);
  }
}

const SCALE = 10n ** 10n;
const AL = new Set(["asset", "liability"]);
const add = (m: Map<string, bigint>, k: string, v: bigint) => { if (v !== 0n) m.set(k, (m.get(k) ?? 0n) + v); };
const prevDay = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** Round each exact share (numerator over `den`) half away from zero, then move single units so the total is `target`. */
function apportion(nums: bigint[], den: bigint, target: bigint): bigint[] {
  const out = nums.map((n) => divRound(n, den));
  let diff = target - out.reduce((a, b) => a + b, 0n);
  if (diff === 0n) return out;
  // Largest remainder: the share whose rounding moved it furthest the wrong way takes the unit first.
  const order = nums.map((n, i) => ({ i, err: n - out[i]! * den })).sort((a, b) => (diff > 0n ? (b.err > a.err ? 1 : b.err < a.err ? -1 : a.i - b.i) : (a.err > b.err ? 1 : a.err < b.err ? -1 : a.i - b.i)));
  for (let k = 0; diff !== 0n; k = (k + 1) % order.length) { const step = diff > 0n ? 1n : -1n; out[order[k]!.i]! += step; diff -= step; }
  return out;
}

interface Event { date: string; accountId: string; amount: bigint; cv: boolean }

export class TranslatedLedgerData implements LedgerData {
  private natures = new Map<string, string>();
  private built: Promise<{ events: Event[]; journals: Map<string, JournalAgg[]> }> | null = null;
  private missing = new Set<string>();
  /** Closing rates used, by date (for the notes). */
  readonly closingRates = new Map<string, RateUsed>();
  /** How many journals took each basis (for the notes). */
  readonly basis = { lineReporting: 0, spot: 0, average: 0 };

  constructor(private base: LedgerData, private o: { functional: string; currency: string; rate: RateFn; ctaTag: string | null }) {}

  get currency() { return this.o.currency; }
  get functional() { return this.o.functional; }

  private conv(minor: bigint, rate: string) { return divRound(minor * parseRate(rate), SCALE); }
  private need(type: RateType, date: string): RateUsed | null {
    const r = this.o.rate(this.o.functional, this.o.currency, type, date);
    if (!r) this.missing.add(`${this.o.functional}/${this.o.currency} ${type} on ${date}`);
    return r;
  }
  private check() { if (this.missing.size) throw new TranslationError([...this.missing].sort()); }

  async accounts(): Promise<AccountInfo[]> {
    const a = await this.base.accounts();
    for (const x of a) this.natures.set(x.accountId, x.nature);
    this.natures.set(CTA_ACCOUNT, "equity");
    return [...a, { accountId: CTA_ACCOUNT, name: `Foreign currency translation reserve (${this.o.functional} to ${this.o.currency})`, nature: "equity", parentId: null, taxonomyTag: this.o.ctaTag }];
  }

  /** Every journal translated at its date's rate, and every closing voucher in proportion, oldest first. */
  private build() {
    this.built ??= (async () => {
      const accounts = (await this.accounts()).filter((a) => a.accountId !== CTA_ACCOUNT).map((a) => a.accountId);
      const first = await this.base.firstDate();
      const events: Event[] = [], journals = new Map<string, JournalAgg[]>();
      if (first === null) return { events, journals };
      const END = "9999-12-31";
      const rows = await this.base.journals(first, END, accounts);
      const byJ = new Map<string, JournalAgg[]>();
      for (const r of rows) { const j = byJ.get(r.journalId) ?? []; j.push(r); byJ.set(r.journalId, j); }
      for (const [id, js] of byJ) {
        const date = js[0]!.txnDate;
        const own = js.map((r) => (r.reporting?.currency === this.o.currency ? r.reporting.amount : null));
        let out: bigint[];
        if (own.every((x) => x !== null)) { out = own as bigint[]; this.basis.lineReporting++; }
        else {
          const r = this.o.rate(this.o.functional, this.o.currency, "spot", date) ?? this.need("average", date);
          if (!r) { out = js.map(() => 0n); }
          else {
            if (r.rateType === "average") this.basis.average++; else this.basis.spot++;
            const R = parseRate(r.rate), idx = js.map((_, i) => i).filter((i) => own[i] === null);
            const fixed = own.reduce<bigint>((a, x) => a + (x ?? 0n), 0n);
            const parts = apportion(idx.map((i) => js[i]!.amount * R), SCALE, -fixed);
            out = own.map((x) => x ?? 0n);
            idx.forEach((i, k) => { out[i] = parts[k]!; });
          }
        }
        const tj = js.map((r, i) => ({ journalId: id, txnDate: r.txnDate, seq: r.seq, accountId: r.accountId, amount: out[i]! }));
        journals.set(id, tj);
        for (const r of tj) events.push({ date: r.txnDate, accountId: r.accountId, amount: r.amount, cv: false });
      }
      // Closing vouchers, in date order, after the journals of their date.
      const cvs = await this.base.closingVouchers(END);
      const dates = [...new Set(cvs.map((c) => c.date))].sort();
      events.sort((a, b) => a.date.localeCompare(b.date));
      const fun = new Map<string, bigint>(), tr = new Map<string, bigint>(), closing: Event[] = [];
      const put = (e: Event) => { closing.push(e); add(tr, e.accountId, e.amount); };
      let k = 0;
      for (const d of dates) {
        for (; k < events.length && events[k]!.date <= d; k++) add(tr, events[k]!.accountId, events[k]!.amount);
        const today = cvs.filter((c) => c.date === d);
        for (const [a, v] of await this.base.sums(null, d)) fun.set(a, v);
        for (const c of today) fun.set(c.accountId, (fun.get(c.accountId) ?? 0n) - c.amount);   // the functional balance just before the voucher
        const pl = today.filter((c) => { const n = this.natures.get(c.accountId); return n === "income" || n === "expense"; });
        const rest = today.filter((c) => !pl.includes(c));
        let given = 0n;
        for (const c of pl) {
          const F = fun.get(c.accountId) ?? 0n, T = tr.get(c.accountId) ?? 0n;
          const t = F === 0n ? 0n : divRound(T * c.amount, F);
          given += t;
          put({ date: d, accountId: c.accountId, amount: t, cv: true });
        }
        const restTotal = rest.reduce((a, c) => a + c.amount, 0n);
        if (rest.length && restTotal !== 0n) {
          const parts = apportion(rest.map((c) => -given * c.amount), restTotal, -given);
          rest.forEach((c, i) => put({ date: d, accountId: c.accountId, amount: parts[i]!, cv: true }));
        } else if (rest.length) put({ date: d, accountId: rest[0]!.accountId, amount: -given, cv: true });
      }
      events.push(...closing);
      events.sort((a, b) => a.date.localeCompare(b.date));
      this.check();
      return { events, journals };
    })();
    return this.built;
  }

  private async flows(from: string | null, to: string | null, excludeClosing: boolean) {
    const { events } = await this.build();
    const m = new Map<string, bigint>();
    for (const e of events) {
      if ((from && e.date < from) || (to && e.date > to) || (excludeClosing && e.cv)) continue;
      add(m, e.accountId, e.amount);
    }
    return m;
  }

  /** The closing rate for a date (falling back to that day's spot rate, as the table's lookup does). */
  closingRate(date: string): RateUsed {
    const known = this.closingRates.get(date);
    if (known) return known;
    const r = this.need("closing", date);
    this.check();
    this.closingRates.set(date, r!);
    return r!;
  }

  async sums(from: string | null, to: string | null, opts: { excludeClosing?: boolean } = {}): Promise<Map<string, bigint>> {
    await this.build();
    if (from !== null) {
      const m = await this.flows(from, to, !!opts.excludeClosing);
      const rest = [...m.values()].reduce((a, b) => a + b, 0n);
      if (rest !== 0n) m.set(CTA_ACCOUNT, -rest);
      return m;
    }
    const at = to ?? "9999-12-31";
    const fx = await this.flows(null, at, !!opts.excludeClosing);
    const out = new Map<string, bigint>();
    const bal = await this.base.sums(null, at, opts);
    const rate = [...bal].some(([a, v]) => v !== 0n && AL.has(this.natures.get(a) ?? "")) ? this.closingRate(at).rate : null;
    for (const [a, v] of bal) if (AL.has(this.natures.get(a) ?? "") && v !== 0n) out.set(a, this.conv(v, rate!));
    for (const [a, v] of fx) if (!AL.has(this.natures.get(a) ?? "")) add(out, a, v);
    const rest = [...out.values()].reduce((a, b) => a + b, 0n);
    if (rest !== 0n) out.set(CTA_ACCOUNT, -rest);
    return out;
  }

  /** Per account: closing position − opening position − flows of the period (exchange differences; nil for flows-only accounts). */
  async translation(from: string, to: string): Promise<Map<string, bigint>> {
    const [o, c, f] = await Promise.all([this.sums(null, prevDay(from)), this.sums(null, to), this.sums(from, to)]);
    const out = new Map<string, bigint>();
    for (const a of new Set([...o.keys(), ...c.keys(), ...f.keys()])) add(out, a, (c.get(a) ?? 0n) - (o.get(a) ?? 0n) - (f.get(a) ?? 0n));
    return out;
  }

  async journals(from: string, to: string, touching: string[]): Promise<JournalAgg[]> {
    const { journals } = await this.build();
    const set = new Set(touching), out: JournalAgg[] = [];
    for (const js of journals.values()) {
      const d = js[0]!.txnDate;
      if (d < from || d > to || !js.some((r) => set.has(r.accountId))) continue;
      out.push(...js);
    }
    return out.sort((a, b) => a.seq - b.seq || a.journalId.localeCompare(b.journalId) || a.accountId.localeCompare(b.accountId));
  }

  async partyBalances(accountIds: string[], to: string) {
    const rows = await this.base.partyBalances(accountIds, to);
    if (!rows.some((r) => r.amount !== 0n)) return rows;
    const rate = this.closingRate(to).rate;
    return rows.map((r) => ({ ...r, amount: this.conv(r.amount, rate) }));
  }
  closingVouchers(to: string) {
    return this.build().then(({ events }) => {
      const m = new Map<string, { date: string; accountId: string; amount: bigint }>();
      for (const e of events) if (e.cv && e.date <= to) { const k = `${e.date}|${e.accountId}`; const c = m.get(k) ?? { date: e.date, accountId: e.accountId, amount: 0n }; c.amount += e.amount; m.set(k, c); }
      return [...m.values()].filter((x) => x.amount !== 0n);
    });
  }
  firstDate() { return this.base.firstDate(); }
  provisionalCount(from: string, to: string) { return this.base.provisionalCount(from, to); }
  laterPostings(seq: number, to: string) { return this.base.laterPostings(seq, to); }
}
