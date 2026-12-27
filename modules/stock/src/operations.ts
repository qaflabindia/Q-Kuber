/**
 * Stock operations (FIN-INV-01..03), registered with the ops service by the cell. Each posts its journal with the
 * dimensions item=<item> and stockmove=<movement>, and records the movement in the stock stream in the same commit.
 *
 *   receive_stock         write: goods in at their cost (Dr inventory, Cr goods received not invoiced or the supplier);
 *                         goods held for others (consignment) are counted but never valued or posted
 *   issue_stock           write: goods out at FIFO or weighted-average cost (Dr cost of goods sold or consumption)
 *   return_stock          write: goods back to the supplier at the cost of the receipt, or back from a customer at the
 *                         cost they went out at
 *   post_count_variance   write: a recorded count's difference, once, on evidence (maker-checker)
 *   write_down_stock      write: carrying amount to net realisable value, and its reversal outside US GAAP (maker-checker)
 *   record_production     write: finished goods made under a bill of materials: components consumed at cost through work in
 *                         progress, conversion cost absorbed, by-products at net realisable value, the output at the rest
 *   revalue_stock         write: after a backdated movement, recost every later movement and post the differences, in an
 *                         open period; each run is kept as a valuation version
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Account, type EventData, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { fromMilli, valueItem, type Method } from "./engine.ts";
import { ITEM_DIM, MOVE_DIM, StockError, bomOn, glInventory, movementsOf, type Item, type StockService, type StockState } from "./service.ts";
import { INWARD, toMilli } from "./engine.ts";

export const STOCK_EXT = "stock";
export const INVENTORY = "INVENTORY", GRNI = "GRNI", COGS = "COGS", STOCK_ADJ = "STOCKADJ", INV_WD = "INVWD", INV_PROV = "INVPROV";
export const WIP = "WIP", PROD_ABSORBED = "PRODABS", PROD_VAR = "PRODVAR";
/** Dimension naming the production run on its journal lines. */
export const RUN_DIM = "prodrun";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });
export const STOCK_ACCOUNTS: Record<string, Account> = {
  [INVENTORY]: acct(INVENTORY, "Inventories", "asset", "BS.inventories"),
  [GRNI]: acct(GRNI, "Goods received not invoiced", "liability", "BS.other_current_liabilities"),
  [COGS]: acct(COGS, "Cost of goods sold", "expense", "PL.cogs"),
  [STOCK_ADJ]: acct(STOCK_ADJ, "Stock count differences", "expense", "PL.cogs"),
  [INV_WD]: acct(INV_WD, "Inventory write-down to net realisable value", "expense", "PL.cogs"),
  [INV_PROV]: acct(INV_PROV, "Provision for inventory write-down", "asset", "BS.inventories", { isContra: true }),
  [WIP]: acct(WIP, "Work in progress", "asset", "BS.inventories"),
  [PROD_ABSORBED]: acct(PROD_ABSORBED, "Production overheads absorbed into inventory", "expense", "PL.cogs", { isContra: true }),
  [PROD_VAR]: acct(PROD_VAR, "Production material cost differences", "expense", "PL.cogs"),
};
const rs = (v: bigint | string) => { const p = BigInt(v), n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not an amount: ${v}` }); return z.NEVER; }
});
const Qty = z.union([z.string(), z.number()]).transform((v) => String(v)).refine((v) => /^\d+(\.\d{1,3})?$/.test(v), "a quantity with up to three decimals");
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const mid = (ctx: OpContext, seed: string) => stableId("stockmove", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && STOCK_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, STOCK_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: STOCK_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[], label = "Ledger rules satisfied") {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label, ok: true, blocking: true }); }
  catch (e) { checks.push({ label, ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Stock", "/stock"]];
const dims = (itemId: string, moveId: string) => ({ [ITEM_DIM]: itemId, [MOVE_DIM]: moveId });

async function load(svc: StockService, ctx: OpContext, itemId: string) {
  const st = await svc.state(ctx.tenant, ctx.book);
  const item = st.items.get(itemId);
  if (!item) throw new OpsError("no_item", `${itemId} is not a stock item of this book`, 404);
  return { st, item };
}
function locationCheck(st: StockState, id: string, checks: Check[]) {
  checks.push({ label: `Location ${id} is active`, ok: !!st.locations.get(id)?.active, blocking: true });
}
type MoveData = EventData<"StockMoved">;
const move = (book: string, m: Omit<MoveData, "bookId" | "planId" | "toLocation" | "journalId"> & Partial<Pick<MoveData, "toLocation" | "journalId">>): MoveData =>
  ({ toLocation: null, journalId: null, ...m, bookId: book, planId: null });

export function stockOperations(svc: StockService): OpDef<any>[] {
  const RecInput = z.object({ itemId: Id, qty: Qty, unit: z.string().max(40).optional(), location: Id, batch: Id.optional(), date: IsoDate.optional(),
    value: Rupees.optional().describe("total cost of the goods received (purchase price less discounts, plus non-recoverable taxes and costs to bring them to the location)"),
    creditAccount: Id.default(GRNI).describe("goods received not invoiced (default), or the supplier's payable account with partyId"), partyId: Id.optional(),
    owned: z.boolean().default(true).describe("false for goods held for someone else (consignment in): counted, never valued"), reference: z.string().max(200).optional() });
  const receive: OpDef<z.infer<typeof RecInput>> = {
    name: "receive_stock", title: "Receive stock", kind: "write", gate: "policy",
    description: "Receive goods into a location at their cost: Dr inventories (with the item and the movement), Cr goods received not invoiced or the supplier. Under FIFO the receipt is a new cost layer; under weighted average it moves the average. Goods held for someone else are counted at the location but never valued or posted.",
    input: RecInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, item } = await load(svc, ctx, i.itemId), checks: Check[] = [], date = i.date ?? ctx.today;
      const qty = svc.quantity(item, i.qty, i.unit ?? null);
      checks.push({ label: "A positive quantity", ok: qty > 0n, blocking: true });
      locationCheck(st, i.location, checks);
      if (item.batchTracked) checks.push({ label: "The batch is named", ok: !!i.batch, blocking: true });
      const value = i.owned ? i.value ?? null : null;
      if (i.owned) checks.push({ label: "The cost is given", ok: value !== null, blocking: true });
      const moveId = mid(ctx, `receipt/${i.itemId}/${i.location}/${qty}/${i.reference ?? ""}`);
      const journalId = i.owned && value ? jid(ctx, `receipt/${moveId}`) : null;
      const credit = ctx.state.accounts.get(i.creditAccount) ?? STOCK_ACCOUNTS[i.creditAccount];
      if (i.owned) checks.push({ label: `${i.creditAccount} can take the credit`, ok: !!credit && credit.nature === "liability", blocking: true });
      if (credit?.isControl) checks.push({ label: "The supplier is named", ok: !!i.partyId, blocking: true });
      const lines: Line[] = journalId && value ? [{ accountId: item.inventoryAccount, amount: value.toString(), dimensions: dims(item.itemId, moveId) },
        { accountId: i.creditAccount, amount: (-value).toString(), ...(credit?.isControl && i.partyId ? { partyId: i.partyId } : {}), dimensions: dims(item.itemId, moveId) }] : [];
      const { state, actions } = withAccounts(ctx.state, [item.inventoryAccount, i.creditAccount]);
      if (lines.length) validates(state, date, lines, checks);
      const m = move(ctx.book, { moveId, itemId: item.itemId, kind: "receipt", qty: qty.toString(), location: i.location, batch: i.batch ?? null, owned: i.owned, value: value?.toString() ?? null,
        ofMove: null, date, reference: i.reference ?? null, journalId, unit: i.unit ?? item.baseUnit, enteredQty: i.qty, counterAccount: i.owned ? i.creditAccount : null });
      return { title: `Receive ${i.qty} ${i.unit ?? item.baseUnit} of ${item.name} at ${i.location}`, summary: i.owned ? `${rs(value ?? 0n)} into inventories.` : "Held for someone else: counted, not valued.",
        checks, amountPaise: value ?? 0n, actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, date, `Stock received: ${item.name}${i.reference ? ` (${i.reference})` : ""}`, lines)] : []),
          { type: "ext", module: STOCK_EXT, kind: "moved", payload: m as unknown as Record<string, unknown> }],
        data: { moveId, journalId, value: value?.toString() ?? null, qty: fromMilli(qty) }, links };
    },
  };

  const IssInput = z.object({ itemId: Id, qty: Qty, unit: z.string().max(40).optional(), location: Id, batch: Id.optional(), date: IsoDate.optional(),
    debitAccount: Id.optional().describe("cost of goods sold (the item's default) or a consumption account"), reference: z.string().max(200).optional() });
  const issue: OpDef<z.infer<typeof IssInput>> = {
    name: "issue_stock", title: "Issue stock", kind: "write", gate: "policy",
    description: "Issue goods from a location at cost (FIFO or weighted average, as set for the item): Dr cost of goods sold or a consumption account, Cr inventories. Refused if owned stock would go negative at the location, at that date or any later one.",
    input: IssInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, item } = await load(svc, ctx, i.itemId), checks: Check[] = [], date = i.date ?? ctx.today;
      const qty = svc.quantity(item, i.qty, i.unit ?? null);
      checks.push({ label: "A positive quantity", ok: qty > 0n, blocking: true });
      locationCheck(st, i.location, checks);
      if (item.batchTracked) checks.push({ label: "The batch is named", ok: !!i.batch, blocking: true });
      const moveId = mid(ctx, `issue/${i.itemId}/${i.location}/${qty}/${i.reference ?? ""}`);
      const debit = i.debitAccount ?? item.cogsAccount;
      const m = move(ctx.book, { moveId, itemId: item.itemId, kind: "issue", qty: qty.toString(), location: i.location, batch: i.batch ?? null, owned: true, value: null, ofMove: null, date,
        reference: i.reference ?? null, unit: i.unit ?? item.baseUnit, enteredQty: i.qty, counterAccount: debit });
      const p = svc.preview(st, item, m);
      checks.push({ label: "Enough stock at the location, then and later", ok: !p.negative, blocking: true, detail: p.negative ? `short by ${fromMilli(p.negative.short)} ${item.baseUnit} at ${p.negative.location} on ${p.negative.date}` : undefined });
      const journalId = p.cost > 0n ? jid(ctx, `issue/${moveId}`) : null;
      const lines: Line[] = journalId ? [{ accountId: debit, amount: p.cost.toString(), dimensions: dims(item.itemId, moveId) }, { accountId: item.inventoryAccount, amount: (-p.cost).toString(), dimensions: dims(item.itemId, moveId) }] : [];
      const { state, actions } = withAccounts(ctx.state, [debit, item.inventoryAccount]);
      if (lines.length) validates(state, date, lines, checks);
      return { title: `Issue ${i.qty} ${i.unit ?? item.baseUnit} of ${item.name} from ${i.location}`, summary: `${rs(p.cost)} at ${item.method === "fifo" ? "FIFO" : "weighted average"} cost to ${debit}.`,
        checks, amountPaise: p.cost, actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, date, `Stock issued: ${item.name}${i.reference ? ` (${i.reference})` : ""}`, lines)] : []),
          { type: "ext", module: STOCK_EXT, kind: "moved", payload: { ...m, journalId } as unknown as Record<string, unknown> }],
        data: { moveId, journalId, cost: p.cost.toString(), qty: fromMilli(qty) }, links };
    },
  };

  const RetInput = z.object({ ofMove: Id.describe("the receipt returned to the supplier, or the issue returned by the customer"), qty: Qty, unit: z.string().max(40).optional(), date: IsoDate.optional(),
    location: Id.optional(), account: Id.optional().describe("to the supplier: the account credited at receipt (default); from a customer: the account debited at issue (default)"),
    partyId: Id.optional(), reason: z.string().trim().min(3).max(500) });
  const ret: OpDef<z.infer<typeof RetInput>> = {
    name: "return_stock", title: "Return stock", kind: "write", gate: "policy",
    description: "Goods back to the supplier (against their receipt) at the cost they came in at, or back from a customer (against the issue) at the cost they went out at. Never more than was received or issued.",
    input: RetInput,
    async plan(ctx, i): Promise<Draft> {
      const st0 = await svc.state(ctx.tenant, ctx.book);
      const of = st0.moves.find((m) => m.moveId === i.ofMove);
      if (!of || (of.kind !== "receipt" && of.kind !== "issue") || !of.owned) throw new OpsError("no_move", `${i.ofMove} is not an owned receipt or issue`, 404);
      const { st, item } = await load(svc, ctx, of.itemId), checks: Check[] = [], date = i.date ?? ctx.today;
      const qty = svc.quantity(item, i.qty, i.unit ?? null);
      const already = st.moves.filter((m) => m.ofMove === of.moveId).reduce((t, m) => t + BigInt(m.qty), 0n);
      checks.push({ label: "Not more than was " + (of.kind === "receipt" ? "received" : "issued"), ok: qty > 0n && qty + already <= BigInt(of.qty), blocking: true, detail: `${fromMilli(BigInt(of.qty) - already)} ${item.baseUnit} can be returned` });
      const location = i.location ?? of.location;
      locationCheck(st, location, checks);
      const out = of.kind === "receipt";
      const moveId = mid(ctx, `return/${of.moveId}/${qty}/${already}`);
      const account = i.account ?? of.counterAccount ?? (out ? GRNI : item.cogsAccount);
      let value: bigint | null = null;
      if (!out) { const v = valueItem(item.itemId, item.method as Method, movementsOf(st)); const c = v.costs.get(of.moveId) ?? 0n; value = BigInt(of.qty) ? (c * qty + BigInt(of.qty) / 2n) / BigInt(of.qty) : 0n; }
      const m = move(ctx.book, { moveId, itemId: item.itemId, kind: out ? "return_out" : "return_in", qty: qty.toString(), location, batch: of.batch, owned: true, value: value?.toString() ?? null,
        ofMove: of.moveId, date, reference: i.reason, unit: i.unit ?? item.baseUnit, enteredQty: i.qty, counterAccount: account });
      const p = svc.preview(st, item, m);
      if (out) checks.push({ label: "The goods are still at the location", ok: !p.negative, blocking: true, detail: p.negative ? `short by ${fromMilli(p.negative.short)} ${item.baseUnit}` : undefined });
      const amt = out ? p.cost : value!;
      const acc = ctx.state.accounts.get(account) ?? STOCK_ACCOUNTS[account];
      if (acc?.isControl) checks.push({ label: "The party is named", ok: !!i.partyId, blocking: true });
      const journalId = amt > 0n ? jid(ctx, `return/${moveId}`) : null;
      const sign = out ? -1n : 1n;
      const lines: Line[] = journalId ? [{ accountId: item.inventoryAccount, amount: (sign * amt).toString(), dimensions: dims(item.itemId, moveId) },
        { accountId: account, amount: (-sign * amt).toString(), ...(acc?.isControl && i.partyId ? { partyId: i.partyId } : {}), dimensions: dims(item.itemId, moveId) }] : [];
      const { state, actions } = withAccounts(ctx.state, [account, item.inventoryAccount]);
      if (lines.length) validates(state, date, lines, checks);
      return { title: `${out ? "Return to the supplier" : "Return from the customer"}: ${i.qty} ${i.unit ?? item.baseUnit} of ${item.name}`, summary: `${rs(amt)}. ${i.reason}`,
        checks, amountPaise: amt, actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, date, `Stock returned: ${item.name}: ${i.reason}`, lines)] : []),
          { type: "ext", module: STOCK_EXT, kind: "moved", payload: { ...m, journalId } as unknown as Record<string, unknown> }],
        data: { moveId, journalId, value: amt.toString() }, links };
    },
  };

  const CntInput = z.object({ countId: Id });
  const count: OpDef<z.infer<typeof CntInput>> = {
    name: "post_count_variance", title: "Post a stock count difference", kind: "write", gate: "policy",
    personChecker: "a count difference is approved by a person other than its preparer",
    description: "Post the difference between a recorded physical count and the stock ledger at that date, once: a shortage at cost, a surplus at the current cost, against stock count differences. The count's evidence is required. Approved by a person other than the preparer.",
    input: CntInput,
    async plan(ctx, i): Promise<Draft> {
      const st0 = await svc.state(ctx.tenant, ctx.book);
      const c = st0.counts.get(i.countId);
      if (!c) throw new OpsError("no_count", `no count ${i.countId}`, 404);
      const { st, item } = await load(svc, ctx, c.itemId), checks: Check[] = [];
      checks.push({ label: "Not posted before", ok: !c.posted, blocking: true });
      checks.push({ label: "The count has evidence", ok: c.evidence.trim().length >= 3, blocking: true });
      const v = valueItem(item.itemId, item.method as Method, movementsOf(st), c.date);
      const system = c.batch ? v.byBatch.get(`${c.location}|${c.batch}`) ?? 0n : v.byLocation.get(c.location) ?? 0n;
      const diff = BigInt(c.countedQty) - system;
      if (!diff) return { title: `Count of ${item.name} at ${c.location} agrees`, summary: "Nothing to post.", checks, actions: blocked(checks) ? [] : [{ type: "ext", module: STOCK_EXT, kind: "count_nil", payload: { countId: c.countId } }], data: { diff: "0" }, links };
      const moveId = mid(ctx, `count/${c.countId}`);
      const m = move(ctx.book, { moveId, itemId: item.itemId, kind: diff > 0n ? "adjust_in" : "adjust_out", qty: (diff > 0n ? diff : -diff).toString(), location: c.location, batch: c.batch, owned: true,
        value: null, ofMove: null, date: c.date, reference: `count ${c.countId}`, unit: item.baseUnit, enteredQty: fromMilli(diff > 0n ? diff : -diff), counterAccount: STOCK_ADJ });
      const p = svc.preview(st, item, m);
      checks.push({ label: "Stock stays positive afterwards", ok: !p.negative, blocking: true });
      const value = diff > 0n ? p.cost : p.cost, sign = diff > 0n ? 1n : -1n;
      const journalId = value > 0n ? jid(ctx, `count/${c.countId}`) : null;
      const lines: Line[] = journalId ? [{ accountId: item.inventoryAccount, amount: (sign * value).toString(), dimensions: dims(item.itemId, moveId) }, { accountId: STOCK_ADJ, amount: (-sign * value).toString(), dimensions: dims(item.itemId, moveId) }] : [];
      const { state, actions } = withAccounts(ctx.state, [STOCK_ADJ, item.inventoryAccount]);
      if (lines.length) validates(state, c.date, lines, checks);
      return { title: `Count ${diff > 0n ? "surplus" : "shortage"} of ${fromMilli(diff > 0n ? diff : -diff)} ${item.baseUnit} ${item.name} at ${c.location}`, summary: `${rs(value)}. Counted ${fromMilli(BigInt(c.countedQty))}, ledger ${fromMilli(system)}. Evidence: ${c.evidence}`,
        checks, amountPaise: value, actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, c.date, `Stock count difference: ${item.name} at ${c.location}`, lines)] : []),
          { type: "ext", module: STOCK_EXT, kind: "moved", payload: { ...m, value: diff > 0n ? value.toString() : null, journalId, countId: c.countId } as unknown as Record<string, unknown> }],
        data: { moveId, journalId, diff: fromMilli(diff), value: value.toString() }, links };
    },
  };

  const WdInput = z.object({ itemId: Id, date: IsoDate.optional(), nrv: Rupees.describe("net realisable value of all the item's owned stock: estimated selling price less costs to complete and sell"),
    reason: z.string().trim().min(3).max(1000) });
  const writeDown: OpDef<z.infer<typeof WdInput>> = {
    name: "write_down_stock", title: "Write stock down to net realisable value", kind: "write", gate: "policy",
    personChecker: "a write-down to net realisable value is approved by a person other than its preparer",
    description: "Hold an item at the lower of cost and net realisable value (Ind AS 2 / IAS 2 / AS 2 / FRS 102 s.13 / ASC 330): the provision is set to cost less NRV, or released when NRV recovers (never under US GAAP, which prohibits reversing a write-down). Approved by a person other than the preparer.",
    input: WdInput,
    async plan(ctx, i): Promise<Draft> {
      const { st, item } = await load(svc, ctx, i.itemId), checks: Check[] = [], date = i.date ?? ctx.today;
      const v = valueItem(item.itemId, item.method as Method, movementsOf(st), date);
      const target = v.value > i.nrv ? v.value - i.nrv : 0n;
      const current = -(glInventory(ctx.state, new Set([INV_PROV]), date).byItem.get(item.itemId) ?? 0n);
      const delta = target - current;
      checks.push({ label: "The provision changes", ok: delta !== 0n, blocking: true, detail: `cost ${rs(v.value)}, NRV ${rs(i.nrv)}, provision ${rs(current)} → ${rs(target)}` });
      if (delta < 0n) { const us = /us gaap/i.test(ctx.state.config.framework ?? ""); checks.push({ label: "The framework allows reversing a write-down", ok: !us, blocking: true, detail: us ? "US GAAP (ASC 330-10-35-14) prohibits it" : undefined }); }
      const journalId = jid(ctx, `nrv/${item.itemId}/${date}/${target}`);
      const d = { [ITEM_DIM]: item.itemId };
      const lines: Line[] = [{ accountId: INV_WD, amount: delta.toString(), dimensions: d }, { accountId: INV_PROV, amount: (-delta).toString(), dimensions: d }];
      const { state, actions } = withAccounts(ctx.state, [INV_WD, INV_PROV]);
      if (delta) validates(state, date, lines, checks);
      const writeDownId = stableId("nrv", journalId);
      return { title: `${delta >= 0n ? "Write down" : "Release write-down of"} ${item.name}: ${rs(delta >= 0n ? delta : -delta)}`, summary: `Cost ${rs(v.value)}, NRV ${rs(i.nrv)}. ${i.reason}`,
        checks, amountPaise: delta >= 0n ? delta : -delta, actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Inventory to net realisable value: ${item.name}`, lines),
          { type: "ext", module: STOCK_EXT, kind: "written_down", payload: { writeDownId, itemId: item.itemId, date, cost: v.value.toString(), nrv: i.nrv.toString(), provision: target.toString(), change: delta.toString(), reason: i.reason, journalId, provisionAccount: INV_PROV } }],
        data: { cost: v.value.toString(), nrv: i.nrv.toString(), provision: target.toString(), change: delta.toString() }, links };
    },
  };

  const ProdInput = z.object({ bomId: Id, qty: Qty.describe("quantity of the finished good made, in its base unit"), location: Id.describe("where the finished goods are put"),
    componentLocation: Id.optional().describe("where the components are drawn from (default: the same location)"), batch: Id.optional(), date: IsoDate.optional(),
    actual: z.array(z.object({ itemId: Id, qty: Qty })).max(200).optional().describe("components actually used, where they differ from the bill"),
    conversionCost: Rupees.optional().describe("conversion cost absorbed (default: the bill's standard for this quantity, at normal capacity)"),
    reference: z.string().max(200).optional() });
  const production: OpDef<z.infer<typeof ProdInput>> = {
    name: "record_production", title: "Record finished goods production", kind: "write", gate: "policy",
    description: "Make finished goods under a bill of materials (Ind AS 2 / IAS 2 para 10-14, AS 2, FRS 102 s.13, ASC 330): each component is consumed at its FIFO or weighted-average cost into work in progress, conversion cost (labour and production overheads at normal capacity) is absorbed, by-products are taken at net realisable value, and the finished goods are received at the rest. Actual usage against the bill is shown as a usage variance. Refused if any component would go negative.",
    input: ProdInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [], date = i.date ?? ctx.today;
      const bom = bomOn(st, i.bomId, date);
      if (!bom) throw new OpsError("no_bom", `no bill of materials ${i.bomId} in force on ${date}`, 404);
      checks.push({ label: "The bill of materials is active", ok: bom.active, blocking: true });
      const out = st.items.get(bom.outputItemId)!, qty = toMilli(i.qty), base = BigInt(bom.outputQty);
      checks.push({ label: "A positive quantity", ok: qty > 0n, blocking: true });
      const from = i.componentLocation ?? i.location;
      locationCheck(st, i.location, checks);
      if (from !== i.location) locationCheck(st, from, checks);
      if (out.batchTracked) checks.push({ label: "The batch is named", ok: !!i.batch, blocking: true });
      const scale = (q: bigint) => (q * qty + base / 2n) / base;
      for (const a of i.actual ?? []) checks.push({ label: `${st.items.get(a.itemId)?.name ?? a.itemId} is a component of the bill`, ok: bom.components.some((c) => c.itemId === a.itemId), blocking: true });
      const runId = stableId("prodrun", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${i.bomId}/${qty}/${date}/${i.reference ?? ""}`);
      const lines: Line[] = [], moves: MoveData[] = [], comps: { itemId: string; moveId: string; standard: string; actual: string; cost: string }[] = [];
      const rows: string[][] = [];
      let materials = 0n;
      for (const c of bom.components) {
        const item = st.items.get(c.itemId)!, standard = scale(BigInt(c.qty));
        const given = i.actual?.find((a) => a.itemId === c.itemId);
        const actual = given ? toMilli(given.qty) : standard;
        const moveId = mid(ctx, `consume/${runId}/${c.itemId}`);
        if (item.batchTracked) checks.push({ label: `${item.name} is batch tracked: consume it by issue with its batch`, ok: false, blocking: true });
        const m = move(ctx.book, { moveId, itemId: c.itemId, kind: "consume", qty: actual.toString(), location: from, batch: null, owned: true, value: null, ofMove: null, date,
          reference: `production ${runId}`, unit: item.baseUnit, enteredQty: fromMilli(actual), counterAccount: PROD_VAR });
        const p = actual > 0n ? svc.preview(st, item, m) : { cost: 0n, negative: null };
        checks.push({ label: `Enough ${item.name} at ${from}, then and later`, ok: !p.negative, blocking: true, detail: p.negative ? `short by ${fromMilli(p.negative.short)} ${item.baseUnit} on ${p.negative.date}` : undefined });
        materials += p.cost;
        if (actual > 0n) moves.push({ ...m, journalId: null });
        comps.push({ itemId: c.itemId, moveId, standard: standard.toString(), actual: actual.toString(), cost: p.cost.toString() });
        rows.push([item.name, fromMilli(standard), fromMilli(actual), fromMilli(actual - standard), p.cost.toString()]);
        if (p.cost > 0n) lines.push({ accountId: WIP, amount: p.cost.toString(), dimensions: { ...dims(c.itemId, moveId), [RUN_DIM]: runId } },
          { accountId: item.inventoryAccount, amount: (-p.cost).toString(), dimensions: { ...dims(c.itemId, moveId), [RUN_DIM]: runId } });
      }
      const conversion = i.conversionCost ?? (BigInt(bom.conversionCost) * qty + base / 2n) / base;
      let bpValue = 0n;
      const bpMoves: { itemId: string; moveId: string; qty: string; value: string }[] = [];
      for (const b of bom.byProducts) {
        const item = st.items.get(b.itemId)!, q = scale(BigInt(b.qty)), value = (BigInt(b.nrvPerUnit) * q + 500n) / 1000n;
        const moveId = mid(ctx, `byproduct/${runId}/${b.itemId}`);
        bpValue += value;
        bpMoves.push({ itemId: b.itemId, moveId, qty: q.toString(), value: value.toString() });
        moves.push({ ...move(ctx.book, { moveId, itemId: b.itemId, kind: "produce", qty: q.toString(), location: i.location, batch: null, owned: true, value: value.toString(), ofMove: null, date,
          reference: `by-product of ${runId}`, unit: item.baseUnit, enteredQty: fromMilli(q), counterAccount: WIP }) });
        if (value > 0n) lines.push({ accountId: item.inventoryAccount, amount: value.toString(), dimensions: { ...dims(b.itemId, moveId), [RUN_DIM]: runId } });
      }
      const value = materials + conversion - bpValue;
      checks.push({ label: "By-products at net realisable value do not exceed the cost of the run", ok: value >= 0n, blocking: true });
      const outMove = mid(ctx, `produce/${runId}`);
      moves.push(move(ctx.book, { moveId: outMove, itemId: out.itemId, kind: "produce", qty: qty.toString(), location: i.location, batch: i.batch ?? null, owned: true, value: value.toString(), ofMove: null, date,
        reference: i.reference ?? `production ${runId}`, unit: out.baseUnit, enteredQty: i.qty, counterAccount: WIP }));
      if (value > 0n) lines.push({ accountId: out.inventoryAccount, amount: value.toString(), dimensions: { ...dims(out.itemId, outMove), [RUN_DIM]: runId } });
      if (materials > 0n) lines.push({ accountId: WIP, amount: (-materials).toString(), dimensions: { [RUN_DIM]: runId } });
      if (conversion > 0n) lines.push({ accountId: PROD_ABSORBED, amount: (-conversion).toString(), dimensions: { [ITEM_DIM]: out.itemId, [RUN_DIM]: runId } });
      const journalId = lines.length ? jid(ctx, `production/${runId}`) : null;
      const { state, actions } = withAccounts(ctx.state, [WIP, PROD_ABSORBED, PROD_VAR, out.inventoryAccount, ...bom.components.map((c) => st.items.get(c.itemId)!.inventoryAccount), ...bom.byProducts.map((b) => st.items.get(b.itemId)!.inventoryAccount)]);
      if (lines.length) validates(state, date, lines, checks);
      const record = { runId, bomId: bom.bomId, version: bom.version, outputItemId: out.itemId, qty: qty.toString(), location: i.location, date, journalId, outputMoveId: outMove,
        materials: materials.toString(), conversion: conversion.toString(), byProducts: bpValue.toString(), value: value.toString(), reference: i.reference ?? null, components: comps, byProductMoves: bpMoves };
      const unit = qty > 0n ? (value * 1000n + qty / 2n) / qty : 0n;
      return { title: `Produce ${i.qty} ${out.baseUnit} of ${out.name}`, summary: `Materials ${rs(materials)} + conversion ${rs(conversion)}${bpValue ? ` − by-products ${rs(bpValue)}` : ""} = ${rs(value)} into finished goods (${rs(unit)} a ${out.baseUnit}).`,
        checks, amountPaise: value, actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, date, `Production: ${i.qty} ${out.baseUnit} ${out.name} (bill v${bom.version})`, lines)] : []),
          ...moves.map((m) => ({ type: "ext", module: STOCK_EXT, kind: "moved", payload: { ...m, journalId } as unknown as Record<string, unknown> }) as Action),
          { type: "ext", module: STOCK_EXT, kind: "produced", payload: record as unknown as Record<string, unknown> }],
        sections: [{ title: "Components", kind: "table", columns: ["Component", "Standard", "Actual", "Usage variance", "Cost"], money: [4], rows }],
        data: { ...record, qty: fromMilli(qty) }, links };
    },
  };

  const RevInput = z.object({ date: IsoDate.optional().describe("the (open) date the corrections are posted on") });
  const revalue: OpDef<z.infer<typeof RevInput>> = {
    name: "revalue_stock", title: "Recost stock after backdated movements", kind: "write", gate: "policy",
    description: "Recalculate every movement's cost from the full timeline (FIFO or weighted average) and post the difference between what was posted and what it should be, item by item, on a date in an open period. Locked periods are never changed. Each run is kept as a valuation version.",
    input: RevInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [], date = i.date ?? ctx.today;
      const moves = movementsOf(st), posted = glInventory(ctx.state, new Set([...st.items.values()].map((x) => x.inventoryAccount)), "9999-12-31").byMove;
      const lines: Line[] = [], rows: { moveId: string; itemId: string; posted: string; should: string; delta: string }[] = [];
      const vals = new Map<string, ReturnType<typeof valueItem>>();
      for (const it of st.items.values()) vals.set(it.itemId, valueItem(it.itemId, it.method as Method, moves));
      for (const m of st.moves) {
        if (!m.owned || m.kind === "transfer") continue;
        const item = st.items.get(m.itemId) as Item, v = vals.get(m.itemId)!;
        const sign = INWARD.has(m.kind) ? 1n : -1n;
        const should = sign * (v.costs.get(m.moveId) ?? 0n), was = posted.get(m.moveId) ?? 0n, delta = should - was;
        if (!delta) continue;
        rows.push({ moveId: m.moveId, itemId: m.itemId, posted: was.toString(), should: should.toString(), delta: delta.toString() });
        lines.push({ accountId: item.inventoryAccount, amount: delta.toString(), dimensions: dims(m.itemId, m.moveId) });
        lines.push({ accountId: m.counterAccount ?? item.cogsAccount, amount: (-delta).toString(), dimensions: dims(m.itemId, m.moveId) });
      }
      checks.push({ label: "Something to recost", ok: rows.length > 0, blocking: true, detail: rows.length ? `${rows.length} movements` : "every movement is posted at its cost" });
      if (lines.length) validates(ctx.state, date, lines, checks);
      const journalId = jid(ctx, `revalue/${date}`), runId = stableId("stockrevalue", journalId);
      return { title: `Recost ${rows.length} stock movements`, summary: `Differences posted on ${date}.`, checks,
        amountPaise: rows.reduce((t, r) => t + (BigInt(r.delta) < 0n ? -BigInt(r.delta) : BigInt(r.delta)), 0n),
        actions: blocked(checks) ? [] : [postJ(journalId, date, "Stock recosted after backdated movements", lines), { type: "ext", module: STOCK_EXT, kind: "revalued", payload: { runId, date, moves: rows, journalId } }],
        sections: [{ title: "Movements", kind: "table", columns: ["Movement", "Item", "Posted", "Should be", "Difference"], money: [2, 3, 4], rows: rows.map((r) => [r.moveId, r.itemId, r.posted, r.should, r.delta]) }],
        data: { rows }, links };
    },
  };
  return [receive, issue, ret, count, writeDown, production, revalue];
}

export const stockExtension = (svc: StockService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof StockError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
