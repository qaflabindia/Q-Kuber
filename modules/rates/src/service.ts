/**
 * The tenant's exchange rates table (FIN-FX-02/03): one stream per tenant (`<tenant>/fxrates`), shared by every unit.
 *
 *   record     a person with fx.rates records rates (one, or a file); they wait for a different person with fx.approve
 *   approve    approval by someone other than the recorder; rejection with a reason
 *   feed       rates fetched by Q-Kuber itself from a trusted feed of the policy (the ECB reference rates) are approved as
 *              recorded; the same rate again is skipped, a different one supersedes it for new lookups
 *   lookup     what a posting uses: see rates.ts; `enrich` is the ledger's hook, run for every new journal
 *   gaps       business days, month ends and months without a usable rate, and stale pairs, for the pairs in use
 */
import type { TransactionSql } from "postgres";
import { RATE_PATTERN, divRound, invertRate, isForeignCurrency, parseRate, reportingCurrencyOn, stableId, type Line } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import { DomainError, type BookState } from "@kuber/gl";
import { ECB_DAILY_URL, parseCsv, parseEcb, type RateInput } from "./feeds.ts";
import { emptyRates, evolveRates, gaps, lookup, onDate, type RateType, type RatesPolicy, type RatesState, type Resolved } from "./rates.ts";

export class RatesError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const ratesStream = (tenant: string) => `${tenant}/fxrates`;
export const FEED_PRINCIPAL = "system:fx-feed";
const RATE_SCALE = 10n ** 10n;

export interface RatesDeps { store: EventStore; guard: ModuleGuard; clock: () => string; fetch?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }> }

export class RatesService {
  private cache = new Map<string, RatesState>();
  constructor(private d: RatesDeps) {}

  /** ORG-13: forget the cached table of a tenant (a workspace restore rolled its history back). */
  forgetTenant(tenant: string) { this.cache.delete(tenant); }

  /** The table, read incrementally from the last version this process has seen. */
  async state(tenant: string, tx?: TransactionSql): Promise<RatesState> {
    const have = this.cache.get(tenant) ?? emptyRates();
    const more = await this.d.store.readStream(tenant, ratesStream(tenant), have.version, tx);
    if (!more.length) return have;
    const s = more.reduce(evolveRates, have);
    if (!tx) this.cache.set(tenant, s);
    return s;
  }

  private async run(tenant: string, principal: string, action: string | null, decide: (s: RatesState) => { type: string; data: unknown }[]) {
    return this.d.store.tenantTx(tenant, async (t) => {
      if (action) await this.d.guard.permit(tenant, principal, action, { allBooks: true }, t);
      const stream = ratesStream(tenant);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, t);
      const events = decide(s);
      if (!events.length) return { recorded: 0, state: s };
      await this.d.store.append("rates", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return { recorded: events.length, state: s };
    });
  }

  /** Record rates; approved at once only for Q-Kuber's own trusted feed. Returns what was recorded and skipped. */
  private async put(tenant: string, principal: string, rates: RateInput[], source: string, feed: boolean) {
    const src = source.trim();
    if (src.length < 2) throw new RatesError("bad_source", "say where the rates come from", 400);
    const recorded: string[] = [], skipped: string[] = [];
    await this.run(tenant, principal, feed ? null : "fx.rates", (s) => {
      if (feed && !s.policy.trustedFeeds.includes(src)) throw new RatesError("untrusted_feed", `${src} is not a trusted feed in the rates policy`, 403);
      const events: { type: string; data: unknown }[] = [];
      const seen = new Set<string>();
      for (const r of rates) {
        if (!RATE_PATTERN.test(r.rate)) throw new RatesError("bad_rate", `not a rate: ${r.rate}`, 400);
        parseRate(r.rate);
        const k = `${r.base}/${r.quote}/${r.type}/${r.date}`;
        if (seen.has(k)) throw new RatesError("duplicate", `${k} appears twice`, 400);
        seen.add(k);
        const current = onDate(s, r.base, r.quote, r.type, r.date);
        const pending = [...s.rates.values()].find((x) => !x.approved && !x.rejected && x.base === r.base && x.quote === r.quote && x.type === r.type && x.date === r.date && x.rate === r.rate);
        if ((current && parseRate(current.rate) === parseRate(r.rate)) || pending) { skipped.push(k); continue; }
        const rateId = stableId("fxrate", `${tenant}/${k}/${r.rate}/${src}/${s.version}/${events.length}`);
        events.push({ type: "FxRateRecorded", data: { rateId, base: r.base, quote: r.quote, date: r.date, type: r.type, rate: r.rate, source: src, feed, approved: feed, supersedes: current?.rateId ?? null } });
        recorded.push(rateId);
      }
      return events;
    });
    return { recorded, skipped };
  }

  async record(tenant: string, principal: string, rates: RateInput[], source: string) { return this.put(tenant, principal, rates, source, false); }

  /** A file of rates (ECB XML or CSV) recorded by a person: every row waits for approval. */
  async importFile(tenant: string, principal: string, format: "ecb" | "csv", text: string, source: string) {
    const p = format === "ecb" ? parseEcb(text) : parseCsv(text);
    if (p.problems.length) throw new RatesError("bad_file", p.problems.slice(0, 10).join("; "), 400);
    return { ...(await this.put(tenant, principal, p.rates, source, false)), rows: p.rates.length };
  }

  /** FIN-FX-03: Q-Kuber fetches the ECB reference rates itself; approved as recorded when "ECB" is a trusted feed. */
  async fetchEcb(tenant: string, url = ECB_DAILY_URL) {
    const f = this.d.fetch ?? (globalThis.fetch as unknown as RatesDeps["fetch"]);
    if (!f) throw new RatesError("no_fetch", "no HTTP client available", 500);
    const res = await f(url);
    if (!res.ok) throw new RatesError("feed_failed", `the ECB feed answered ${res.status}`, 502);
    const p = parseEcb(await res.text());
    if (p.problems.length && !p.rates.length) throw new RatesError("bad_feed", p.problems.join("; "), 502);
    return { ...(await this.put(tenant, FEED_PRINCIPAL, p.rates, "ECB", true)), rows: p.rates.length, problems: p.problems };
  }

  async approve(tenant: string, principal: string, rateIds: string[]) {
    const r = await this.run(tenant, principal, "fx.approve", (s) => rateIds.map((id) => {
      const x = s.rates.get(id);
      if (!x) throw new RatesError("no_rate", `no rate ${id}`, 404);
      if (x.rejected) throw new RatesError("rejected", `${id} was rejected: ${x.rejected}`);
      if (x.by === principal) throw new RatesError("maker_checker", `${x.base}/${x.quote} ${x.date}: a rate is approved by someone other than the person who recorded it`, 403);
      return x.approved ? null : { type: "FxRateApproved", data: { rateId: id } };
    }).filter((e): e is { type: string; data: { rateId: string } } => !!e));
    return { approved: r.recorded };
  }

  async reject(tenant: string, principal: string, rateId: string, reason: string) {
    await this.run(tenant, principal, "fx.approve", (s) => {
      const x = s.rates.get(rateId);
      if (!x) throw new RatesError("no_rate", `no rate ${rateId}`, 404);
      if (x.approved) throw new RatesError("approved", "an approved rate is not rejected: record the right one, which supersedes it");
      return x.rejected ? [] : [{ type: "FxRateRejected", data: { rateId, reason: reason.trim() } }];
    });
  }

  async setPolicy(tenant: string, principal: string, p: RatesPolicy) {
    await this.run(tenant, principal, "fx.approve", () => [{ type: "FxPolicySet", data: p }]);
    return p;
  }

  async lookup(tenant: string, principal: string, from: string, to: string, type: RateType, date: string) {
    await this.d.guard.permit(tenant, principal, "read", { allBooks: true });
    return lookup(await this.state(tenant), from, to, type, date);
  }

  async list(tenant: string, principal: string, f: { base?: string; quote?: string; from?: string; to?: string; pending?: boolean; limit?: number } = {}) {
    await this.d.guard.permit(tenant, principal, "read", { allBooks: true });
    const s = await this.state(tenant);
    const rows = [...s.rates.values()].filter((r) => (!f.base || r.base === f.base || r.quote === f.base) && (!f.quote || r.quote === f.quote || r.base === f.quote)
      && (!f.from || r.date >= f.from) && (!f.to || r.date <= f.to) && (!f.pending || (!r.approved && !r.rejected)))
      .sort((a, b) => b.date.localeCompare(a.date) || a.base.localeCompare(b.base) || a.quote.localeCompare(b.quote));
    return { policy: s.policy, rates: rows.slice(0, f.limit ?? 500), total: rows.length, pending: [...s.rates.values()].filter((r) => !r.approved && !r.rejected).length };
  }

  async gaps(tenant: string, principal: string, books: BookState[], from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { allBooks: true });
    return { from, to, pairs: gaps(await this.state(tenant), pairsInUse(books), from, to, this.d.clock()) };
  }

  /**
   * FIN-FX-02, the ledger's hook: every new journal's foreign rates are the table's (checked, and their provenance put on
   * the line), and when the book reports in another currency every line gets its reporting amount at the table's spot
   * rate for the journal's date. No approved rate: the journal is refused, naming the rate to add.
   */
  async enrich(tenant: string, book: BookState, date: string, lines: Line[], tx?: TransactionSql): Promise<Line[]> {
    const functional = book.config.functionalCurrency.code, reporting = reportingCurrencyOn(book.config, date);
    if (!lines.some((l) => l.fx && l.fx.kind !== "settlement") && reporting === functional) return lines.map(({ reporting: _r, ...l }) => l);
    const s = await this.state(tenant, tx);
    const need = (from: string, to: string, type: RateType): Resolved => {
      const r = lookup(s, from, to, type, date);
      if (!r) throw new DomainError("fx_rate_missing", `no approved ${type} rate for ${from}/${to} on ${date} (or within ${s.policy.maxAgeDays} day(s) before) in the rates table: add it, or have it approved, and post again`);
      return r;
    };
    const ref = (r: Resolved) => ({ rateId: r.rateId, rateType: r.rateType, rateDate: r.rateDate, rateSource: r.rateSource });
    const out: Line[] = lines.map(({ reporting: _r, ...l }) => {
      // An unsupported currency or a non-monetary account is the ledger's to refuse, with its own reason.
      if (!l.fx || l.fx.kind === "settlement" || !isForeignCurrency(l.fx.currency, functional) || !(book.accounts.get(l.accountId)?.isControl || book.accounts.get(l.accountId)?.isCashLike)) return l;
      const r = need(l.fx.currency, functional, l.fx.kind === "revaluation" ? "closing" : "spot");
      if (l.fx.rate && parseRate(l.fx.rate) !== parseRate(r.rate))
        throw new DomainError("fx_rate_not_table", `line on ${l.accountId}: the rates table's ${l.fx.currency}/${functional} ${r.rateType} rate for ${date} is ${r.rate} (${r.rateSource}, ${r.rateDate}), not ${l.fx.rate}`);
      return { ...l, fx: { ...l.fx, rate: r.rate, ...ref(r) } };
    });
    if (reporting === functional) return out;
    const rr = need(functional, reporting, "spot"), scaled = parseRate(rr.rate);
    // Each line at the rate, rounded half up; `err` is how far the rounded amount is below the exact one (x 10^10).
    const conv = out.map((l) => {
      // A document in the reporting currency itself reports at its own amount (no second conversion).
      if (l.fx?.kind === "transaction" && l.fx.currency === reporting && l.fx.rate)
        return { l, amount: BigInt(l.fx.amount), err: null as bigint | null, rep: { rate: invertRate(l.fx.rate), rateId: l.fx.rateId!, rateType: "spot" as const, rateDate: l.fx.rateDate!, rateSource: l.fx.rateSource! } };
      const exact = BigInt(l.amount) * scaled, amount = divRound(exact, RATE_SCALE);
      return { l, amount, err: exact - amount * RATE_SCALE, rep: { rate: rr.rate, ...ref(rr) } };
    });
    // The journal balances in the reporting currency: the rounding difference is spread a unit at a time over the
    // converted lines whose rounding moved them furthest the other way (largest remainder), so no line is off by more than 1.
    let off = conv.reduce((t, c) => t + c.amount, 0n);
    const order = conv.map((c, i) => i).filter((i) => conv[i]!.err !== null);
    while (off !== 0n && order.length) {
      const down = off > 0n;   // the total is too high: take a unit off the line rounded up the most
      order.sort((a, b) => { const x = conv[a]!.err!, y = conv[b]!.err!; return down ? (x < y ? -1 : x > y ? 1 : 0) : (x > y ? -1 : x < y ? 1 : 0); });
      const c = conv[order[0]!]!;
      c.amount += down ? -1n : 1n; c.err = c.err! + (down ? RATE_SCALE : -RATE_SCALE); off += down ? -1n : 1n;
    }
    if (off !== 0n) { const c = conv[0]!; c.amount -= off; }
    const withRep: Line[] = conv.map((c) => ({ ...c.l, reporting: { currency: reporting, amount: c.amount.toString(), ...c.rep } }));
    return withRep;
  }
}

/** The pairs the tenant's books need: each foreign currency carried into its book's functional currency, and functional into reporting. */
export function pairsInUse(books: BookState[]): [string, string][] {
  const out = new Map<string, [string, string]>();
  const add = (a: string, b: string) => { if (a !== b) out.set(`${a}/${b}`, [a, b]); };
  for (const b of books) {
    if (!b.exists) continue;
    const f = b.config.functionalCurrency.code;
    add(f, b.config.reportingCurrency);
    for (const c of b.config.reportingCurrencyChanges ?? []) add(f, c.previous);
    for (const j of b.journals.values()) for (const l of j.lines) if (l.fx) add(l.fx.currency, f);
  }
  return [...out.values()].sort((x, y) => `${x[0]}${x[1]}`.localeCompare(`${y[0]}${y[1]}`));
}
