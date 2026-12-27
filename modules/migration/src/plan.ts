/**
 * The load plan (FIN-MIG-01), computed purely from the source extract, the approved mapping and the
 * target chart. It separates the two things a migration loads:
 *
 *   1. the posted opening GL: ONE opening journal per book, dated at the cut-off, with one line per
 *      Q-Kuber account (per party on control accounts) carrying the cut-off trial balance;
 *   2. the subledger: open receivables and payables per party and document, loaded as open items
 *      that do NOT post to the GL. They must add up, per control account and party, to the opening
 *      journal's control lines: that tie is the proof nothing was posted twice or left out.
 *
 * Blocking problems stop the load; nothing is ever balanced through suspense or an invented line.
 */
import { createHash } from "node:crypto";
import type { Account, BankDetails } from "@kuber/contracts";
import { isSuspenseAccount, type NewAccountSpec } from "./mapping.ts";
import type { Extract, SrcAccount } from "./types.ts";

export interface MappingRow { sourceKey: string; accountId: string | null; partyId: string | null; newAccount: NewAccountSpec | null; status: "suggested" | "approved" }
export interface Problem { code: string; message: string; blocking: boolean }
export interface SourceRef { key: string; file: string; row: number; amount: string }
export interface PlanLine { accountId: string; partyId: string | null; amount: bigint; sources: SourceRef[] }
export interface PlanOpenItem { key: string; partyId: string; partyKey: string; accountId: string; docNo: string; docDate: string; dueDate: string | null; amount: bigint;
  kind: "receivable" | "payable"; onAccount: boolean; file: string; row: number }
export interface PlanParty { partyId: string; key: string; name: string; kind: "customer" | "vendor" | "both"; gstin?: string; pan?: string; creditDays?: number; bank?: BankDetails; file: string; row: number }
export interface ScheduleTie { kind: string; accountKey: string; items: number; scheduleValue: bigint; ledgerBalance: bigint; ties: boolean }
/** Opening stock by godown, from the items' own batch allocations: what the stock module will be loaded with, checked before it is. */
export interface StockParity {
  items: number; withAllocations: number; batches: number; godowns: { name: string | null; items: number; value: bigint }[];
  /** Items that name a cost formula the stock module does not have (it uses weighted average for them). */
  costingFallback: string[];
}
/** One stock item to load into the stock module, with the opening receipts it starts with (quantities in thousandths, values in paise). */
export interface PlanStockItem {
  key: string; name: string; baseUnit: string; units: { unit: string; factor: string }[]; method: "fifo" | "wavg"; batchTracked: boolean; hsn: string | null;
  moves: { godown: string | null; batch: string | null; qty: bigint; value: bigint; enteredQty: string }[]; file: string; row: number;
}
/**
 * What the source says about GST and TDS, checked against what Kuber's tax reports can see. Reported, not posted: the
 * opening GST and TDS balances already load as ordinary ledger lines.
 */
export interface TaxReadiness {
  gstLedgers: { key: string; head: string | null; ratePct: string | null; target: string | null; recognised: boolean }[];
  parties: { total: number; withGstin: number; regular: number; composition: number; unregistered: number; noState: number };
  tds: { ledgers: { key: string; nature: string | null; target: string | null }[]; since: string;
    /** Deducted in the income-tax year to the cut-off, per deductee (the party on the same voucher). Base is the party's line plus the deduction: approximate. */
    deductees: { partyKey: string; tds: bigint; base: bigint; vouchers: number; hasPan: boolean }[]; unattributed: bigint };
}
export interface LoadPlan {
  cutoff: string;
  stock: StockParity | null;
  tax: TaxReadiness | null;
  /** What the stock module is loaded with: set only when every stock check passed and the items tie to one mapped inventory ledger. */
  stockLoad: { accountId: string; items: PlanStockItem[] } | null;
  balances: Map<string, bigint>;
  lines: PlanLine[];
  openItems: PlanOpenItem[];
  parties: PlanParty[];
  newAccounts: (NewAccountSpec & { source: { key: string; file: string; row: number } | null })[];
  schedules: ScheduleTie[];
  sourceTotals: { debits: bigint; credits: bigint; ledgers: number };
  sourceTbChecks: { asOf: string | null; file: string; rows: number; mismatches: { accountKey: string; reported: bigint; computed: bigint }[] }[];
  problems: Problem[];
  blocked: boolean;
}

export const partyIdFor = (system: string, key: string) => `pty-${createHash("sha256").update(`${system}|${key}`).digest("hex").slice(0, 16)}`;
/** Thousandths of a unit from a decimal text with up to 3 places, or null. */
export function milli(text: string): bigint | null {
  const m = /^\s*(-?)(\d+)(?:\.(\d{1,3}))?\s*$/.exec(text);
  return m ? (m[1] ? -1n : 1n) * (BigInt(m[2]!) * 1000n + BigInt((m[3] ?? "").padEnd(3, "0"))) : null;
}
const sum = (xs: Iterable<bigint>) => { let s = 0n; for (const x of xs) s += x; return s; };
const add = <K>(m: Map<K, bigint>, k: K, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);

/** The cut-off balance of every source ledger (debit positive). */
export function cutoffBalances(x: Extract, cutoff: string): Map<string, bigint> {
  const m = new Map<string, bigint>();
  for (const b of x.openingBalances) add(m, b.accountKey, BigInt(b.amount));
  if (x.openingAsOf === "books_start") {
    for (const v of x.vouchers) if (!v.cancelled && v.date <= cutoff) for (const l of v.lines) add(m, l.accountKey, BigInt(l.amount));
  }
  return m;
}

/**
 * Open items at the cut-off. Tally: opening bills plus the bill allocations of vouchers dated on or
 * before the cut-off (New Ref / Advance open a bill, Agst Ref settles it), netted per party and bill.
 * Zoho and CSV: the open items of the export, as at the cut-off.
 */
export function cutoffOpenItems(x: Extract, cutoff: string): Extract["openItems"] {
  const items = new Map(x.openItems.filter((i) => i.docDate <= cutoff).map((i) => [i.key, { ...i }]));
  if (x.openingAsOf === "books_start") {
    const parties = new Map(x.accounts.filter((a) => a.party).map((a) => [a.key, a]));
    for (const v of x.vouchers) {
      if (v.cancelled || v.date > cutoff) continue;
      for (const l of v.lines) {
        const p = parties.get(l.accountKey);
        if (!p || !l.bills) continue;
        for (const b of l.bills) {
          const key = `${l.accountKey}|${b.name}`;
          const cur = items.get(key);
          if (cur) cur.amount = (BigInt(cur.amount) + BigInt(b.amount)).toString();
          else items.set(key, { file: v.file, row: v.row, key, partyKey: l.accountKey, docNo: b.name, docDate: v.date, dueDate: null, amount: b.amount,
            kind: p.party === "customer" ? "receivable" : "payable" });
        }
      }
    }
  }
  return [...items.values()].filter((i) => BigInt(i.amount) !== 0n);
}

/**
 * Build the plan. `accounts`: the target book's chart; `closed`: its closed accounts. `scope`: the
 * project's inventory categories (open items and schedules load only when in scope).
 */
export function buildPlan(x: Extract, cutoff: string, mapping: Map<string, MappingRow>, accounts: ReadonlyMap<string, Account>, closed: ReadonlySet<string>, scope: readonly string[]): LoadPlan {
  const problems: Problem[] = [];
  const block = (code: string, message: string) => problems.push({ code, message, blocking: true });
  const note = (code: string, message: string) => problems.push({ code, message, blocking: false });
  const srcBy = new Map(x.accounts.map((a) => [a.key, a]));
  const balances = cutoffBalances(x, cutoff);
  const partyBy = new Map(x.parties.map((p) => [p.key, p]));
  const partyIdOf = (key: string) => mapping.get(key)?.partyId ?? partyIdFor(x.system, key);
  const withItems = scope.includes("open_items");

  // Approved targets; anything with a balance must have one.
  const newAccounts = new Map<string, NewAccountSpec>();
  const target = (key: string): { accountId: string; account: Pick<Account, "isControl" | "nature" | "accountId" | "taxonomyTag"> } | null => {
    const m = mapping.get(key);
    if (!m || m.status !== "approved" || !m.accountId) return null;
    if (m.newAccount && !accounts.has(m.newAccount.accountId)) {
      newAccounts.set(m.newAccount.accountId, m.newAccount);
      return { accountId: m.newAccount.accountId, account: { accountId: m.newAccount.accountId, nature: m.newAccount.nature, isControl: false } };
    }
    const a = accounts.get(m.accountId);
    return a ? { accountId: a.accountId, account: a } : null;
  };

  const items = withItems ? cutoffOpenItems(x, cutoff) : [];
  const itemsByParty = new Map<string, bigint>();
  for (const i of items) add(itemsByParty, `${i.kind}|${i.partyKey}`, BigInt(i.amount));

  const lines = new Map<string, PlanLine>();
  const line = (accountId: string, partyId: string | null, amount: bigint, src: SourceRef) => {
    const k = `${accountId}|${partyId ?? ""}`;
    const l = lines.get(k) ?? { accountId, partyId, amount: 0n, sources: [] };
    l.amount += amount; l.sources.push(src); lines.set(k, l);
  };
  const planItems: PlanOpenItem[] = [];
  const partiesUsed = new Map<string, PlanParty>();
  const useParty = (key: string, fallbackKind: "customer" | "vendor", file: string, row: number) => {
    const p = partyBy.get(key);
    const partyId = partyIdOf(key);
    if (!partiesUsed.has(partyId)) partiesUsed.set(partyId, p ? { partyId, key, name: p.name, kind: p.kind, ...(p.gstin ? { gstin: p.gstin } : {}), ...(p.pan ? { pan: p.pan } : {}),
      ...(p.creditDays !== undefined ? { creditDays: p.creditDays } : {}), ...(p.bank ? { bank: p.bank } : {}), file: p.file, row: p.row }
      : { partyId, key, name: key, kind: fallbackKind, file, row });
    if (!p) note("party_not_in_master", `party ${key} has no master record in the source files: registered by name only`);
    return partyId;
  };

  let ledgers = 0;
  // Ledgers with a cut-off balance, and party ledgers whose bills are open even though they net to nil.
  const keys = [...new Set([...balances.keys(), ...(withItems ? items.map((i) => i.partyKey).filter((k) => srcBy.get(k)?.party) : [])])];
  for (const kind of ["receivable", "payable"] as const) {
    const ctl = [...balances].filter(([k, b]) => b !== 0n && srcBy.get(k)?.control === kind);
    if (ctl.length > 1) block("multiple_control_accounts", `${ctl.length} source ${kind} control accounts carry balances; their open items cannot be told apart: merge them in the source first`);
  }
  for (const key of keys) {
    const bal = balances.get(key) ?? 0n;
    if (bal === 0n && !(withItems && srcBy.get(key)?.party && items.some((i) => i.partyKey === key))) continue;
    if (bal !== 0n) ledgers++;
    const src: SrcAccount | undefined = srcBy.get(key);
    const ref = { key, file: src?.file ?? "", row: src?.row ?? 0, amount: bal.toString() };
    const t = target(key);
    if (!t) { block("unmapped", `source ledger ${key} (balance ${bal} paise) has no approved mapping`); continue; }
    if (closed.has(t.accountId)) { block("closed_target", `${key} is mapped to closed account ${t.accountId}`); continue; }
    if (isSuspenseAccount(t.account)) { block("suspense_target", `${key} is mapped to suspense: a mapping gap cannot be hidden there`); continue; }
    const role = src?.party ?? (src?.control === "receivable" ? "customer" : src?.control === "payable" ? "vendor" : null);
    if (role && !t.account.isControl) { block("needs_control", `${key} is a ${role} ledger: map it to a control account (the party goes on the line)`); continue; }
    if (!role && t.account.isControl) { block("control_without_party", `${key} is not a party ledger: it cannot go to control account ${t.accountId}`); continue; }
    const kind = role === "customer" ? "receivable" : "payable";
    if (src?.party) {
      // One party ledger (Tally): one control line for its party; its bills are the open items.
      const partyId = useParty(key, src.party, ref.file, ref.row);
      if (bal !== 0n) line(t.accountId, partyId, bal, ref);
      if (withItems) {
        const mine = items.filter((i) => i.partyKey === key);
        for (const i of mine) planItems.push({ key: i.key, partyId, partyKey: key, accountId: t.accountId, docNo: i.docNo, docDate: i.docDate, dueDate: i.dueDate, amount: BigInt(i.amount), kind: i.kind, onAccount: false, file: i.file, row: i.row });
        const rest = bal - sum(mine.map((i) => BigInt(i.amount)));
        if (rest !== 0n) {
          planItems.push({ key: `${key}|ON-ACCOUNT`, partyId, partyKey: key, accountId: t.accountId, docNo: "ON-ACCOUNT", docDate: cutoff, dueDate: null, amount: rest, kind, onAccount: true, file: ref.file, row: ref.row });
          note("on_account", `${key}: ${rest} paise of the ledger balance is not allocated to bills; carried as an on-account item`);
        }
      }
    } else if (role) {
      // A control account without party detail (Zoho AR/AP): split by party through the open items.
      if (!withItems) { block("control_without_items", `${key} is a control account: its balance needs the open items (in scope) to be split by party`); continue; }
      const mine = items.filter((i) => i.kind === kind);
      const byParty = new Map<string, bigint>();
      for (const i of mine) add(byParty, i.partyKey, BigInt(i.amount));
      const explained = sum(byParty.values());
      if (explained !== bal) { block("open_items_do_not_explain_control", `${key}: open items add up to ${explained} paise, the control balance is ${bal} (difference ${bal - explained})`); continue; }
      for (const [pk, amt] of byParty) {
        const partyId = useParty(pk, role, ref.file, ref.row);
        line(t.accountId, partyId, amt, { ...ref, amount: amt.toString() });
      }
      for (const i of mine) planItems.push({ key: i.key, partyId: partyIdOf(i.partyKey), partyKey: i.partyKey, accountId: t.accountId, docNo: i.docNo, docDate: i.docDate, dueDate: i.dueDate,
        amount: BigInt(i.amount), kind: i.kind, onAccount: false, file: i.file, row: i.row });
    } else {
      line(t.accountId, null, bal, ref);
    }
  }
  // Open items of parties no ledger/control balance carried: they would not tie to the GL.
  if (withItems) {
    const planned = new Set(planItems.map((i) => i.key));
    const orphans = items.filter((i) => !planned.has(i.key) && !(i.key.endsWith("|ON-ACCOUNT")));
    for (const o of orphans) {
      const src = srcBy.get(o.partyKey);
      if (src?.party) continue;                                   // its ledger's problem (unmapped, ...) is reported above
      block("orphan_open_item", `open item ${o.docNo} of ${o.partyKey} (${o.amount} paise): no control account balance carries it`);
    }
    for (const i of x.openItems) if (i.docDate > cutoff) note("open_item_after_cutoff", `open item ${i.docNo} is dated ${i.docDate}, after the cut-off: left to the delta import`);
  }

  // Every approved new account is added by the load, used at the cut-off or only after it.
  for (const [key, m] of mapping) {
    if (m.status !== "approved" || !m.newAccount || accounts.has(m.newAccount.accountId) || newAccounts.has(m.newAccount.accountId)) continue;
    newAccounts.set(m.newAccount.accountId, m.newAccount);
    void key;
  }
  const newSources = new Map<string, { key: string; file: string; row: number }>();
  for (const [key, m] of mapping) {
    const src = srcBy.get(key);
    if (m.status === "approved" && m.newAccount && src && !newSources.has(m.newAccount.accountId)) newSources.set(m.newAccount.accountId, { key, file: src.file, row: src.row });
  }
  const planLines = [...lines.values()].filter((l) => l.amount !== 0n).sort((a, b) => a.accountId.localeCompare(b.accountId) || (a.partyId ?? "").localeCompare(b.partyId ?? ""));
  const net = sum(planLines.map((l) => l.amount));
  if (net !== 0n && !problems.some((p) => p.blocking)) block("source_tb_unbalanced", `the source trial balance at ${cutoff} does not balance: debits minus credits = ${net} paise (resolve the difference in the source; it is never posted to suspense)`);
  if (planLines.length < 2 && !problems.some((p) => p.blocking)) block("nothing_to_load", "there is no cut-off balance to load");
  for (const [id, a] of newAccounts) if (!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(id) || !a.name) block("bad_new_account", `new account ${id} is not valid`);

  // The source's own trial balance(s) at the cut-off must equal the computed cut-off balances.
  const checks = x.trialBalances.filter((t) => t.asOf === null || t.asOf === cutoff).map((t) => {
    const reported = new Map<string, bigint>();
    for (const r of t.rows) add(reported, r.accountKey, BigInt(r.amount));
    const keys = new Set([...reported.keys(), ...[...balances.keys()].filter((k) => balances.get(k) !== 0n)]);
    const mismatches = [...keys].map((k) => ({ accountKey: k, reported: reported.get(k) ?? 0n, computed: balances.get(k) ?? 0n })).filter((m) => m.reported !== m.computed);
    if (mismatches.length) block("source_totals", `the source trial balance in file ${t.file.slice(0, 12)} differs from the ledgers at the cut-off on ${mismatches.length} ledger(s)`);
    return { asOf: t.asOf, file: t.file, rows: t.rows.length, mismatches };
  });

  // Stock and asset schedules tie to the ledgers they value.
  const schedules: ScheduleTie[] = [];
  for (const kind of ["stock", "assets"] as const) {
    if (!scope.includes(kind)) continue;
    const by = new Map<string, { n: number; v: bigint }>();
    for (const s of x.schedules) if (s.kind === kind && s.value !== null && s.accountKey) { const c = by.get(s.accountKey) ?? { n: 0, v: 0n }; c.n++; c.v += BigInt(s.value); by.set(s.accountKey, c); }
    for (const [accountKey, c] of by) {
      const tie = { kind, accountKey, items: c.n, scheduleValue: c.v, ledgerBalance: balances.get(accountKey) ?? 0n, ties: c.v === (balances.get(accountKey) ?? 0n) };
      schedules.push(tie);
      if (!tie.ties) block("schedule_does_not_tie", `${kind} schedule for ${accountKey}: ${c.v} paise against a ledger balance of ${tie.ledgerBalance}`);
    }
  }

  /** The items and opening receipts for the stock module, or null (with a note or a blocking problem) when they cannot be loaded. */
  function buildStockLoad(items: Extract["schedules"], allocated: Map<string, PlanStockItem["moves"]>): LoadPlan["stockLoad"] {
    const before = problems.length;
    const keys = new Set(items.map((i) => i.accountKey));
    if (keys.size !== 1 || [...keys][0] === null) { note("stock_no_ledger", "stock items are inventoried but not loaded into the stock module: the source has no single Stock-in-Hand ledger to tie them to"); return null; }
    const t = target([...keys][0]!);
    if (!t) { note("stock_ledger_unmapped", "stock items are inventoried but not loaded into the stock module: the Stock-in-Hand ledger has no approved mapping yet"); return null; }
    const out: PlanStockItem[] = [];
    for (const it of items) {
      const d = it.stock;
      if (!d) continue;
      if (it.name.length < 2) block("stock_item_name", `stock item ${it.name}: the stock module needs a name of at least 2 characters`);
      if (!d.baseUnit) block("stock_unit", `stock item ${it.name}: no base unit`);
      let moves = allocated.get(it.key);
      if (!moves) {
        const q = it.quantity ? milli((/^\s*-?\d+(?:\.\d+)?/.exec(it.quantity) ?? [""])[0]!) : 0n;
        if (q === null) { block("stock_quantity", `stock item ${it.name}: quantity ${it.quantity} has more than 3 decimal places`); continue; }
        moves = q === 0n && (it.value === null || BigInt(it.value) === 0n) ? [] : [{ godown: null, batch: null, qty: q, value: it.value === null ? -1n : BigInt(it.value), enteredQty: (/^\s*-?\d+(?:\.\d+)?/.exec(it.quantity ?? "") ?? ["0"])[0]!.trim() }];
      }
      for (const m of moves) {
        if (m.qty < 0n) block("stock_negative", `stock item ${it.name}: opens with negative stock, which the stock module does not allow`);
        else if (m.value < 0n) block("stock_value", `stock item ${it.name}: opening quantity has no value, or a negative one`);
      }
      out.push({ key: it.key, name: it.name, baseUnit: d.baseUnit ?? "", units: d.units, method: d.costing ?? "wavg", batchTracked: moves.some((m) => m.batch), hsn: d.hsn, moves, file: it.file, row: it.row });
    }
    return problems.slice(before).some((q) => q.blocking) ? null : { accountId: t.accountId, items: out };
  }

  // Each item's godown and batch allocations must add up to the item's own opening quantity and value.
  let stock: StockParity | null = null, stockLoad: LoadPlan["stockLoad"] = null;
  const stockItems = scope.includes("stock") ? x.schedules.filter((q) => q.kind === "stock") : [];
  if (stockItems.length) {
    stock = { items: stockItems.length, withAllocations: 0, batches: 0, godowns: [], costingFallback: [] };
    const byGodown = new Map<string, { name: string | null; items: Set<string>; value: bigint }>();
    const allocated = new Map<string, PlanStockItem["moves"]>();
    for (const it of stockItems) {
      const d = it.stock;
      if (!d) continue;
      if (d.costingText && !d.costing) stock.costingFallback.push(it.name);
      if (!d.allocations.length) continue;
      stock.withAllocations++;
      let q = 0n, v = 0n, bad = false;
      const moves: PlanStockItem["moves"] = [];
      for (const a of d.allocations) {
        const signed = milli(a.quantity);
        if (signed === null) { bad = true; block("stock_quantity", `stock item ${it.name}: quantity ${a.quantity} has more than 3 decimal places`); break; }
        q += signed; v += a.value === null ? 0n : BigInt(a.value);
        if (a.batch) stock.batches++;
        const k = a.godown ?? "", g = byGodown.get(k) ?? { name: a.godown, items: new Set<string>(), value: 0n };
        g.items.add(it.key); g.value += a.value === null ? 0n : BigInt(a.value); byGodown.set(k, g);
        if (signed !== 0n || (a.value !== null && BigInt(a.value) !== 0n)) moves.push({ godown: a.godown, batch: a.batch, qty: signed, value: a.value === null ? -1n : BigInt(a.value), enteredQty: a.quantity });
        if (a.unit && d.baseUnit && a.unit.toLowerCase() !== d.baseUnit.toLowerCase()) { bad = true; block("stock_unit", `stock item ${it.name}: an allocation is in ${a.unit}, not the base unit ${d.baseUnit}`); }
      }
      if (bad) continue;
      const ownMilli = it.quantity ? milli((/^\s*-?\d+(?:\.\d+)?/.exec(it.quantity) ?? [""])[0]!) : null;
      if (ownMilli !== null && ownMilli !== q) block("stock_allocations_differ", `stock item ${it.name}: its godowns and batches hold ${q} thousandths of a unit but the item opens at ${ownMilli}`);
      if (it.value !== null && BigInt(it.value) !== v) block("stock_allocations_differ", `stock item ${it.name}: its godowns and batches are worth ${v} paise but the item opens at ${it.value}`);
      allocated.set(it.key, moves);
    }
    stock.godowns = [...byGodown.values()].map((g) => ({ name: g.name, items: g.items.size, value: g.value }));
    stockLoad = buildStockLoad(stockItems, allocated);
  }

  // GST and TDS: what the source set up, and whether Kuber's tax reports will see it.
  let tax: TaxReadiness | null = null;
  if (scope.includes("tax")) {
    const gstLedgers = x.accounts.filter((a) => a.tax?.type === "gst").map((a) => {
      const t = target(a.key), book = t ? accounts.get(t.accountId) : undefined;
      // Kuber's GST registers take accounts named GST or ITC that are statutory dues (output) or statutory receivables (input).
      const recognised = !!book && /gst|itc/i.test(`${book.accountId} ${book.name}`) && (book.taxonomyTag === "BS.statutory_dues" || book.taxonomyTag === "BS.statutory_receivables");
      if (!a.tax!.head) note("gst_head_unknown", `GST ledger ${a.key}: the duty head (central, state, integrated, cess) is not stated`);
      if (t && !recognised) note("tax_account_not_recognised", `GST ledger ${a.key} loads to ${t.accountId}, which Kuber's GST registers and returns do not read (they need an account named GST or ITC under statutory dues or receivables): map it to one`);
      return { key: a.key, head: a.tax!.head, ratePct: a.tax!.ratePct, target: t?.accountId ?? null, recognised };
    });
    const ps = x.parties, tdsLedgers = x.accounts.filter((a) => a.tax?.type === "tds");
    for (const q of ps) {
      if (q.gstType === "regular" && !q.gstin) note("party_gstin_missing", `${q.name} is a regular GST taxpayer in the source but has no valid GSTIN`);
      if (q.gstType === "unregistered" && q.gstin) note("party_gstin_conflict", `${q.name} is unregistered in the source but has a GSTIN`);
    }
    const y = Number(cutoff.slice(0, 4)), since = `${Number(cutoff.slice(5, 7)) >= 4 ? y : y - 1}-04-01`;
    const tdsKeys = new Set(tdsLedgers.map((a) => a.key)), by = new Map<string, { tds: bigint; base: bigint; vouchers: number }>();
    let unattributed = 0n;
    if (tdsKeys.size) for (const v of x.vouchers) {
      if (v.cancelled || v.date < since || v.date > cutoff) continue;
      const deducted = sum(v.lines.filter((l) => tdsKeys.has(l.accountKey) && BigInt(l.amount) < 0n).map((l) => -BigInt(l.amount)));
      if (deducted === 0n) continue;
      const pl = v.lines.filter((l) => srcBy.get(l.accountKey)?.party === "vendor");
      if (pl.length !== 1) { unattributed += deducted; continue; }
      const k = pl[0]!.accountKey, gross = BigInt(pl[0]!.amount), c = by.get(k) ?? { tds: 0n, base: 0n, vouchers: 0 };
      c.tds += deducted; c.base += (gross < 0n ? -gross : gross) + (gross < 0n ? deducted : 0n); c.vouchers++; by.set(k, c);
    }
    const deductees = [...by].map(([partyKey, c]) => ({ partyKey, ...c, hasPan: !!partyBy.get(partyKey)?.pan })).sort((a, b) => a.partyKey.localeCompare(b.partyKey));
    for (const d of deductees) if (!d.hasPan) note("tds_no_pan", `${d.partyKey} had tax deducted in the year but has no PAN in the source: deduction at the higher rate applies until one is recorded`);
    if (unattributed) note("tds_unattributed", `${unattributed} paise of tax deducted in the year sits on vouchers with no single vendor ledger: it is not counted towards any deductee's threshold`);
    tax = { gstLedgers, parties: { total: ps.length, withGstin: ps.filter((q) => q.gstin).length, regular: ps.filter((q) => q.gstType === "regular").length,
      composition: ps.filter((q) => q.gstType === "composition").length, unregistered: ps.filter((q) => q.gstType === "unregistered").length, noState: ps.filter((q) => !q.state).length },
      tds: { ledgers: tdsLedgers.map((a) => ({ key: a.key, nature: a.tax!.nature, target: target(a.key)?.accountId ?? null })), since, deductees, unattributed } };
  }

  const debits = sum(planLines.filter((l) => l.amount > 0n).map((l) => l.amount)), credits = -sum(planLines.filter((l) => l.amount < 0n).map((l) => l.amount));
  return { cutoff, stock, stockLoad, tax, balances, lines: planLines, openItems: planItems, parties: [...partiesUsed.values()], newAccounts: [...newAccounts.values()].map((a) => ({ ...a, source: newSources.get(a.accountId) ?? null })), schedules,
    sourceTotals: { debits, credits, ledgers }, sourceTbChecks: checks, problems, blocked: problems.some((p) => p.blocking) };
}

// ------------------------------------------------------------------ balances of a Q-Kuber book
interface JournalLike { lines: { accountId: string; amount: string; partyId?: string }[]; txnDate: string }
/** Balance per account (and per `account|party`) over journals dated in [from, to] (either bound open). */
export function bookBalances(journals: Iterable<JournalLike>, to: string | null, from: string | null = null) {
  const byAccount = new Map<string, bigint>(), byParty = new Map<string, bigint>();
  for (const j of journals) {
    if ((to && j.txnDate > to) || (from && j.txnDate < from)) continue;
    for (const l of j.lines) {
      const v = BigInt(l.amount);
      add(byAccount, l.accountId, v);
      if (l.partyId) add(byParty, `${l.accountId}|${l.partyId}`, v);
    }
  }
  return { byAccount, byParty };
}
