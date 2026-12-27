/**
 * HO and branch operations (design 6.5, FIN-GRP-01, POL-505), registered with the ops service by the
 * cell like every other operation: planned, stored, approved and committed under the same guard.
 *
 * Writes:
 *   branch_link      HO links a branch book of the same legal entity          (HO book; a person commits)
 *   branch_gstin     the GSTIN this book is registered under                    (that book; a person commits)
 *   branch_transfer  send cash, a charge or goods to the other side; in transit until confirmed (sending book)
 *   branch_receive   confirm what arrived; anything short stays in transit     (receiving book)
 * Reads: branch_transfers, branch_reconciliation, branch_combination.
 *
 * A plan touches only its own book: the receiver's entry is never posted by the sender, nor the reverse.
 */
import { z } from "zod";
import { IsoDate, canonical, parseAmount, stableId, type Account, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import type { Action, Check, Draft, OpContext, OpDef, Section } from "@kuber/ops";
import {
  BRANCH_LOADING, BRANCH_TRANSFER_DIM, IN_TRANSIT_ALERT_DAYS, gstOn, loadingAccount, outstanding, reciprocalAccount, taxOf, taxUpTo, transferIdOf, withAccounts,
  type BranchLink, type Branches, type SendPayload,
} from "./branch.ts";

const EXT = "branch";
const EVENT = "EVT-INTERBRANCH-TRANSFER";
const rs = (p: bigint) => { const n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}${n % 100n ? "." + String(n % 100n).padStart(2, "0") : ""}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p; }
  catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});
const AccountIdIn = z.string().min(1).transform((s) => s.trim().toUpperCase());
const blocked = (title: string, checks: Check[]): Draft => ({ title, summary: checks.filter((c) => !c.ok).map((c) => `${c.label}: ${c.detail ?? "no"}`).join("; "), actions: [], checks });
const stop = (checks: Check[]) => checks.some((c) => c.blocking && !c.ok);

/** Ledger rules on the plan's lines, with the accounts the plan itself adds. */
function ledgerCheck(s: BookState, adds: Account[], date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(withAccounts(s, adds), date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
/** The accounts of `want` this book does not have yet: added by the plan itself. */
const missing = (s: BookState, want: Account[]): Account[] => want.filter((a) => !s.accounts.has(a.accountId));
const addActions = (adds: Account[]): Action[] => adds.map((account) => ({ type: "gl", command: { kind: "AddAccount", account } }));

export function branchOperations(svc: Branches): OpDef<any>[] {
  /**
   * How this book and `other` are related: HO and one of its branches (`link` is that pair), or two
   * branches of one HO (`sibling`; `link` is this book's own link, so its reciprocal is the Head Office account).
   */
  const routeFor = async (ctx: OpContext, other: string, checks: Check[]): Promise<{ link: BranchLink; sibling: boolean } | null> => {
    const links = await svc.links(ctx.tenant);
    const direct = links.find((l) => (l.hoBookId === ctx.book && l.branchBookId === other) || (l.hoBookId === other && l.branchBookId === ctx.book));
    const mine = links.find((l) => l.branchBookId === ctx.book), theirs = links.find((l) => l.branchBookId === other);
    const sibling = !direct && mine && theirs && mine.hoBookId === theirs.hoBookId ? mine : undefined;
    const link = direct ?? sibling;
    checks.push({ label: "The two books are head office and a branch, or two branches of one head office", ok: !!link, blocking: true,
      detail: direct ? `${direct.hoBookId} (HO) and ${direct.branchBookId} (${direct.name})` : sibling ? `branches of ${sibling.hoBookId}; HO routes it through its Branch accounts (branch_route)`
        : `${ctx.book} and ${other} are not linked (branch_link on the HO book)` });
    return link ? { link, sibling: !!sibling } : null;
  };
  /** POL-505 sets autonomy L3; Q-Kuber is stricter: an agent's commit of any branch transfer waits for a person. */
  const PERSON = "transfers between head office and branches always need a person as checker";

  // ---------------------------------------------------------------- branch_link (HO book)
  const branchLink: OpDef<any> = {
    name: "branch_link", title: "Link a branch book to this head office", kind: "write", gate: "human",
    description: "Decentralised branch accounting (design 6.5): register another book of the SAME legal entity as a branch of this (head-office) book. Transfers between them are then sent and confirmed at each end, reconciled and combined at period end. Run on the HO book.",
    input: z.object({ branchBook: z.string().min(1).max(200), name: z.string().min(2).max(200) }),
    async plan(ctx, i) {
      const checks: Check[] = [];
      const links = await svc.links(ctx.tenant);
      const br = await svc.d.gl.state(ctx.tenant, i.branchBook);
      checks.push({ label: "The branch book exists", ok: br.exists, blocking: true, detail: br.exists ? undefined : `no book ${i.branchBook}` });
      checks.push({ label: "The branch is another book", ok: i.branchBook !== ctx.book, blocking: true });
      if (br.exists) {
        checks.push({ label: "Same legal entity", ok: br.config.legalEntityId === ctx.state.config.legalEntityId, blocking: true,
          detail: `${ctx.book}: ${ctx.state.config.legalEntityId}, ${i.branchBook}: ${br.config.legalEntityId}${br.config.legalEntityId === ctx.state.config.legalEntityId ? "" : " (between legal entities use intercompany: group_ic_link)"}` });
        checks.push({ label: "Both are statutory books", ok: ctx.state.config.basis === "statutory" && br.config.basis === "statutory", blocking: true,
          detail: `${ctx.book}: ${ctx.state.config.basis}, ${i.branchBook}: ${br.config.basis}` });
      }
      checks.push({ label: "This book is not itself a branch", ok: !links.some((l) => l.branchBookId === ctx.book), blocking: true });
      checks.push({ label: "The branch book is not linked already", ok: !links.some((l) => l.branchBookId === i.branchBook || l.hoBookId === i.branchBook), blocking: true });
      let sees = true;
      try { await svc.d.guard.authorize(ctx.tenant, ctx.onBehalfOf ?? ctx.principal, "read", { book: i.branchBook }); } catch { sees = false; }
      checks.push({ label: "You can see the branch book", ok: sees, blocking: true, detail: sees ? undefined : `${i.branchBook} is outside your book scope` });
      if (stop(checks)) return blocked("Cannot link the branch", checks);
      return { title: `Link ${i.branchBook} (${i.name}) as a branch of ${ctx.book}`, checks,
        summary: `${ctx.book} keeps a Branch account for ${i.name}; ${i.branchBook} keeps a Head Office account. Each is opened by that book's first transfer.`,
        actions: [{ type: "ext", module: EXT, kind: "linkBranch", payload: { legalEntityId: ctx.state.config.legalEntityId, hoBookId: ctx.book, branchBookId: i.branchBook, name: i.name } }] };
    },
  };

  // ---------------------------------------------------------------- branch_gstin (any linked book)
  const branchGstin: OpDef<any> = {
    name: "branch_gstin", title: "Register this book's GSTIN", kind: "write", gate: "human",
    description: "The GSTIN this head-office or branch book is registered under. Transfers of goods or charges between two books with different GSTINs are taxable supplies (each GSTIN is a distinct person): IGST between states, CGST and SGST within one.",
    input: z.object({ gstin: z.string().trim().toUpperCase().pipe(z.string().regex(/^[0-9]{2}[A-Z0-9]{13}$/, "a GSTIN is 15 characters, starting with the 2-digit state code")) }),
    async plan(ctx, i) {
      const checks: Check[] = [];
      const links = await svc.links(ctx.tenant);
      checks.push({ label: "This book is a head office or a branch", ok: links.some((l) => l.hoBookId === ctx.book || l.branchBookId === ctx.book), blocking: true });
      const current = await svc.gstin(ctx.tenant, ctx.book);
      checks.push({ label: "A change", ok: current !== i.gstin, blocking: true, detail: current ? `currently ${current}` : "none registered" });
      if (stop(checks)) return blocked("Cannot register the GSTIN", checks);
      return { title: `${ctx.book}: GSTIN ${i.gstin}`, summary: current ? `replaces ${current} for transfers from now on` : `state ${i.gstin.slice(0, 2)}`, checks,
        actions: [{ type: "ext", module: EXT, kind: "setGstin", payload: { legalEntityId: ctx.state.config.legalEntityId, gstin: i.gstin } }] };
    },
  };

  // ---------------------------------------------------------------- branch_transfer (sending book)
  const branchTransfer: OpDef<any> = {
    name: "branch_transfer", title: "Send a transfer to head office or a branch", kind: "write", gate: "policy", event: EVENT,
    description: "Send cash, a charge (an expense recharged) or goods to head office or a branch of the same legal entity. This book posts its side against its reciprocal account; the other side confirms what arrived with branch_receive, and anything short stays in transit. kind cash: `account` is the money account paid from. kind charge: `account` is the expense recovered. kind goods: `account` is the stock account and `amount` the invoice price; from HO to a branch give `cost` too (the loading goes to a stock reserve); from a branch back to HO no cost (HO states it when it confirms). Between two branches only cash and charges, which HO then routes (branch_route). Between two GSTINs, goods and charges carry GST at `gstRate`.",
    personChecker: PERSON,
    input: z.object({ toBook: z.string().min(1).max(200), kind: z.enum(["cash", "charge", "goods"]), amount: Rupees, cost: Rupees.optional(),
      account: AccountIdIn, date: IsoDate.optional(), narration: z.string().min(2).max(200), gstRate: z.number().min(0).max(40).optional() }),
    async plan(ctx, i) {
      const s = ctx.state, checks: Check[] = [];
      const route = await routeFor(ctx, i.toBook, checks);
      if (!route) return blocked("Cannot send", checks);
      const { link, sibling } = route;
      const fromHo = link.hoBookId === ctx.book;
      const date = i.date ?? ctx.today;
      const acct = s.accounts.get(i.account);
      const nature = { cash: "a money account", charge: "an expense account", goods: "a stock (asset) account" }[i.kind as "cash"];
      const fits = !!acct && (i.kind === "cash" ? acct.isCashLike : i.kind === "charge" ? acct.nature === "expense" : acct.nature === "asset" && !acct.isCashLike);
      checks.push({ label: `Account ${i.account} is ${nature}`, ok: fits, blocking: true, detail: acct ? `${acct.name} (${acct.nature}${acct.isCashLike ? ", money" : ""})` : "no such account" });
      let cost: bigint | null = null, loading = 0n;
      if (i.kind === "goods" && sibling) checks.push({ label: "Goods move between head office and a branch", ok: false, blocking: true, detail: "between two branches only cash and charges" });
      else if (i.kind === "goods" && fromHo) {
        cost = i.cost ?? null;
        checks.push({ label: "Cost of the goods given, not above the invoice price", ok: cost !== null && cost <= i.amount, blocking: true,
          detail: cost === null ? "cost is required for goods" : `cost ${rs(cost)}, invoice price ${rs(i.amount)}` });
        loading = cost !== null && cost <= i.amount ? i.amount - cost : 0n;
      } else if (i.kind === "goods") checks.push({ label: "A return to HO carries no cost: HO states it when it confirms", ok: i.cost === undefined, blocking: true });
      else checks.push({ label: "No cost for cash or a charge", ok: i.cost === undefined, blocking: true });
      // GST: each GSTIN is a distinct person; goods and charges between two of them are a taxable supply.
      const [mine, theirs] = await Promise.all([svc.gstin(ctx.tenant, ctx.book), svc.gstin(ctx.tenant, i.toBook)]);
      let tax: ReturnType<typeof gstOn> | null = null;
      if (i.kind !== "cash" && (mine || theirs)) {
        checks.push({ label: "Both books have a GSTIN, or neither", ok: !!mine && !!theirs, blocking: true, detail: `${ctx.book}: ${mine ?? "none"}, ${i.toBook}: ${theirs ?? "none"}` });
        if (mine && theirs && mine !== theirs) {
          checks.push({ label: "GST rate given for a taxable transfer between GSTINs", ok: i.gstRate !== undefined, blocking: true });
          if (i.gstRate !== undefined) tax = gstOn(i.amount, Math.round(i.gstRate * 100), mine, theirs);
          if (!s.accounts.has("GSTOUT")) checks.push({ label: "GST output account GSTOUT exists", ok: false, blocking: true });
        }
      }
      if (stop(checks)) return blocked("Cannot send", checks);
      const taxAmt = tax ? tax.igstPaise + tax.cgstPaise + tax.sgstPaise : 0n;
      const value = i.amount + taxAmt;
      const recip = reciprocalAccount(ctx.book, link);
      const adds = missing(s, [recip, ...(loading > 0n ? [loadingAccount()] : [])]);
      const transferId = transferIdOf(ctx.tenant, ctx.book, s.version, canonical({ ...i, amount: i.amount.toString(), cost: i.cost?.toString() ?? null, date }));
      const tag = { [BRANCH_TRANSFER_DIM]: transferId };
      const lines: Line[] = [{ accountId: recip.accountId, amount: value.toString(), dimensions: tag }];
      if (i.kind === "goods" && cost !== null) {
        lines.push({ accountId: i.account, amount: (-cost).toString(), dimensions: tag });
        if (loading > 0n) lines.push({ accountId: BRANCH_LOADING, amount: (-loading).toString(), dimensions: tag });
      } else lines.push({ accountId: i.account, amount: (-i.amount).toString(), dimensions: tag });
      if (taxAmt) lines.push({ accountId: "GSTOUT", amount: (-taxAmt).toString(), dimensions: tag });
      ledgerCheck(s, adds, date, lines, checks);
      const journalId = stableId("branch-transfer-journal", transferId);
      const payload: SendPayload = { transferId, legalEntityId: link.legalEntityId, fromBookId: ctx.book, toBookId: i.toBook, kind: i.kind, sentOn: date, narration: i.narration,
        valuePaise: value.toString(), costPaise: cost?.toString() ?? null, loadingPaise: loading.toString(), senderJournalId: journalId,
        tax: tax ? { supplierGstin: tax.supplierGstin, recipientGstin: tax.recipientGstin, rateBp: tax.rateBp, taxablePaise: tax.taxablePaise.toString(),
          igstPaise: tax.igstPaise.toString(), cgstPaise: tax.cgstPaise.toString(), sgstPaise: tax.sgstPaise.toString() } : null };
      const sections: Section[] = [{ title: "Transfer", kind: "kv", rows: [["From", ctx.book], ["To", i.toBook], ["Kind", i.kind], ["Value the receiver owes", rs(value)],
        ...(cost !== null ? [["Cost", rs(cost)], ["Loading (stock reserve)", rs(loading)]] : []),
        ...(tax ? [["Tax invoice", `numbered at commit; ${tax.igstPaise ? `IGST ${rs(tax.igstPaise)}` : `CGST ${rs(tax.cgstPaise)} + SGST ${rs(tax.sgstPaise)}`} at ${tax.rateBp / 100}% on ${rs(tax.taxablePaise)}`],
          ["Supplier / recipient GSTIN", `${tax.supplierGstin} / ${tax.recipientGstin}`]] : [])] as (string | number | null)[][] }];
      return { title: `Send ${i.kind} ${rs(value)} to ${i.toBook}`, checks, sections, amountPaise: value, data: { transferId, toBook: i.toBook },
        summary: `${ctx.book} posts its side now; ${i.toBook} confirms what arrives (branch_receive)${sibling ? `, and ${link.hoBookId} routes it through its Branch accounts (branch_route)` : ""}. Until then ${rs(value)} is in transit.`,
        actions: [...addActions(adds),
          { type: "gl", command: { kind: "PostJournal", journalId, txnDate: date, narration: `${i.narration} (to ${i.toBook})`, lines, autonomy: "human", entry: "manual" } },
          { type: "ext", module: EXT, kind: "sendTransfer", payload }] };
    },
  };

  // ---------------------------------------------------------------- branch_receive (receiving book)
  const branchReceive: OpDef<any> = {
    name: "branch_receive", title: "Confirm a transfer from head office or a branch", kind: "write", gate: "policy", event: EVENT,
    description: "Confirm what actually arrived of a transfer sent to this book (see branch_transfers). This book posts its side: `account` is the money account (cash), the expense (charge) or the stock account (goods). Goods returned by a branch: HO gives their `cost`, and the loading on them leaves the stock reserve. Confirm less than was sent and the rest stays in transit, open and visible; a later confirmation clears it, or branch_writeoff closes what never arrived.",
    personChecker: PERSON,
    input: z.object({ transferId: z.string().min(1).max(200), amount: Rupees.optional(), account: AccountIdIn, date: IsoDate.optional(), cost: Rupees.optional() }),
    async plan(ctx, i) {
      const s = ctx.state, checks: Check[] = [];
      const t = await svc.transfer(ctx.tenant, i.transferId);
      checks.push({ label: "The transfer exists and is addressed to this book", ok: !!t && t.toBookId === ctx.book, blocking: true, detail: t ? `to ${t.toBookId}` : `no transfer ${i.transferId}` });
      if (!t || t.toBookId !== ctx.book) return blocked("Cannot confirm", checks);
      const route = await routeFor(ctx, t.fromBookId, checks);
      const link = route?.link;
      const open = outstanding(t);
      const amount = i.amount ?? open;
      checks.push({ label: "Something is still in transit", ok: open > 0n, blocking: true, detail: `sent ${rs(t.valuePaise)}, confirmed ${rs(t.receivedPaise)}` });
      checks.push({ label: "Not more than is in transit", ok: amount > 0n && amount <= open, blocking: true, detail: `confirming ${rs(amount)} of ${rs(open)}` });
      const date = i.date ?? ctx.today;
      checks.push({ label: "Not dated before it was sent", ok: date >= t.sentOn, blocking: true, detail: `sent on ${t.sentOn}` });
      const acct = s.accounts.get(i.account);
      const fits = !!acct && (t.kind === "cash" ? acct.isCashLike : t.kind === "charge" ? acct.nature === "expense" : acct.nature === "asset" && !acct.isCashLike);
      checks.push({ label: `Account ${i.account} fits a ${t.kind} transfer`, ok: fits, blocking: true, detail: acct ? `${acct.name} (${acct.nature})` : "no such account" });
      const tax = taxOf(t.tax);
      const taxPart = taxUpTo(tax, t.valuePaise, t.receivedPaise + amount) - taxUpTo(tax, t.valuePaise, t.receivedPaise);
      if (taxPart) checks.push({ label: "GST input account GSTIN exists", ok: s.accounts.has("GSTIN"), blocking: true });
      // Goods a branch returns to HO: back into stock at HO's cost; the loading on them leaves the stock reserve.
      const isReturn = t.kind === "goods" && !!link && t.toBookId === link.hoBookId && t.fromBookId === link.branchBookId;
      if (isReturn) checks.push({ label: "Cost of the returned goods given, not above their invoice price", ok: i.cost !== undefined && i.cost <= amount - taxPart, blocking: true,
        detail: i.cost === undefined ? "HO states the cost of goods returned by a branch" : `cost ${rs(i.cost)}, invoice price ${rs(amount - taxPart)}` });
      else checks.push({ label: "No cost except for goods returned to HO", ok: i.cost === undefined, blocking: true });
      if (!link || stop(checks)) return blocked("Cannot confirm", checks);
      const recip = reciprocalAccount(ctx.book, link);
      const loadingBack = isReturn ? amount - taxPart - i.cost! : 0n;
      const adds = missing(s, [recip, ...(loadingBack > 0n ? [loadingAccount()] : [])]);
      const tag = { [BRANCH_TRANSFER_DIM]: t.transferId };
      const lines: Line[] = [{ accountId: i.account, amount: (isReturn ? i.cost! : amount - taxPart).toString(), dimensions: tag }];
      if (loadingBack > 0n) lines.push({ accountId: BRANCH_LOADING, amount: loadingBack.toString(), dimensions: tag });
      if (taxPart) lines.push({ accountId: "GSTIN", amount: taxPart.toString(), dimensions: tag });
      lines.push({ accountId: recip.accountId, amount: (-amount).toString(), dimensions: tag });
      ledgerCheck(s, adds, date, lines, checks);
      const receiptId = stableId("branch-receipt", `${t.transferId}/${t.receivedPaise}`);
      const journalId = stableId("branch-receipt-journal", receiptId);
      const short = open - amount;
      return { title: `Confirm ${rs(amount)} of ${t.kind} from ${t.fromBookId}`, checks, amountPaise: amount, data: { transferId: t.transferId },
        summary: short ? `${rs(short)} stays in transit, open and visible until confirmed or explained.` : "Received in full.",
        sections: [{ title: "Transfer", kind: "kv", rows: [["From", t.fromBookId], ["Sent on", t.sentOn], ["Sent", rs(t.valuePaise)], ["Confirmed before", rs(t.receivedPaise)],
          ["Confirming now", rs(amount)], ["Still in transit after this", rs(short)], ...(t.tax ? [["Tax invoice", t.tax.invoiceNo ?? ""], ["Input credit now", rs(taxPart)]] : [])] as (string | number | null)[][] }],
        actions: [...addActions(adds),
          { type: "gl", command: { kind: "PostJournal", journalId, txnDate: date, narration: `${t.narration} (from ${t.fromBookId})`, lines, autonomy: "human", entry: "manual" } },
          { type: "ext", module: EXT, kind: "receiveTransfer", payload: { transferId: t.transferId, receiptId, amountPaise: amount.toString(), receivedBefore: t.receivedPaise.toString(),
            receivedOn: date, receiverJournalId: journalId } }] };
    },
  };

  // ---------------------------------------------------------------- branch_writeoff (receiving book)
  const branchWriteoff: OpDef<any> = {
    name: "branch_writeoff", title: "Write off what never arrived of a transfer", kind: "write", gate: "policy", event: EVENT, personChecker: PERSON,
    description: "Close the part of a transfer to this book that never arrived (lost, stolen, damaged): this book posts it to the expense account given, with the reason, and the transfer is closed. The sender's books are not touched.",
    input: z.object({ transferId: z.string().min(1).max(200), account: AccountIdIn, reason: z.string().min(3).max(500), date: IsoDate.optional() }),
    async plan(ctx, i) {
      const s = ctx.state, checks: Check[] = [];
      const t = await svc.transfer(ctx.tenant, i.transferId);
      checks.push({ label: "The transfer exists and is addressed to this book", ok: !!t && t.toBookId === ctx.book, blocking: true, detail: t ? `to ${t.toBookId}` : `no transfer ${i.transferId}` });
      if (!t || t.toBookId !== ctx.book) return blocked("Cannot write off", checks);
      const route = await routeFor(ctx, t.fromBookId, checks);
      const open = outstanding(t);
      checks.push({ label: "Something is still in transit", ok: open > 0n, blocking: true, detail: `sent ${rs(t.valuePaise)}, confirmed ${rs(t.receivedPaise)}` });
      const date = i.date ?? ctx.today;
      checks.push({ label: "Not dated before it was sent", ok: date >= t.sentOn, blocking: true, detail: `sent on ${t.sentOn}` });
      const acct = s.accounts.get(i.account);
      checks.push({ label: `Account ${i.account} is an expense account`, ok: acct?.nature === "expense", blocking: true, detail: acct ? `${acct.name} (${acct.nature})` : "no such account" });
      if (!route || stop(checks)) return blocked("Cannot write off", checks);
      const recip = reciprocalAccount(ctx.book, route.link);
      const adds = missing(s, [recip]);
      const tag = { [BRANCH_TRANSFER_DIM]: t.transferId };
      const lines: Line[] = [{ accountId: i.account, amount: open.toString(), dimensions: tag }, { accountId: recip.accountId, amount: (-open).toString(), dimensions: tag }];
      ledgerCheck(s, adds, date, lines, checks);
      const journalId = stableId("branch-writeoff-journal", t.transferId);
      return { title: `Write off ${rs(open)} of ${t.kind} from ${t.fromBookId} that never arrived`, checks, amountPaise: open, data: { transferId: t.transferId },
        summary: `${rs(open)} to ${i.account}: ${i.reason}. The transfer is closed; ${t.fromBookId}'s books are not touched.`,
        actions: [...addActions(adds),
          { type: "gl", command: { kind: "PostJournal", journalId, txnDate: date, narration: `Not received: ${t.narration} (from ${t.fromBookId}): ${i.reason}`, lines, autonomy: "human", entry: "manual" } },
          { type: "ext", module: EXT, kind: "writeOffTransfer", payload: { transferId: t.transferId, amountPaise: open.toString(), receivedBefore: t.receivedPaise.toString(), reason: i.reason, journalId } }] };
    },
  };

  // ---------------------------------------------------------------- branch_route (HO book)
  const branchRoute: OpDef<any> = {
    name: "branch_route", title: "Route a transfer between two branches", kind: "write", gate: "policy", event: EVENT, personChecker: PERSON,
    description: "A transfer between two branches of this head office: HO records it in its own book, debiting the receiving branch's Branch account and crediting the sender's, so each HO/branch pair reconciles. Run on the HO book.",
    input: z.object({ transferId: z.string().min(1).max(200), date: IsoDate.optional() }),
    async plan(ctx, i) {
      const s = ctx.state, checks: Check[] = [];
      const t = await svc.transfer(ctx.tenant, i.transferId);
      const links = (await svc.links(ctx.tenant)).filter((l) => l.hoBookId === ctx.book);
      const from = links.find((l) => l.branchBookId === t?.fromBookId), to = links.find((l) => l.branchBookId === t?.toBookId);
      checks.push({ label: "A transfer between two branches of this head office", ok: !!t && !!from && !!to, blocking: true, detail: t ? `${t.fromBookId} → ${t.toBookId}` : `no transfer ${i.transferId}` });
      checks.push({ label: "Not routed already", ok: !t?.routedPlanId, blocking: true });
      if (!t || !from || !to || stop(checks)) return blocked("Cannot route", checks);
      const date = i.date ?? (t.sentOn > ctx.today ? t.sentOn : ctx.today);
      const tag = { [BRANCH_TRANSFER_DIM]: t.transferId };
      const recipTo = reciprocalAccount(ctx.book, to), recipFrom = reciprocalAccount(ctx.book, from);
      const adds = missing(s, [recipTo, recipFrom]);
      const lines: Line[] = [{ accountId: recipTo.accountId, amount: t.valuePaise.toString(), dimensions: tag }, { accountId: recipFrom.accountId, amount: (-t.valuePaise).toString(), dimensions: tag }];
      ledgerCheck(s, adds, date, lines, checks);
      const journalId = stableId("branch-route-journal", t.transferId);
      return { title: `Route ${rs(t.valuePaise)} from ${t.fromBookId} to ${t.toBookId}`, checks, amountPaise: t.valuePaise, data: { transferId: t.transferId },
        summary: `${ctx.book} moves ${rs(t.valuePaise)} from ${from.name}'s Branch account to ${to.name}'s; what ${t.toBookId} has not confirmed stays in transit there.`,
        actions: [...addActions(adds),
          { type: "gl", command: { kind: "PostJournal", journalId, txnDate: date, narration: `Routed: ${t.narration} (${t.fromBookId} to ${t.toBookId})`, lines, autonomy: "human", entry: "manual" } },
          { type: "ext", module: EXT, kind: "routeTransfer", payload: { transferId: t.transferId, amountPaise: t.valuePaise.toString(), journalId } }] };
    },
  };

  // ---------------------------------------------------------------- reads
  const branchTransfers: OpDef<any> = {
    name: "branch_transfers", title: "Transfers between head office and branches", kind: "read", gate: "policy",
    description: "Transfers sent from or to this book: what is still in transit (awaiting this book's confirmation, or the other side's) and what was received.",
    input: z.object({}),
    async plan(ctx) {
      const ts = await svc.transfers(ctx.tenant, ctx.book);
      const awaiting = ts.filter((t) => t.toBookId === ctx.book && t.status === "in_transit");
      return { title: `Branch transfers: ${awaiting.length} awaiting this book's confirmation`, actions: [],
        summary: `${ts.filter((t) => t.status === "in_transit").length} in transit, ${ts.filter((t) => t.status === "received").length} received, ${ts.filter((t) => t.status === "written_off").length} written off`,
        sections: [{ title: "Transfers", kind: "table", columns: ["Transfer", "From", "To", "Kind", "Sent on", "Value", "Received", "Written off", "In transit", "Tax invoice", "Routed by HO", "Status"], money: [5, 6, 7, 8],
          rows: ts.map((t) => [t.transferId, t.fromBookId, t.toBookId, t.kind, t.sentOn, t.valuePaise.toString(), (t.receivedPaise - t.writtenOffPaise).toString(), t.writtenOffPaise.toString(),
            outstanding(t).toString(), t.tax?.invoiceNo ?? "", t.routedPlanId ? "yes" : "", t.status]) }],
        data: { transfers: ts.map((t) => ({ ...t, valuePaise: t.valuePaise.toString(), receivedPaise: t.receivedPaise.toString(), writtenOffPaise: t.writtenOffPaise.toString(), costPaise: t.costPaise?.toString() ?? null,
          loadingPaise: t.loadingPaise.toString(), tax: t.tax ? { ...t.tax, taxablePaise: t.tax.taxablePaise.toString(), igstPaise: t.tax.igstPaise.toString(),
            cgstPaise: t.tax.cgstPaise.toString(), sgstPaise: t.tax.sgstPaise.toString() } : null })) } };
    },
  };

  const branchReconciliation: OpDef<any> = {
    name: "branch_reconciliation", title: "HO and branch reconciliation", kind: "read", gate: "policy",
    description: "For each HO/branch pair this book belongs to: HO's Branch account against the branch's Head Office account, the transfers still in transit that explain the difference, and anything no transfer explains. Nothing is plugged.",
    input: z.object({ asOf: IsoDate.optional() }),
    async plan(ctx, i) {
      const asOf = i.asOf ?? ctx.today;
      const links = (await svc.links(ctx.tenant)).filter((l) => l.hoBookId === ctx.book || l.branchBookId === ctx.book);
      const checks: Check[] = [], sections: Section[] = [], pairs = [], skipped: string[] = [];
      for (const l of links) {
        const other = l.hoBookId === ctx.book ? l.branchBookId : l.hoBookId;
        try { await svc.d.guard.authorize(ctx.tenant, ctx.onBehalfOf ?? ctx.principal, "read", { book: other }); } catch { skipped.push(other); continue; }
        const p = await svc.reconcile(ctx.tenant, l, asOf);
        pairs.push(p);
        const old = p.inTransit.filter((t) => t.ageDays > IN_TRANSIT_ALERT_DAYS);
        const unrouted = (await svc.transfers(ctx.tenant, l.branchBookId)).filter((t) => t.fromBookId !== l.hoBookId && t.toBookId !== l.hoBookId && !t.routedPlanId && t.sentOn <= asOf);
        if (unrouted.length) checks.push({ label: `${l.branchBookId}: transfers with other branches routed by ${l.hoBookId}`, ok: false, blocking: false,
          detail: `${unrouted.map((t) => t.transferId).join(", ")} still to route (branch_route on ${l.hoBookId}); until then they show in transit`, });
        checks.push({ label: `${l.hoBookId} / ${l.branchBookId}: every difference explained by a transfer in transit`, ok: p.unexplained === 0n, blocking: false,
          detail: p.unexplained ? `${rs(p.unexplained)} on the reciprocal accounts is not explained by any transfer` : undefined });
        if (old.length) checks.push({ label: `${l.branchBookId}: nothing in transit longer than ${IN_TRANSIT_ALERT_DAYS} days (POL-505)`, ok: false, blocking: false,
          detail: old.map((t) => `${t.transferId} ${rs(t.inTransitPaise)} for ${t.ageDays} days`).join("; ") });
        sections.push({ title: `${l.hoBookId} / ${l.branchBookId} (${l.name}) at ${asOf}`, kind: "kv", rows: [["HO's Branch account", rs(p.hoBalance)], ["Branch's Head Office account", rs(p.branchBalance)],
          ["Difference", rs(p.hoBalance + p.branchBalance)], ["In transit", rs(p.inTransit.reduce((a, t) => a + t.inTransitPaise, 0n))], ["Unexplained", rs(p.unexplained)]] });
        if (p.inTransit.length) sections.push({ title: "In transit", kind: "table", columns: ["Transfer", "Direction", "Kind", "Sent on", "Sent", "Received", "In transit", "Days"], money: [4, 5, 6],
          rows: p.inTransit.map((t) => [t.transferId, t.direction, t.kind, t.sentOn, t.sentPaise.toString(), t.receivedPaise.toString(), t.inTransitPaise.toString(), t.ageDays]) });
      }
      if (skipped.length) checks.push({ label: "Your book scope covers every linked book", ok: false, blocking: false, detail: `left out: ${skipped.join(", ")}` });
      return { title: `HO and branch reconciliation at ${asOf}`, summary: pairs.length ? `${pairs.length} pair(s); unexplained ${rs(pairs.reduce((a, p) => a + p.unexplained, 0n))}` : "this book is neither a head office nor a branch",
        actions: [], checks, sections, data: { pairs: pairs.map((p) => JSON.parse(JSON.stringify(p, (_k, x) => (typeof x === "bigint" ? x.toString() : x)))) } };
    },
  };

  const branchCombination: OpDef<any> = {
    name: "branch_combination", title: "Combined statements of head office and branches", kind: "read", gate: "policy",
    description: "The legal entity's combined trial balance at a period end (design 6.5 combination): this head-office book plus its branches. The reciprocal Branch and Head Office accounts are replaced by what is in transit; loading on goods still in branch stock (closingStock, at invoice price before tax, per branch) or in transit is reserved, the rest realised. Nothing is posted.",
    input: z.object({ periodEnd: IsoDate.optional(), closingStock: z.array(z.object({ branchBook: z.string().min(1), amount: z.union([z.string(), z.number()]) })).default([]) }),
    async plan(ctx, i) {
      const checks: Check[] = [];
      const links = (await svc.links(ctx.tenant)).filter((l) => l.hoBookId === ctx.book);
      checks.push({ label: "This is a head-office book with branches", ok: links.length > 0, blocking: true });
      if (!links.length) return blocked("Cannot combine", checks);
      const stock = new Map<string, bigint>(i.closingStock.map((c: { branchBook: string; amount: string | number }) => [c.branchBook, parseAmount(String(c.amount))]));
      const periodEnd: string = i.periodEnd ?? ctx.today;
      const c = await svc.combine(ctx.tenant, ctx.onBehalfOf ?? ctx.principal, ctx.book, periodEnd, stock);
      checks.push({ label: "Combined trial balance balances", ok: c.total === 0n, blocking: false, detail: c.total ? rs(c.total) : undefined });
      checks.push({ label: "Every HO/branch difference explained by transfers in transit", ok: !c.problems.some((p) => p.includes("no transfer explains")), blocking: false });
      for (const p of c.problems.filter((p) => !p.includes("no transfer explains"))) checks.push({ label: p, ok: false, blocking: false });
      if (c.outOfScope.length) checks.push({ label: "Your book scope covers every branch", ok: false, blocking: false, detail: `left out: ${c.outOfScope.join(", ")}` });
      const cols = ["Account", "Name", "Nature", ...c.books, "Eliminations", "Combined"];
      return { title: `${ctx.book}: combined statements at ${periodEnd}`, actions: [], checks,
        summary: `${c.books.length} book(s); profit ${rs(c.profit)}; loading realised ${rs(c.realisedLoading)}, unrealised ${rs(c.unrealisedLoading)}`,
        sections: [{ title: "Combined trial balance", kind: "table", columns: cols, money: cols.map((_, k) => k).filter((k) => k >= 3),
          rows: c.rows.map((r) => [r.accountId, r.name, r.nature, ...c.books.map((b) => (r.byBook[b] ?? 0n).toString()), r.elimination.toString(), r.combined.toString()]) }],
        data: JSON.parse(JSON.stringify(c, (_k, x) => (typeof x === "bigint" ? x.toString() : x))) };
    },
  };

  return [branchLink, branchGstin, branchTransfer, branchReceive, branchWriteoff, branchRoute, branchTransfers, branchReconciliation, branchCombination];
}
