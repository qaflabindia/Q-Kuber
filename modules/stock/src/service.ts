/**
 * The stock ledger (FIN-INV-01..03): one stream per book (`<tenant>/stock/<book>`). Items, units and locations are
 * master data (stock.manage); every movement that changes value is an operation whose GL journal carries the item and
 * movement ids (dimensions item and stockmove), recorded in the same transaction by the ext step below. Transfers
 * between locations change no value and post nothing. Counts are recorded, then their variance posted once by a second
 * person. Valuation versions (revaluation runs after backdated movements) and write-downs to net realisable value are
 * kept in the stream, and the register ties to the GL's inventory accounts item by item.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import * as engine from "./engine.ts";
import { fromMilli, ordered, rollForward, valueItem, type Method, type Movement } from "./engine.ts";

export class StockError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const stockStream = (tenant: string, book: string) => `${tenant}/stock/${book}`;
export const ITEM_DIM = "item", MOVE_DIM = "stockmove";
/** Reference prefix of the movements that take a rolled-back migration load's opening stock out again. */
export const VOID_REF = "void:";
/** What a migration load puts in the stock module (quantities in thousandths of the base unit, values in paise). */
export interface OpeningStock {
  reference: string; date: string; journalId: string; inventoryAccount: string; cogsAccount: string;
  locations: { locationId: string; name: string }[];
  items: { itemId: string; name: string; baseUnit: string; units: { unit: string; factor: string }[]; method: "fifo" | "wavg"; batchTracked: boolean;
    moves: { moveId: string; location: string; batch: string | null; qty: string; value: string; enteredQty: string }[] }[];
}

/** One voucher's stock effect from a migration's delta import: goods in at the voucher's value, goods out at the cost the item's formula gives. */
export interface DeltaStock {
  reference: string; date: string;
  /** The journal that will carry the value of these movements (the caller posts it from the lines this returns). */
  journalId: string; cogsAccount: string;
  moves: { moveId: string; kind: "receipt" | "issue"; item: { itemId: string; name: string; baseUnit: string; units: { unit: string; factor: string }[]; method: "fifo" | "wavg"; batchTracked: boolean };
    location: { locationId: string; name: string }; batch: string | null; qty: string; unit: string | null; value: string | null; counterAccount: string | null }[];
}
export type Item = Omit<EventData<"StockItemSet">, "bookId">;
type Moved = EventData<"StockMoved"> & { by: string };
type Count = EventData<"StockCounted"> & { by: string; posted: { moveId: string | null; by: string } | null };
export interface StockState {
  version: number; items: Map<string, Item>; locations: Map<string, EventData<"StockLocationSet">>; moves: Moved[]; counts: Map<string, Count>;
  writeDowns: (EventData<"StockWrittenDown"> & { by: string })[]; revaluations: (EventData<"StockRevalued"> & { by: string })[];
  /** Bills of materials: every version of each, oldest first. */
  boms: Map<string, Bom[]>; productions: (EventData<"StockProduced"> & { by: string })[];
}
export type Bom = Omit<EventData<"StockBomSet">, "bookId"> & { by: string };
const empty = (): StockState => ({ version: 0, items: new Map(), locations: new Map(), moves: [], counts: new Map(), writeDowns: [], revaluations: [], boms: new Map(), productions: [] });
/** The version of a bill of materials in force on a date (the latest effective on or before it), or null. */
export function bomOn(s: StockState, bomId: string, date: string): Bom | null {
  let best: Bom | null = null;
  for (const b of s.boms.get(bomId) ?? []) if (b.effectiveFrom <= date && (!best || b.effectiveFrom > best.effectiveFrom || (b.effectiveFrom === best.effectiveFrom && b.version > best.version))) best = b;
  return best;
}

function evolve(s: StockState, e: Envelope): StockState {
  const n = { ...s, version: e.streamVersion }, who = e.meta.principal;
  switch (e.type) {
    case "StockItemSet": { const { bookId: _b, ...d } = e.data as EventData<"StockItemSet">; n.items = new Map(s.items).set(d.itemId, d); break; }
    case "StockLocationSet": { const d = e.data as EventData<"StockLocationSet">; n.locations = new Map(s.locations).set(d.locationId, d); break; }
    case "StockMoved": n.moves = [...s.moves, { ...(e.data as EventData<"StockMoved">), by: who }]; break;
    case "StockCounted": { const d = e.data as EventData<"StockCounted">; n.counts = new Map(s.counts).set(d.countId, { ...d, by: who, posted: null }); break; }
    case "StockCountPosted": { const d = e.data as EventData<"StockCountPosted">, c = s.counts.get(d.countId); if (c) n.counts = new Map(s.counts).set(d.countId, { ...c, posted: { moveId: d.moveId, by: who } }); break; }
    case "StockWrittenDown": n.writeDowns = [...s.writeDowns, { ...(e.data as EventData<"StockWrittenDown">), by: who }]; break;
    case "StockRevalued": n.revaluations = [...s.revaluations, { ...(e.data as EventData<"StockRevalued">), by: who }]; break;
    case "StockBomSet": { const { bookId: _b, ...d } = e.data as EventData<"StockBomSet">; n.boms = new Map(s.boms).set(d.bomId, [...(s.boms.get(d.bomId) ?? []), { ...d, by: who }]); break; }
    case "StockProduced": n.productions = [...s.productions, { ...(e.data as EventData<"StockProduced">), by: who }]; break;
  }
  return n;
}
export const toMovement = (m: EventData<"StockMoved">, seq: number): Movement => ({ moveId: m.moveId, seq, date: m.date, itemId: m.itemId, kind: m.kind, qty: BigInt(m.qty), location: m.location,
  toLocation: m.toLocation, batch: m.batch, owned: m.owned, value: m.value === null ? null : BigInt(m.value), ofMove: m.ofMove });
export const movementsOf = (s: StockState) => s.moves.map((m, i) => toMovement(m, i));

/** Inventory per item in the GL: lines on inventory accounts with dimension item (and what carries none). */
export function glInventory(gl: BookState, accounts: Set<string>, asOf: string) {
  const byItem = new Map<string, bigint>(), byMove = new Map<string, bigint>();
  let untagged = 0n;
  for (const [, j] of gl.journals) {
    if (j.txnDate > asOf) continue;
    for (const l of j.lines) {
      if (!accounts.has(l.accountId)) continue;
      const v = BigInt(l.amount), it = l.dimensions?.[ITEM_DIM], mv = l.dimensions?.[MOVE_DIM];
      if (it) byItem.set(it, (byItem.get(it) ?? 0n) + v); else untagged += v;
      if (mv) byMove.set(mv, (byMove.get(mv) ?? 0n) + v);
    }
  }
  return { byItem, byMove, untagged };
}
const isLocked = (gl: BookState, date: string) => gl.locks.some((l) => l.level === "hard" && date <= l.periodEnd) || (gl.closes ?? []).some((c) => date <= c.periodEnd);

export interface StockDeps { store: EventStore; gl: GeneralLedger; guard: ModuleGuard; clock: () => string }

export class StockService {
  constructor(private d: StockDeps) {}

  async state(tenant: string, book: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, stockStream(tenant, book), 0, tx)).reduce(evolve, empty());
  }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: StockState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[], tx?: TransactionSql, options?: { dryRun?: boolean; commandId?: string }) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = stockStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length || options?.dryRun) return s;
      const written = await this.d.store.append("stock", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal, commandId: options?.commandId }, t);
      return written.reduce(evolve, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }
  private async book(tenant: string, book: string) {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new StockError("no_book", `no book ${book}`, 404);
    return gl;
  }

  // ---------------------------------------------------------------- master data (FIN-INV-01)
  async setItem(tenant: string, book: string, principal: string, i: Omit<Item, "itemId"> & { itemId?: string },
    options?: { tx?: TransactionSql; state: BookState; dryRun?: boolean; createOnly?: boolean; commandId?: string }) {
    const gl = options?.state ?? await this.book(tenant, book);
    if (new Set(i.units.map((u) => u.unit)).size !== i.units.length || i.units.some((u) => u.unit === i.baseUnit)) throw new StockError("bad_units", "each unit appears once and differs from the base unit", 400);
    for (const [acc, nature] of [[i.inventoryAccount, "asset"], [i.cogsAccount, "expense"]] as const) {
      const a = gl.accounts.get(acc);
      if (a && a.nature !== nature) throw new StockError("bad_account", `${acc} is not an ${nature} account`, 400);
    }
    const itemId = i.itemId ?? stableId("item", `${tenant}/${book}/${i.name}`);
    const s = await this.run(tenant, book, principal, "stock.manage", (st) => {
      const old = st.items.get(itemId);
      if (options?.createOnly && old) throw new StockError("item_exists", `Stock item ${itemId} already exists`, 409);
      const used = st.moves.some((m) => m.itemId === itemId);
      if (old && used && old.method !== i.method) throw new StockError("method_locked", `${old.name} has movements valued at ${old.method === "fifo" ? "FIFO" : "weighted average"}: a change of cost formula is a change in accounting policy, made from a new item or period with a restatement`);
      if (old && used && (old.inventoryAccount !== i.inventoryAccount || old.baseUnit !== i.baseUnit)) throw new StockError("item_locked", "the base unit and the inventory account are fixed once an item has movements");
      if (old && used) for (const u of old.units) { const n = i.units.find((x) => x.unit === u.unit); if (!n || n.factor !== u.factor) throw new StockError("item_locked", `the conversion of ${u.unit} is fixed once used`); }
      const { itemId: _x, ...rest } = i;
      return [{ type: "StockItemSet", data: { ...rest, itemId, bookId: book } }];
    }, options?.tx, options);
    return s.items.get(itemId)!;
  }
  async setLocation(tenant: string, book: string, principal: string, l: { locationId: string; name: string; active: boolean }) {
    const s = await this.run(tenant, book, principal, "stock.manage", () => [{ type: "StockLocationSet", data: { ...l, bookId: book } }]);
    return s.locations.get(l.locationId)!;
  }

  /**
   * A bill of materials (new, or a new version of one): the components and by-products for `outputQty` of a finished
   * good, and the standard conversion cost (labour and production overheads) absorbed for that quantity. Saving again
   * adds a version effective from its date; production on earlier dates keeps using the version then in force.
   */
  async setBom(tenant: string, book: string, principal: string, b: { bomId?: string; outputItemId: string; outputQty: string; effectiveFrom: string;
    components: { itemId: string; qty: string }[]; byProducts?: { itemId: string; qty: string; nrvPerUnit: string }[]; conversionCost: string; note?: string | null; active?: boolean }) {
    await this.book(tenant, book);
    const bomId = b.bomId ?? stableId("bom", `${tenant}/${book}/${b.outputItemId}`);
    const s = await this.run(tenant, book, principal, "stock.manage", (st) => {
      const out = st.items.get(b.outputItemId) ?? (() => { throw new StockError("no_item", `no item ${b.outputItemId}`, 404); })();
      if (out.category !== "finished_goods" && out.category !== "other") throw new StockError("bad_bom", `${out.name} is ${out.category.replace(/_/g, " ")}: a bill of materials makes a finished good (set the item's category to finished goods)`, 400);
      const outputQty = engine.toMilli(b.outputQty);
      if (outputQty <= 0n) throw new StockError("bad_bom", "the bill makes a positive quantity", 400);
      const seen = new Set<string>([b.outputItemId]);
      const qtyOf = (id: string, q: string, what: string) => {
        const it = st.items.get(id) ?? (() => { throw new StockError("no_item", `${what}: no item ${id}`, 404); })();
        if (seen.has(id)) throw new StockError("bad_bom", `${it.name} appears twice, or is the output itself`, 400);
        seen.add(id);
        const m = engine.toMilli(q);
        if (m <= 0n) throw new StockError("bad_bom", `${it.name}: a positive quantity`, 400);
        return m.toString();
      };
      const components = b.components.map((c) => ({ itemId: c.itemId, qty: qtyOf(c.itemId, c.qty, "component") }));
      const byProducts = (b.byProducts ?? []).map((x) => ({ itemId: x.itemId, qty: qtyOf(x.itemId, x.qty, "by-product"), nrvPerUnit: BigInt(x.nrvPerUnit).toString() }));
      if (BigInt(b.conversionCost) < 0n) throw new StockError("bad_bom", "conversion cost is not negative", 400);
      const version = (st.boms.get(bomId)?.length ?? 0) + 1;
      return [{ type: "StockBomSet", data: { bomId, bookId: book, version, outputItemId: b.outputItemId, outputQty: outputQty.toString(), effectiveFrom: b.effectiveFrom, components, byProducts,
        conversionCost: BigInt(b.conversionCost).toString(), note: b.note ?? null, active: b.active ?? true } }];
    });
    return s.boms.get(bomId)!.at(-1)!;
  }

  /** Quantity in base thousandths for a quantity typed in one of the item's units. */
  quantity(item: Item, qty: string, unit: string | null) {
    const { toMilli } = engine;
    if (!unit || unit === item.baseUnit) return toMilli(qty);
    const u = item.units.find((x) => x.unit === unit);
    if (!u) throw new StockError("bad_unit", `${item.name} has no unit ${unit}: ${[item.baseUnit, ...item.units.map((x) => x.unit)].join(", ")}`, 400);
    return toMilli(qty, u.factor);
  }

  /** A transfer between locations: quantity only, no value and no journal. */
  async transfer(tenant: string, book: string, principal: string, t: { itemId: string; qty: string; unit: string | null; from: string; to: string; batch: string | null; date: string; reference: string | null }) {
    const gl = await this.book(tenant, book);
    if (isLocked(gl, t.date)) throw new StockError("period_locked", `${t.date} is in a locked or closed period`);
    if (t.from === t.to) throw new StockError("same_location", "a transfer moves stock to another location", 400);
    let moveId = "";
    await this.run(tenant, book, principal, "stock.manage", (st) => {
      const item = st.items.get(t.itemId) ?? (() => { throw new StockError("no_item", `no item ${t.itemId}`, 404); })();
      for (const l of [t.from, t.to]) if (!st.locations.get(l)?.active) throw new StockError("no_location", `no active location ${l}`, 400);
      const qty = this.quantity(item, t.qty, t.unit);
      if (qty <= 0n) throw new StockError("bad_qty", "a transfer moves a positive quantity", 400);
      moveId = stableId("stockmove", `${tenant}/${book}/${st.version}/transfer/${t.itemId}`);
      const m = { moveId, bookId: book, itemId: t.itemId, kind: "transfer" as const, qty: qty.toString(), location: t.from, toLocation: t.to, batch: t.batch, owned: true, value: null, ofMove: null,
        date: t.date, reference: t.reference, journalId: null, unit: t.unit ?? item.baseUnit, enteredQty: t.qty, planId: null, counterAccount: null };
      this.guardNegative(st, item, m);
      return [{ type: "StockMoved", data: m }];
    });
    return moveId;
  }

  /** Refuse a movement that would take owned stock negative at any location (or batch), at any time. */
  guardNegative(st: StockState, item: Item, m: EventData<"StockMoved">) {
    const all = [...movementsOf(st), toMovement(m, st.moves.length)];
    const v = engine.valueItem(item.itemId, item.method as Method, all);
    if (v.negative) throw new StockError("negative_stock", `${item.name} would be ${fromMilli(-v.negative.short)} ${item.baseUnit} at ${v.negative.location}${v.negative.batch ? ` (batch ${v.negative.batch})` : ""} on ${v.negative.date}: negative owned stock is not allowed`);
  }

  /** The value an outgoing movement would take now, with the movement included in the timeline. */
  preview(st: StockState, item: Item, m: EventData<"StockMoved">) {
    const all = [...movementsOf(st), toMovement(m, st.moves.length)];
    const v = engine.valueItem(item.itemId, item.method as Method, all);
    return { cost: v.costs.get(m.moveId) ?? 0n, negative: v.negative };
  }

  async count(tenant: string, book: string, principal: string, c: { itemId: string; location: string; batch: string | null; date: string; countedQty: string; unit: string | null; evidence: string }) {
    let countId = "";
    await this.run(tenant, book, principal, "stock.manage", (st) => {
      const item = st.items.get(c.itemId) ?? (() => { throw new StockError("no_item", `no item ${c.itemId}`, 404); })();
      if (!st.locations.has(c.location)) throw new StockError("no_location", `no location ${c.location}`, 400);
      const counted = this.quantity(item, c.countedQty, c.unit);
      const v = engine.valueItem(item.itemId, item.method as Method, movementsOf(st), c.date);
      const system = c.batch ? v.byBatch.get(`${c.location}|${c.batch}`) ?? 0n : v.byLocation.get(c.location) ?? 0n;
      countId = stableId("stockcount", `${tenant}/${book}/${c.itemId}/${c.location}/${c.batch ?? ""}/${c.date}/${st.version}`);
      return [{ type: "StockCounted", data: { countId, bookId: book, itemId: c.itemId, location: c.location, batch: c.batch, date: c.date, countedQty: counted.toString(), systemQty: system.toString(), evidence: c.evidence } }];
    });
    return countId;
  }

  /** Ext steps of committed stock operations, in the commit's transaction. */
  async record(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, kind: string, p: Record<string, unknown>) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      if (kind === "moved") {
        const m = p as unknown as EventData<"StockMoved">;
        if (st.moves.some((x) => x.moveId === m.moveId)) return [];
        const item = st.items.get(m.itemId)!;
        this.guardNegative(st, item, m);
        const out: { type: string; data: unknown }[] = [{ type: "StockMoved", data: { ...m, planId: ctx.planId } }];
        if (p.countId) out.push({ type: "StockCountPosted", data: { countId: p.countId, bookId: ctx.book, moveId: m.moveId } });
        return out;
      }
      if (kind === "count_nil") { const c = st.counts.get(String(p.countId)); return c?.posted ? [] : [{ type: "StockCountPosted", data: { countId: p.countId, bookId: ctx.book, moveId: null } }]; }
      if (kind === "written_down") return st.writeDowns.some((w) => w.journalId === p.journalId) ? [] : [{ type: "StockWrittenDown", data: { ...p, bookId: ctx.book } }];
      if (kind === "produced") {
        const r = p as unknown as EventData<"StockProduced">;
        if (st.productions.some((x) => x.runId === r.runId)) return [];
        return [{ type: "StockProduced", data: { ...r, bookId: ctx.book, planId: ctx.planId } }];
      }
      if (kind === "revalued") return st.revaluations.some((w) => w.runId === p.runId) ? [] : [{ type: "StockRevalued", data: { ...p, bookId: ctx.book } }];
      throw new StockError("bad_ext", `unknown stock action ${kind}`);
    }, tx);
    return `stock ${kind} recorded`;
  }


  // ---------------------------------------------------------------- migration (FIN-MIG-01)
  /**
   * Opening stock of a migration load, written in the load's own transaction: locations, items that are new, and one
   * receipt per godown and batch dated at the cut-off. Each receipt names the opening journal that already posted its
   * value (so nothing is posted twice) and is idempotent by move id. The caller has passed its own identity check.
   */
  async openingStock(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string }, o: OpeningStock) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      const out: { type: string; data: unknown }[] = [];
      const seenLoc = new Set<string>();
      for (const l of o.locations) if (!st.locations.has(l.locationId) && !seenLoc.has(l.locationId)) { seenLoc.add(l.locationId); out.push({ type: "StockLocationSet", data: { ...l, active: true, bookId: ctx.book } }); }
      for (const i of o.items) {
        const old = st.items.get(i.itemId);
        if (old && old.baseUnit !== i.baseUnit) throw new StockError("item_locked", `${old.name} already exists with base unit ${old.baseUnit}, the source says ${i.baseUnit}`);
        if (!old) out.push({ type: "StockItemSet", data: { itemId: i.itemId, bookId: ctx.book, name: i.name, baseUnit: i.baseUnit, units: i.units, method: i.method, inventoryAccount: o.inventoryAccount,
          cogsAccount: o.cogsAccount, batchTracked: i.batchTracked, category: "stock_in_trade", active: true } });
        for (const m of i.moves) {
          if (st.moves.some((x) => x.moveId === m.moveId)) continue;
          out.push({ type: "StockMoved", data: { moveId: m.moveId, bookId: ctx.book, itemId: i.itemId, kind: "receipt", qty: m.qty, location: m.location, toLocation: null, batch: m.batch, owned: true,
            value: m.value, ofMove: null, date: o.date, reference: o.reference, journalId: o.journalId, unit: i.baseUnit, enteredQty: m.enteredQty, planId: null, counterAccount: null } });
        }
      }
      return out;
    }, tx);
  }

  /**
   * Take a migration load's opening stock back out when the load is rolled back: for each of its receipts, an outgoing
   * adjustment of the same place and quantity that names the receipt and the journal that reversed its value.
   */
  async voidOpeningStock(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string }, o: { reference: string; journalId: string; reversalJournalId: string; date: string }) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      const done = new Set(st.moves.filter((m) => m.kind === "adjust_out" && m.ofMove).map((m) => m.ofMove));
      return st.moves.filter((m) => m.reference === o.reference && m.journalId === o.journalId && m.kind === "receipt" && !done.has(m.moveId)).map((m) => ({ type: "StockMoved", data: {
        moveId: stableId("stockmove", `${ctx.tenant}/${ctx.book}/void/${m.moveId}`), bookId: ctx.book, itemId: m.itemId, kind: "adjust_out", qty: m.qty, location: m.location, toLocation: null, batch: m.batch,
        owned: true, value: null, ofMove: m.moveId, date: o.date, reference: `${VOID_REF}${o.reference}`, journalId: o.reversalJournalId, unit: m.unit, enteredQty: m.enteredQty, planId: null, counterAccount: null } }));
    }, tx);
  }


  /**
   * The stock effect of one delta-imported voucher, written in the import's own transaction. A receipt comes in at the value the
   * voucher states; an issue goes out at the cost the item's formula gives. Returns the journal lines that tie the value to the
   * items (receipts: inventory against the ledger the purchase was booked to; issues: cost of goods against inventory), and says
   * why nothing was written when it could not be: all of a voucher's lines are written, or none.
   */
  async deltaStock(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string }, o: DeltaStock) {
    const lines: { accountId: string; amount: string; dimensions: Record<string, string> }[] = [];
    const notes: string[] = [];
    let applied = 0;
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      const inventory = [...st.items.values()][0]?.inventoryAccount ?? null;
      const items = new Map<string, Item>();
      for (const m of o.moves) {
        const old = st.items.get(m.item.itemId);
        if (old) { items.set(old.itemId, old); continue; }
        if (!inventory) { notes.push(`${m.item.name}: the book has no stock item to take its inventory account from (load the opening stock first)`); return []; }
        items.set(m.item.itemId, { itemId: m.item.itemId, name: m.item.name, baseUnit: m.item.baseUnit, units: m.item.units, method: m.item.method, inventoryAccount: inventory, cogsAccount: o.cogsAccount,
          batchTracked: m.item.batchTracked, category: "stock_in_trade", active: true } as Item);
      }
      const events: { type: string; data: unknown }[] = [];
      const seenLoc = new Set<string>();
      const fresh: Movement[] = [];
      const todo: { m: DeltaStock["moves"][number]; item: Item; qty: bigint }[] = [];
      for (const m of o.moves) {
        const item = items.get(m.item.itemId)!;
        const factor = !m.unit || m.unit === item.baseUnit ? "1" : item.units.find((u) => u.unit === m.unit)?.factor;
        if (!factor) { notes.push(`${item.name}: unit ${m.unit} is not one of its units`); return []; }
        let qty: bigint;
        try { qty = engine.toMilli(m.qty, factor); } catch { notes.push(`${item.name}: quantity ${m.qty} is not usable (up to 3 decimals)`); return []; }
        if (qty <= 0n) { notes.push(`${item.name}: quantity ${m.qty} is not positive`); return []; }
        todo.push({ m, item, qty });
      }
      for (const { m, item, qty } of todo) {
        if (st.moves.some((x) => x.moveId === m.moveId)) continue;
        if (!st.items.has(item.itemId) && !events.some((e) => e.type === "StockItemSet" && (e.data as { itemId: string }).itemId === item.itemId)) events.push({ type: "StockItemSet", data: { ...item, bookId: ctx.book } });
        if (!st.locations.has(m.location.locationId) && !seenLoc.has(m.location.locationId)) { seenLoc.add(m.location.locationId); events.push({ type: "StockLocationSet", data: { ...m.location, active: true, bookId: ctx.book } }); }
        const data = { moveId: m.moveId, bookId: ctx.book, itemId: item.itemId, kind: m.kind, qty: qty.toString(), location: m.location.locationId, toLocation: null, batch: m.batch, owned: true,
          value: m.kind === "receipt" ? (m.value ?? "0") : null, ofMove: null, date: o.date, reference: o.reference, journalId: o.journalId, unit: m.unit ?? item.baseUnit, enteredQty: m.qty, planId: null,
          counterAccount: m.counterAccount } as EventData<"StockMoved">;
        events.push({ type: "StockMoved", data });
        fresh.push(toMovement(data, st.moves.length + fresh.length));
      }
      if (!fresh.length) return [];
      const all = [...movementsOf(st), ...fresh];
      for (const f of fresh) {
        const item = items.get(f.itemId)!, v = valueItem(f.itemId, item.method as Method, all);
        const dims = { [ITEM_DIM]: f.itemId, [MOVE_DIM]: f.moveId };
        if (v.negative) notes.push(`${item.name}: stock goes negative at ${v.negative.location} on ${v.negative.date}`);
        const mv = o.moves.find((x) => x.moveId === f.moveId)!;
        if (f.kind === "receipt") {
          const value = f.value ?? 0n;
          if (value !== 0n && mv.counterAccount) lines.push({ accountId: item.inventoryAccount, amount: value.toString(), dimensions: dims }, { accountId: mv.counterAccount, amount: (-value).toString(), dimensions: {} });
          else if (value !== 0n) notes.push(`${item.name}: the purchase has no ledger to take the value from; the movement is recorded without a journal`);
        } else {
          const cost = v.costs.get(f.moveId) ?? 0n;
          if (cost !== 0n) lines.push({ accountId: o.cogsAccount, amount: cost.toString(), dimensions: {} }, { accountId: item.inventoryAccount, amount: (-cost).toString(), dimensions: dims });
        }
        applied++;
      }
      return events;
    }, tx);
    return { lines, notes, applied };
  }

  /**
   * Take a delta voucher's stock back out when its journals are reversed: a receipt by an outgoing adjustment, an issue by an
   * incoming one at the cost it went out at, each naming the move it undoes and the journal that reversed its value.
   */
  async voidDeltaStock(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string }, o: { reference: string; journalId: string; reversalJournalId: string }) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", (st) => {
      const done = new Set(st.moves.filter((m) => m.ofMove && m.reference?.startsWith(VOID_REF)).map((m) => m.ofMove));
      const all = movementsOf(st);
      return st.moves.filter((m) => m.reference === o.reference && m.journalId === o.journalId && (m.kind === "receipt" || m.kind === "issue") && !done.has(m.moveId)).map((m) => {
        const item = st.items.get(m.itemId)!, cost = m.kind === "issue" ? (valueItem(m.itemId, item.method as Method, all).costs.get(m.moveId) ?? 0n) : null;
        return { type: "StockMoved", data: { moveId: stableId("stockmove", `${ctx.tenant}/${ctx.book}/void/${m.moveId}`), bookId: ctx.book, itemId: m.itemId, kind: m.kind === "receipt" ? "adjust_out" : "adjust_in",
          qty: m.qty, location: m.location, toLocation: null, batch: m.batch, owned: true, value: cost === null ? null : cost.toString(), ofMove: m.moveId, date: m.date, reference: `${VOID_REF}${o.reference}`,
          journalId: o.reversalJournalId, unit: m.unit, enteredQty: m.enteredQty, planId: null, counterAccount: null } };
      });
    }, tx);
  }

  /** Quantity (thousandths) and value (paise) per item, godown and batch at a date: what a migration's parallel run compares with the source. */
  async position(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const s = await this.state(tenant, book), moves = movementsOf(s);
    return { locations: [...s.locations.values()].map((l) => ({ locationId: l.locationId, name: l.name })), items: [...s.items.values()].map((i) => {
      const v = valueItem(i.itemId, i.method as Method, moves, asOf);
      return { itemId: i.itemId, name: i.name, qty: v.qty.toString(), value: v.value.toString(), byLocation: Object.fromEntries([...v.byLocation].map(([k, q]) => [k, q.toString()])),
        byBatch: Object.fromEntries([...v.byBatch].map(([k, q]) => [k, q.toString()])) };
    }) };
  }

  // ---------------------------------------------------------------- views
  async view(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [gl, s] = await Promise.all([this.book(tenant, book), this.state(tenant, book)]);
    return stockView(gl, s, asOf);
  }
  async movement(tenant: string, book: string, principal: string, from: string, to: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const s = await this.state(tenant, book), moves = movementsOf(s);
    return { from, to, items: [...s.items.values()].map((i) => {
      const r = rollForward(i.itemId, i.method as Method, moves, from, to);
      const q = (x: { qty: bigint; value: bigint }) => ({ qty: fromMilli(x.qty), value: x.value.toString() });
      return { itemId: i.itemId, name: i.name, unit: i.baseUnit, method: i.method, opening: q(r.opening), closing: q(r.closing), ties: r.ties,
        movements: Object.fromEntries(Object.entries(r.movements).map(([k, x]) => [k, q(x)])) };
    }) };
  }
}

export function stockView(gl: BookState, s: StockState, asOf: string) {
  const moves = movementsOf(s);
  const invAccounts = new Set([...s.items.values()].map((i) => i.inventoryAccount));
  const provAccounts = new Set(s.writeDowns.map((w) => w.provisionAccount));
  const g = glInventory(gl, invAccounts, asOf), p = glInventory(gl, provAccounts, asOf);
  const items = [...s.items.values()].map((i) => {
    const v = valueItem(i.itemId, i.method as Method, moves, asOf);
    const provision = -(p.byItem.get(i.itemId) ?? 0n);
    const ledger = g.byItem.get(i.itemId) ?? 0n;
    return { itemId: i.itemId, name: i.name, unit: i.baseUnit, method: i.method, qty: fromMilli(v.qty), value: v.value.toString(), heldForOthers: fromMilli(v.heldForOthers),
      byLocation: Object.fromEntries([...v.byLocation].filter(([, q]) => q !== 0n).map(([l, q]) => [l, fromMilli(q)])),
      byBatch: Object.fromEntries([...v.byBatch].filter(([, q]) => q !== 0n).map(([l, q]) => [l, fromMilli(q)])),
      unitCost: v.qty > 0n ? ((v.value * 1000n) / v.qty).toString() : null, provision: provision.toString(), carrying: (v.value - provision).toString(),
      ledger: ledger.toString(), differs: ledger !== v.value };
  });
  const total = items.reduce((t, x) => t + BigInt(x.value), 0n), ledger = items.reduce((t, x) => t + BigInt(x.ledger), 0n);
  const voided = new Set(s.moves.filter((m) => m.reference?.startsWith(VOID_REF) && m.ofMove).flatMap((m) => [m.ofMove!, m.moveId]));
  const stale = moves.filter((m) => m.date <= asOf && m.kind !== "transfer" && m.owned && !voided.has(m.moveId)).filter((m) => {
    const it = s.items.get(m.itemId)!; const v = valueItem(m.itemId, it.method as Method, moves);
    const posted = g.byMove.get(m.moveId) ?? 0n, should = (engine.INWARD.has(m.kind) ? 1n : -1n) * (v.costs.get(m.moveId) ?? 0n);
    return posted !== should;
  }).map((m) => m.moveId);
  return {
    asOf, items, totals: { value: total.toString(), ledger: ledger.toString(), untagged: g.untagged.toString(), provision: items.reduce((t, x) => t + BigInt(x.provision), 0n).toString() },
    ties: ledger === total && g.untagged === 0n, needsRevaluation: stale,
    locations: [...s.locations.values()], counts: [...s.counts.values()].map((c) => ({ ...c, countedQty: fromMilli(BigInt(c.countedQty)), systemQty: fromMilli(BigInt(c.systemQty)),
      variance: fromMilli(BigInt(c.countedQty) - BigInt(c.systemQty)) })),
    writeDowns: s.writeDowns, revaluations: s.revaluations,
    boms: [...s.boms.values()].map((vs) => { const b = bomOn(s, vs[0]!.bomId, asOf) ?? vs.at(-1)!; return { ...b, versions: vs.length, outputName: s.items.get(b.outputItemId)?.name ?? b.outputItemId,
      outputQty: fromMilli(BigInt(b.outputQty)), components: b.components.map((c) => ({ ...c, name: s.items.get(c.itemId)?.name ?? c.itemId, qty: fromMilli(BigInt(c.qty)) })),
      byProducts: b.byProducts.map((c) => ({ ...c, name: s.items.get(c.itemId)?.name ?? c.itemId, qty: fromMilli(BigInt(c.qty)) })) }; }),
    productions: s.productions.filter((r) => r.date <= asOf).slice(-100).reverse().map((r) => ({ ...r, qty: fromMilli(BigInt(r.qty)), outputName: s.items.get(r.outputItemId)?.name ?? r.outputItemId,
      components: r.components.map((c) => ({ ...c, name: s.items.get(c.itemId)?.name ?? c.itemId, standard: fromMilli(BigInt(c.standard)), actual: fromMilli(BigInt(c.actual)),
        variance: fromMilli(BigInt(c.actual) - BigInt(c.standard)) })) })),
    moves: ordered(moves).filter((m) => m.date <= asOf).slice(-200).reverse().map((m) => ({ ...s.moves[m.seq]!, qty: fromMilli(m.qty), by: s.moves[m.seq]!.by })),
  };
}

