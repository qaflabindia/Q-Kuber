/**
 * The fixed asset register (FIN-FA-01/02): one stream per book (`<tenant>/assets/<book>`). Registration and transfers
 * are direct (assets.manage); availability, changes in estimate and disposals are recorded by the ext step of their
 * operations, in the same transaction as their journals. Every amount the register shows comes from the ledger.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import { ACC_DEP, ACC_IMP, ASSET_DIM, FA_DIM, assetLedgers, chargeFor, isCostAccount, isCwipAccount, live, policyFor, startMonth, status, type AssetRecord } from "./register.ts";
import { blockYear, taxYearOf, thawed, yearEnd, yearLabel, type BlockYear, type ClosedYear, type TaxAssignment, type TaxBlock } from "./tax.ts";

export class AssetError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const assetStream = (tenant: string, book: string) => `${tenant}/assets/${book}`;

export interface AssetBookState {
  version: number; assets: Map<string, AssetRecord>;
  /** FIN-FA-03: Income-tax blocks, each asset's block, and the closed tax years. */
  blocks: Map<string, TaxBlock>; assignments: Map<string, TaxAssignment>; closedYears: Map<number, ClosedYear>;
}
const empty = (): AssetBookState => ({ version: 0, assets: new Map(), blocks: new Map(), assignments: new Map(), closedYears: new Map() });

function evolve(s: AssetBookState, e: Envelope): AssetBookState {
  const n: AssetBookState = { ...s, version: e.streamVersion };
  const upd = (id: string, f: (a: AssetRecord) => AssetRecord) => { const a = s.assets.get(id); if (a) n.assets = new Map(s.assets).set(id, f(a)); };
  const d = e.data as { assetId: string };
  switch (e.type) {
    case "AssetRegistered": n.assets = new Map(s.assets).set(d.assetId, { ...(e.data as EventData<"AssetRegistered">), registeredBy: e.meta.principal, available: null, estimates: [], transfers: [], disposals: [], heldBp: 10_000 }); break;
    case "AssetAvailable": { const x = e.data as EventData<"AssetAvailable">; upd(d.assetId, (a) => ({ ...a, available: { on: x.availableOn, evidence: x.evidence, by: e.meta.principal } })); break; }
    case "AssetEstimateChanged": upd(d.assetId, (a) => ({ ...a, estimates: [...a.estimates, e.data as EventData<"AssetEstimateChanged">] })); break;
    case "AssetTransferred": { const x = e.data as EventData<"AssetTransferred">; upd(d.assetId, (a) => ({ ...a, custodian: x.custodian, location: x.location, transfers: [...a.transfers, x] })); break; }
    case "TaxBlockDefined": {
      const x = e.data as EventData<"TaxBlockDefined">, b = s.blocks.get(x.blockId);
      const v = { fromYear: x.fromYear, rateBp: x.rateBp, additionalRateBp: x.additionalRateBp, source: x.source };
      n.blocks = new Map(s.blocks).set(x.blockId, b ? { ...b, name: x.name, versions: [...b.versions.filter((o) => o.fromYear !== x.fromYear), v] }
        : { blockId: x.blockId, name: x.name, fromYear: x.fromYear, openingWdv: BigInt(x.openingWdv), versions: [v] });
      break;
    }
    case "AssetTaxBlockAssigned": { const x = e.data as TaxAssignment; n.assignments = new Map(s.assignments).set(x.assetId, x); break; }
    case "TaxYearClosed": { const x = e.data as ClosedYear; n.closedYears = new Map(s.closedYears).set(x.year, x); break; }
    case "AssetDisposed": { const x = e.data as EventData<"AssetDisposed">; upd(d.assetId, (a) => ({ ...a, disposals: [...a.disposals, x], heldBp: Math.max(0, a.heldBp - Math.round((a.heldBp * x.portionBp) / 10_000)) })); break; }
  }
  return n;
}

export interface AssetDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string }
export type RegisterInput = Omit<EventData<"AssetRegistered">, "assetId" | "bookId"> & { assetId?: string };

export class AssetService {
  constructor(private d: AssetDeps) {}

  async state(tenant: string, book: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, assetStream(tenant, book), 0, tx)).reduce(evolve, empty());
  }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: AssetBookState) => Promise<{ type: string; data: unknown }[]>, tx?: TransactionSql, options?: { dryRun?: boolean; commandId?: string }) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = assetStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length || options?.dryRun) return s;
      const written = await this.d.store.append("assets", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal, commandId: options?.commandId }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** FIN-FA-01: an asset (or a component of one) with its custodian, location, capex authorisation and policy. */
  async register(tenant: string, book: string, principal: string, i: RegisterInput,
    options?: { tx?: TransactionSql; state: Awaited<ReturnType<GeneralLedger["state"]>>; dryRun?: boolean; commandId?: string }) {
    const gl = options?.state ?? await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new AssetError("no_book", `no book ${book}`, 404);
    const cost = gl.accounts.get(i.costAccount);
    if (cost && !isCostAccount(cost)) throw new AssetError("bad_account", `${i.costAccount} is not a property, plant and equipment account (BS.ppe)`, 400);
    if (!cost && i.costAccount !== "PPE") throw new AssetError("bad_account", `no account ${i.costAccount}: use a BS.ppe account, or PPE (created on first use)`, 400);
    if (BigInt(i.residualValue) < 0n) throw new AssetError("bad_residual", "the residual value is zero or more", 400);
    if (i.method === "wdv" && !i.wdvRateBp && BigInt(i.residualValue) === 0n) throw new AssetError("wdv_rate", "written down value with no residual needs a rate", 400);
    const assetId = i.assetId ?? stableId("asset", `${tenant}/${book}/${i.name}/${i.capexRef ?? ""}/${i.parentId ?? ""}`);
    const s = await this.run(tenant, book, principal, "assets.manage", async (st) => {
      if (st.assets.has(assetId)) throw new AssetError("exists", `asset ${assetId} is already registered`);
      if (i.parentId && !st.assets.has(i.parentId)) throw new AssetError("no_parent", `no asset ${i.parentId} to be a component of`, 404);
      const { assetId: _x, ...rest } = i;
      return [{ type: "AssetRegistered", data: { ...rest, assetId, bookId: book } }];
    }, options?.tx, options);
    return s.assets.get(assetId)!;
  }

  async transfer(tenant: string, book: string, principal: string, assetId: string, t: { on: string; custodian: string | null; location: string | null; reason: string }) {
    const s = await this.run(tenant, book, principal, "assets.manage", async (st) => {
      const a = st.assets.get(assetId);
      if (!a) throw new AssetError("no_asset", `no asset ${assetId}`, 404);
      if (a.heldBp <= 0) throw new AssetError("disposed", `${a.name} has been disposed of`);
      if (a.custodian === t.custodian && a.location === t.location) return [];
      return [{ type: "AssetTransferred", data: { assetId, bookId: book, ...t } }];
    });
    return s.assets.get(assetId)!;
  }

  /** Ext steps of committed operations, under the stream lock and in the commit's transaction. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: "available" | "estimate" | "disposed" | "block" | "tax_year", p: Record<string, unknown>) {
    if (kind === "block" || kind === "tax_year") {
      await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (st) => {
        if (kind === "tax_year") {
          if (st.closedYears.has(Number(p.year))) throw new AssetError("year_closed", `tax year ${yearLabel(Number(p.year))} is already closed`);
          return [{ type: "TaxYearClosed", data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
        }
        const b = st.blocks.get(String(p.blockId));
        if (Number(p.fromYear) <= Math.max(-1, ...st.closedYears.keys())) throw new AssetError("year_closed", `tax year ${yearLabel(Number(p.fromYear))} is closed: a new rate applies from an open year`);
        return [{ type: "TaxBlockDefined", data: { ...p, bookId: ctx.book, planId: ctx.planId, ...(b ? { openingWdv: b.openingWdv.toString() } : {}) } }];
      }, tx);
      return kind === "block" ? `tax block ${String(p.name)} recorded` : `tax year ${yearLabel(Number(p.year))} closed`;
    }
    const type = kind === "available" ? "AssetAvailable" : kind === "estimate" ? "AssetEstimateChanged" : "AssetDisposed";
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (st) => {
      const a = st.assets.get(String(p.assetId));
      if (!a) throw new AssetError("no_asset", `no asset ${String(p.assetId)}`, 404);
      if (kind === "available" && a.available) return [];
      if (kind === "disposed" && a.disposals.some((x) => x.journalId === p.journalId)) return [];
      if (kind === "estimate" && a.estimates.some((x) => x.planId === ctx.planId)) return [];
      return [{ type, data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `${kind} recorded for asset ${String(p.assetId)}`;
  }

  /**
   * FIN-FA-03: put an asset in an Income-tax block, with its actual cost for tax when it differs from the book cost
   * (s.43(1): e.g. a subsidy or GST credit not taken, or capitalised interest) and whether new plant qualifies for
   * additional depreciation. Refused once the tax year it was put to use in is closed.
   */
  async assignBlock(tenant: string, book: string, principal: string, i: Omit<TaxAssignment, "bookId">) {
    const s = await this.run(tenant, book, principal, "assets.manage", async (st) => {
      const a = st.assets.get(i.assetId);
      if (!a) throw new AssetError("no_asset", `no asset ${i.assetId}`, 404);
      const b = st.blocks.get(i.blockId);
      if (!b) throw new AssetError("no_block", `no tax block ${i.blockId}: define it first (define_tax_block)`, 404);
      if (i.taxCost !== null && BigInt(i.taxCost) < 0n) throw new AssetError("bad_cost", "the tax cost is zero or more", 400);
      const prev = st.assignments.get(i.assetId);
      const y = a.available ? taxYearOf(a.available.on) : null;
      if (y !== null && st.closedYears.has(y)) throw new AssetError("year_closed", `${a.name} was put to use in ${yearLabel(y)}, which is closed for tax`);
      if (prev && prev.blockId === i.blockId && prev.taxCost === i.taxCost && prev.additionalEligible === i.additionalEligible) return [];
      return [{ type: "AssetTaxBlockAssigned", data: { ...i, bookId: book } }];
    });
    return s.assignments.get(i.assetId)!;
  }

  /** FIN-FA-03: the block schedule of a tax year: frozen when closed, else computed from the ledger and the register now. */
  async taxSchedule(tenant: string, book: string, principal: string, year: number) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book)]);
    return taxScheduleView(gl, s, year);
  }

  /** The register at a date: every asset with its amounts from the ledger, and the tie to the GL's asset accounts. */
  async view(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book)]);
    return registerView(gl, s, asOf);
  }

  /** FIN-FA-02: the movement schedule of a period (opening, additions, depreciation, impairment, disposals, closing). */
  async movement(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return movementSchedule(await this.d.gl.state(tenant, book), from, to);
  }
}

export function registerView(gl: BookState, s: AssetBookState, asOf: string) {
  const { ledgers, unallocated } = assetLedgers(gl, asOf);
  const month = asOf.slice(0, 7);
  const rows = [...s.assets.values()].map((a) => {
    const g = ledgers.get(a.assetId);
    const cost = g?.cost ?? 0n, accDep = g?.accDep ?? 0n, accImp = g?.accImp ?? 0n, cwip = g?.cwip ?? 0n;
    // The next month due: after the last one depreciated, or the first month in use; the policy shown is the one for it.
    const due = g?.lastMonth ? nextOf(g.lastMonth) : a.available ? startMonth(a.available.on) : null;
    const p = policyFor(a, due && due > month ? due : month);
    const charge = due && g ? chargeFor(a, g, due) : { amount: 0n, reason: null };
    return { assetId: a.assetId, name: a.name, assetClass: a.assetClass, parentId: a.parentId, custodian: a.custodian, location: a.location, capexRef: a.capexRef,
      costAccount: a.costAccount, status: status(a, g), availableOn: a.available?.on ?? null, evidence: a.available?.evidence ?? null,
      method: p.method, lifeMonths: p.lifeMonths, residual: ((p.residual * BigInt(a.heldBp)) / 10_000n).toString(), heldBp: a.heldBp,
      cwip: cwip.toString(), cost: cost.toString(), accDep: accDep.toString(), accImp: accImp.toString(), carrying: (cost - accDep - accImp).toString(),
      lastDepreciated: g?.lastMonth ?? null, nextMonth: due, nextCharge: charge.amount.toString(), transfers: a.transfers.length, disposals: a.disposals.length, estimates: a.estimates.length };
  });
  const sum = (k: "cwip" | "cost" | "accDep" | "accImp") => rows.reduce((t, r) => t + BigInt(r[k]), 0n);
  // The GL's balances on the same accounts at the date; the register plus unallocated lines must equal them.
  const glBal = { cwip: 0n, cost: 0n, accDep: 0n, accImp: 0n };
  for (const [, j] of live(gl)) {
    if (j.txnDate > asOf) continue;
    for (const l of j.lines) {
      const a = gl.accounts.get(l.accountId), v = BigInt(l.amount);
      if (isCwipAccount(a)) glBal.cwip += v; else if (isCostAccount(a)) glBal.cost += v; else if (l.accountId === ACC_DEP) glBal.accDep -= v; else if (l.accountId === ACC_IMP) glBal.accImp -= v;
    }
  }
  const tie = (["cwip", "cost", "accDep", "accImp"] as const).map((k) => ({ category: k, register: sum(k).toString(), unallocated: unallocated[k].toString(), gl: glBal[k].toString(),
    difference: (glBal[k] - sum(k) - unallocated[k]).toString() }));
  return { asOf, rows, tie, totals: { cwip: sum("cwip").toString(), cost: sum("cost").toString(), accDep: sum("accDep").toString(), accImp: sum("accImp").toString(),
    carrying: (sum("cost") - sum("accDep") - sum("accImp")).toString() } };
}
const nextOf = (m: string) => { const [y, n] = m.split("-").map(Number) as [number, number]; return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, "0")}`; };

/** Opening + movements = closing for CWIP, gross cost, accumulated depreciation and impairment, from the lines' `fa` kind. */
export function movementSchedule(gl: BookState, from: string, to: string) {
  type Cat = { opening: bigint; additions: bigint; capitalised: bigint; charge: bigint; reversals: bigint; disposals: bigint; closing: bigint };
  const z = (): Cat => ({ opening: 0n, additions: 0n, capitalised: 0n, charge: 0n, reversals: 0n, disposals: 0n, closing: 0n });
  const c = { cwip: z(), cost: z(), accDep: z(), accImp: z() };
  for (const [, j] of live(gl)) {
    if (j.txnDate > to) continue;
    for (const l of j.lines) {
      const a = gl.accounts.get(l.accountId), raw = BigInt(l.amount);
      const k = isCwipAccount(a) ? "cwip" : isCostAccount(a) ? "cost" : l.accountId === ACC_DEP ? "accDep" : l.accountId === ACC_IMP ? "accImp" : null;
      if (!k) continue;
      const v = k === "accDep" || k === "accImp" ? -raw : raw, x = c[k];
      x.closing += v;
      if (j.txnDate < from) { x.opening += v; continue; }
      const fa = l.dimensions?.[FA_DIM];
      if (fa === "disposal") x.disposals += v;
      else if (fa === "capitalise") x.capitalised += v;
      else if (fa === "impair_reversal") x.reversals += v;
      else if (k === "accDep" || k === "accImp") x.charge += v;
      else x.additions += v;
    }
  }
  const out = Object.fromEntries(Object.entries(c).map(([k, x]) => {
    const ties = x.opening + x.additions + x.capitalised + x.charge + x.reversals + x.disposals === x.closing;
    return [k, { ...Object.fromEntries(Object.entries(x).map(([n, v]) => [n, v.toString()])), ties }];
  })) as Record<"cwip" | "cost" | "accDep" | "accImp", Record<string, string> & { ties: boolean }>;
  const nbv = (o: "opening" | "closing") => (BigInt(out.cost[o]!) + BigInt(out.cwip[o]!) - BigInt(out.accDep[o]!) - BigInt(out.accImp[o]!)).toString();
  return { from, to, ...out, carrying: { opening: nbv("opening"), closing: nbv("closing") }, assetDim: ASSET_DIM };
}

/** Every block's figures for `year`: the frozen ones when the year is closed, else computed now (FIN-FA-03). */
export function taxYearBlocks(gl: BookState, s: AssetBookState, year: number): BlockYear[] {
  const closed = s.closedYears.get(year);
  const out: BlockYear[] = [];
  for (const b of s.blocks.values()) {
    if (b.fromYear > year) continue;
    const c = closed?.blocks.find((x) => x.blockId === b.blockId);
    if (c) { out.push(thawed(b, c)); continue; }
    const prior = s.closedYears.get(year - 1)?.blocks.find((x) => x.blockId === b.blockId) ?? null;
    out.push(blockYear(gl, b, year, s.assets, [...s.assignments.values()].filter((x) => x.blockId === b.blockId), prior));
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

export function taxScheduleView(gl: BookState, s: AssetBookState, year: number) {
  const rows = taxYearBlocks(gl, s, year), closed = s.closedYears.get(year) ?? null;
  const to = yearEnd(year);
  // Assets in use by the year end that are in no block: their tax depreciation is not computed.
  const unassigned = [...s.assets.values()].filter((a) => a.available && a.available.on <= to && a.heldBp > 0 && !s.assignments.has(a.assetId))
    .map((a) => ({ assetId: a.assetId, name: a.name, assetClass: a.assetClass, putToUse: a.available!.on }));
  const sum = (k: keyof Pick<BlockYear, "opening" | "additionsFull" | "additionsHalf" | "deductions" | "depreciation" | "additional" | "closing" | "shortTermGain" | "shortTermLoss">) =>
    rows.reduce((t, r) => t + r[k], 0n).toString();
  const str = (r: BlockYear) => ({ ...r, opening: r.opening.toString(), additionsFull: r.additionsFull.toString(), additionsHalf: r.additionsHalf.toString(),
    deductions: r.deductions.toString(), depreciation: r.depreciation.toString(), additional: r.additional.toString(), additionalCarriedIn: r.additionalCarriedIn.toString(),
    additionalCarried: r.additionalCarried.toString(), closing: r.closing.toString(), shortTermGain: r.shortTermGain.toString(), shortTermLoss: r.shortTermLoss.toString(),
    assets: r.assets.map((x) => ({ ...x, additions: x.additions.toString(), deductions: x.deductions.toString() })) });
  return { year, label: yearLabel(year), from: `${year}-04-01`, to, closed: !!closed, closedBy: closed?.planId ?? null,
    previousClosed: s.closedYears.has(year - 1), blocks: rows.map(str), unassigned,
    totals: { opening: sum("opening"), additionsFull: sum("additionsFull"), additionsHalf: sum("additionsHalf"), deductions: sum("deductions"), depreciation: sum("depreciation"),
      additional: sum("additional"), closing: sum("closing"), shortTermGain: sum("shortTermGain"), shortTermLoss: sum("shortTermLoss") },
    closedYears: [...s.closedYears.keys()].sort() };
}
