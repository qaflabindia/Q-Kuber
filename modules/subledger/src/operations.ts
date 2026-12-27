/**
 * Payables and receivables operations (FIN-AP-04, AP-06, FIN-REV-04..06), registered with the ops service by the cell,
 * so each is planned, stored, approved and committed like every other operation, under the same guard.
 *
 *   open_items            read: payables or receivables at a date (ageing by due date, disputes, holds, duplicates)
 *   payment_proposal      write: pick payable items to pay from a bank account (MSME first, then by due date), within
 *                         the cash free after earlier approved batches. Committing approves the batch (a maker-checker
 *                         pair always) and reserves each item's amount, so a second proposal cannot pay it again; the
 *                         batch records each beneficiary's hash, so a bank-detail change voids it
 *   release_payments      write: the bank accepted a submitted batch (FIN-AP-05): Dr payments in transit, Cr the bank,
 *                         with the bank reference; the bills stay open (acceptance is not settlement)
 *   settle_payments       write: statement lines cleared that entry in full; each bill is settled bill-wise, once
 *   reject_payments       write: the bank refused a submitted or accepted batch; the acceptance is reversed, the amounts freed
 *   record_payment_return write: a settled item came back (a statement line): the bill is reinstated, the line linked
 *   allocate_receipt      write: a customer receipt against named invoices; a short payment clears an invoice only
 *                         with a supported difference (bank charges, TDS, discount, exchange) and evidence; what is not
 *                         allocated is kept as unapplied cash for investigation (or on account, if asked)
 *   apply_unapplied       write: apply held unapplied cash to named invoices
 *   write_off_receivable  write: write off or waive what is left of an invoice (maker-checker; against the allowance
 *                         first when one is held); the invoice and its trail stay
 *   record_recovery       write: cash later received on a written-off invoice, to bad debts recovered (the write-off
 *                         stays in the books)
 *   provide_ecl           write, period operation: the allowance for credit losses at a date: a provision matrix by
 *                         ageing bucket under Ind AS 109 / IFRS 9 (simplified approach) or US GAAP ASC 326 (CECL);
 *                         specific provisions only under AS (ICAI) and FRS 102 (incurred loss). Posts the change only
 */
import { z } from "zod";
import { IsoDate, Id, parseAmount, stableId, type Account, type Line } from "@kuber/contracts";
import { BILL_DIM, DUE_DIM, validateJournal, type BookState } from "@kuber/gl";
import { OpsError, balancesFromState, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef, type Section } from "@kuber/ops";
import { APPLY_DIM, BUCKETS, addDays, isSideAccount, type Bucket, type OpenItem } from "./openitems.ts";
import { SubledgerError, UNPOSTED, beneficiaryHash, reservations, taxOf, type SubledgerService } from "./service.ts";

export const SUBLEDGER_EXT = "subledger";
/** Dimension on a recovery or write-off line naming the invoice (item) it concerns (FIN-REV-06). */
export const WRITEOFF_DIM = "writeoff";
/** Dimension on a reinstated supplier liability naming the bill whose payment the bank returned (FIN-AP-05). */
export const REINSTATES_DIM = "reinstates";

const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });
/** Accounts the subledger operations add the first time a plan needs them. */
export const SUBLEDGER_ACCOUNTS: Record<string, Account> = {
  BANKCHG: acct("BANKCHG", "Bank charges", "expense", "PL.other_expenses"),
  DISCALLOW: acct("DISCALLOW", "Discounts and waivers allowed", "expense", "PL.other_expenses"),
  TDSREC: acct("TDSREC", "TDS receivable", "asset", "BS.statutory_receivables", { isControl: true }),
  FXREAL: acct("FXREAL", "Exchange differences (realised)", "income", "PL.other_income"),
  BADDEBT: acct("BADDEBT", "Bad debts written off", "expense", "PL.other_expenses"),
  BDRECOV: acct("BDRECOV", "Bad debts recovered", "income", "PL.other_income"),
  ECLPROV: acct("ECLPROV", "Allowance for credit losses on trade receivables", "asset", "BS.trade_receivables", { isContra: true }),
  ECLEXP: acct("ECLEXP", "Impairment loss on trade receivables", "expense", "PL.other_expenses"),
  /**
   * FIN-AP-05: payments the bank accepted that its statement does not show yet. Presented with cash, since the money has not
   * left until the statement shows it (the bills stay open until then); it is nil once every payment has settled or been
   * rejected.
   */
  PAYTRANSIT: acct("PAYTRANSIT", "Payments in transit (accepted by the bank, not yet settled)", "asset", "BS.cash"),
};
const DIFF_ACCOUNT = { bank_charges: "BANKCHG", tds: "TDSREC", discount: "DISCALLOW", exchange: "FXREAL" } as const;

const rs = (v: bigint | string) => { const p = BigInt(v), n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p; }
  catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});
const AccountId = z.string().min(1).transform((s) => s.trim().toUpperCase());
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[], voucherType: string): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines, autonomy: "human", entry: "manual" } });

/** Add-account actions and a state with them, so the ledger rules are checked before the accounts exist. */
function withAccounts(s: BookState, ids: string[]): { state: BookState; actions: Action[] } {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && SUBLEDGER_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, SUBLEDGER_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: SUBLEDGER_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); return true; }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); return false; }
}
function bankCheck(s: BookState, id: string, checks: Check[]) {
  const a = s.accounts.get(id);
  checks.push({ label: `${id} is a bank or cash account of this book`, ok: !!a?.isCashLike && a.nature === "asset", blocking: true, detail: a ? a.name : `no account ${id}` });
}
const blocked = (checks: Check[]) => checks.some((c) => c.blocking && !c.ok);

// ---------------------------------------------------------------- reads
const ItemsInput = z.object({
  side: z.enum(["payable", "receivable"]),
  asOf: IsoDate.optional().describe("default today: the ageing as it stood on this date (later settlements excluded)"),
  partyId: Id.optional(),
});

function ageingSection(v: Awaited<ReturnType<SubledgerService["report"]>>): Section {
  return { title: "Ageing by due date", kind: "table", columns: ["Party", ...BUCKETS, "Total", "Disputed", "Held", "Unapplied"], money: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    rows: [...v.ageing.rows.map((r) => [v.parties[r.partyId] ?? r.partyId, ...BUCKETS.map((b) => r.buckets[b]), r.total, r.disputed, r.held, r.unapplied]),
      ["Total", ...BUCKETS.map((b) => v.ageing.totals.buckets[b]), v.ageing.totals.total, v.ageing.totals.disputed, v.ageing.totals.held, v.ageing.totals.unapplied]] };
}

// ---------------------------------------------------------------- payments
const ProposalInput = z.object({
  bankAccount: AccountId.default("BANK").describe("the bank ledger account the batch is paid from"),
  payOn: IsoDate.optional().describe("value date of the payments (default today)"),
  dueBy: IsoDate.optional().describe("include items due on or before this date (default: the value date)"),
  partyIds: z.array(Id).optional().describe("only these suppliers"),
  itemIds: z.array(Id).optional().describe("only these items (ignores dueBy)"),
  amounts: z.array(z.object({ itemId: Id, amount: Rupees })).optional().describe("pay part of an item"),
  limit: Rupees.optional().describe("pay at most this much in total (default: the bank balance free of earlier batches)"),
});
type ProposalIn = z.infer<typeof ProposalInput>;

/** MSMED Act 2006 s.15: a micro or small enterprise is paid within the agreed days, never later than 45 days. */
export const MSME_MAX_DAYS = 45;
/** CGST Act s.16(2) second proviso, CGST Rules r.37 (POL-109): input credit is reversed if the supplier is unpaid 180 days after the invoice; at risk from day 150. */
export const ITC_DAYS = 180, ITC_ALERT_DAYS = 150;
const effectiveDue = (it: OpenItem, msme: boolean) => {
  const cap = addDays(it.date, MSME_MAX_DAYS);
  return msme && it.dueDate > cap ? cap : it.dueDate;
};

/** What the usual rule may pay, in its order, and the cash it may pay from. Shared with the Quantum payment run. */
export interface PayableCandidate { it: OpenItem; free: bigint; due: string; msme: boolean; itc: boolean; ben: Awaited<ReturnType<SubledgerService["beneficiary"]>> }
export async function gatherPayables(svc: SubledgerService, tenant: string, book: string, s: BookState,
  i: { bankAccount: string; payOn: string; dueBy: string; partyIds?: string[]; itemIds?: string[] }, checks: Check[]) {
  const { payOn, dueBy } = i;
      const { items, terms } = await svc.compute(tenant, book, "payable", payOn, { gl: s });
      const { state: sub, disputed } = await svc.annotations(tenant, book);
      const reserved = reservations(sub);
      const held = await svc.heldParties(tenant, items.map((x) => x.partyId));
      const excluded: (string | number)[][] = [];
      const candidates: PayableCandidate[] = [];
      // A bill carrying GST input credit (a debit on a statutory receivable in its own journal) reaching day 150 unpaid.
      const itcAtRisk = (it: OpenItem) => addDays(it.date, ITC_ALERT_DAYS) <= payOn && taxOf(s, it.journalId).some((t) => BigInt(t.amount) > 0n && s.accounts.get(t.accountId)?.taxonomyTag === "BS.statutory_receivables");
      for (const it of items) {
        if (it.status === "settled") continue;
        if (i.partyIds && !i.partyIds.includes(it.partyId)) continue;
        if (i.itemIds ? !i.itemIds.includes(it.itemId) : false) continue;
        const msme = terms.msme(it.partyId), due = effectiveDue(it, msme), itc = itcAtRisk(it);
        if (!i.itemIds && due > dueBy && !itc) continue;
        const why = (r: string) => excluded.push([it.itemId, terms.name(it.partyId) ?? it.partyId, it.docNo ?? "", it.inrOpen, r]);
        if (it.currency !== "INR") { why(`a ${it.currency} item: pay it with a journal at the bank's rate`); continue; }
        if (held.has(it.partyId)) { why("payment hold: bank details changed and are not yet verified and released (POL-501)"); continue; }
        const free = BigInt(it.inrOpen) - (reserved.get(it.itemId) ?? 0n) - (disputed.get(it.itemId) ?? 0n);
        if (free <= 0n) { why((reserved.get(it.itemId) ?? 0n) > 0n ? "already reserved by an approved batch" : "disputed in full"); continue; }
        candidates.push({ it, free, due, msme, itc, ben: await svc.beneficiary(tenant, it.partyId) });
      }
      for (const id of i.itemIds ?? []) if (!items.some((x) => x.itemId === id)) checks.push({ label: `Item ${id} is an open payable of this book`, ok: false, blocking: true });
      // MSME suppliers first (statutory 45-day limit, interest under s.16), then bills whose input credit is at risk
      // (POL-109), then the earliest due, then the oldest.
      candidates.sort((a, b) => Number(b.msme) - Number(a.msme) || Number(b.itc) - Number(a.itc) || a.due.localeCompare(b.due) || a.it.date.localeCompare(b.it.date) || a.it.itemId.localeCompare(b.it.itemId));
      const bankBal = balancesFromState(s, { to: payOn }).get(i.bankAccount) ?? 0n;
      let earlier = 0n;
      for (const b of sub.batches.values()) if (UNPOSTED.has(b.status) && b.bankGlAccountId === i.bankAccount) earlier += BigInt(b.total);
      let cash = bankBal - earlier;
      // FIN-CASH-04: with a registered bank account, the batch is also limited by the bank's own balance (less uncleared
      // payments and restricted cash); a stale or missing statement limits it visibly instead of being ignored.
      const lim = svc.cashLimit ? await svc.cashLimit(tenant, book, i.bankAccount, payOn) : null;
      if (lim) {
        const byBank = lim.usable === null ? 0n : lim.usable - earlier;
        if (byBank < cash) cash = byBank;
        checks.push({ label: "The bank balance is current", ok: !lim.stale, blocking: false,
          detail: lim.usable === null ? "no verified bank statement covers the date: nothing can be paid until one is imported"
            : lim.stale ? `the latest statement is of ${lim.bankAsOf} (${lim.ageDays} days old, limit ${lim.staleDays}): payments are limited to it` : undefined });
        if (lim.restricted > 0n) checks.push({ label: "Restricted cash is left untouched", ok: true, blocking: false, detail: `${rs(lim.restricted)} restricted in ${i.bankAccount}` });
      }
  return { candidates, excluded, cash, bankBal, earlier, terms, sub, items };
}

export function subledgerOperations(svc: SubledgerService): OpDef<any>[] {
  const openItemsOp: OpDef<z.infer<typeof ItemsInput>> = {
    name: "open_items", title: "Payables or receivables and their ageing", kind: "read", gate: "policy",
    description: "Open payables or receivables at a date, from the ledger itself: each item with its document number, due date, what is open after part-payments, tax lines of its invoice, disputes, payment holds and reservations; ageing by due date with disputed, held and unapplied amounts shown separately; possible duplicates. Reads only.",
    input: ItemsInput,
    async plan(ctx, i): Promise<Draft> {
      const v = await svc.report(ctx.tenant, ctx.book, i.side, i.asOf, i.partyId);
      return { title: `${i.side === "payable" ? "Payables" : "Receivables"} at ${v.asOf}: ${rs(v.ageing.totals.total)} open, ${rs(v.ageing.totals.overdue)} overdue`,
        summary: `${v.items.length} open item(s); disputed ${rs(v.ageing.totals.disputed)}, held ${rs(v.ageing.totals.held)}, unapplied ${rs(v.ageing.totals.unapplied)}; ${v.possibleDuplicates.length} possible duplicate(s) to review.`,
        actions: [], sections: [ageingSection(v), { title: "Open items", kind: "table", columns: ["Item", "Party", "Document", "Date", "Due", "Open", "Bucket", "Disputed", "Held"], money: [5, 7],
          rows: v.items.map((x) => [x.itemId, x.partyName ?? x.partyId, x.docNo ?? "", x.date, x.dueDate, x.inrOpen, x.bucket, x.disputed, x.held ? "yes" : ""]) }],
        data: v, links: [[i.side === "payable" ? "Payables" : "Receivables", i.side === "payable" ? "/payables" : "/receivables"]] };
    },
  };

  const proposal: OpDef<ProposalIn> = {
    name: "payment_proposal", title: "Propose a supplier payment batch", kind: "write", gate: "policy",
    personChecker: "a payment batch is always approved by a person other than its preparer",
    description: "Prepare a batch of supplier payments from a bank account: open payable items due by a date (MSME suppliers first, held to 45 days; then the earliest due), excluding disputed amounts, suppliers whose bank details changed and are not yet released, suppliers with no released bank details, and amounts already reserved by an approved batch. Capped by the bank balance free of earlier batches. Committing approves the batch (a person other than the preparer, always) and reserves each amount; it posts nothing. Export the bank file, then release_payments posts the payment.",
    input: ProposalInput,
    async plan(ctx, i): Promise<Draft> {
      const s = ctx.state, payOn = i.payOn ?? ctx.today, dueBy = i.dueBy ?? payOn, preparedBy = ctx.onBehalfOf ?? ctx.principal;
      const checks: Check[] = [];
      bankCheck(s, i.bankAccount, checks);
      const { candidates, excluded, cash, bankBal, earlier, terms, sub } = await gatherPayables(svc, ctx.tenant, ctx.book, s, { ...i, payOn, dueBy }, checks);
      const want = new Map((i.amounts ?? []).map((a) => [a.itemId, a.amount]));
      let budget = i.limit !== undefined && i.limit < cash ? i.limit : cash;
      const chosen: { it: OpenItem; amount: bigint; msme: boolean; itc: boolean; due: string; beneficiary: string; name: string }[] = [];
      for (const c of candidates) {
        let amount = want.get(c.it.itemId) ?? c.free;
        if (amount > c.free) { checks.push({ label: `${c.it.itemId}: at most what is free to pay`, ok: false, blocking: true, detail: `${rs(amount)} asked, ${rs(c.free)} free` }); amount = c.free; }
        const ben = c.ben;
        if (!ben.ok) { excluded.push([c.it.itemId, terms.name(c.it.partyId) ?? c.it.partyId, c.it.docNo ?? "", c.it.inrOpen, ben.reason]); continue; }
        if (amount > budget) { excluded.push([c.it.itemId, ben.name ?? c.it.partyId, c.it.docNo ?? "", c.it.inrOpen, `deferred: ${rs(budget)} of cash left in this batch`]); continue; }
        budget -= amount;
        chosen.push({ it: c.it, amount, msme: c.msme, itc: c.itc, due: c.due, beneficiary: beneficiaryHash(ben.bank), name: ben.name ?? c.it.partyId });
      }
      const total = chosen.reduce((a, c) => a + c.amount, 0n);
      checks.push({ label: "At least one item to pay", ok: chosen.length > 0, blocking: true });
      checks.push({ label: "Within the bank balance free of earlier approved batches", ok: total <= cash, blocking: true,
        detail: `${rs(bankBal)} in ${i.bankAccount} on ${payOn}, ${rs(earlier)} reserved by earlier batches, this batch ${rs(total)}` });
      const late = chosen.filter((c) => c.msme && c.due < payOn);
      checks.push({ label: "No MSME supplier paid after its 45-day limit", ok: late.length === 0, blocking: false,
        detail: late.length ? `${late.map((c) => c.it.itemId).join(", ")}: interest at three times the bank rate is payable and disallowed for tax (MSMED Act s.16, Income-tax Act s.43B(h))` : undefined });
      const lost = candidates.filter((c) => c.itc && addDays(c.it.date, ITC_DAYS) <= payOn);
      const unpaidRisk = candidates.filter((c) => c.itc && !chosen.some((x) => x.it.itemId === c.it.itemId));
      checks.push({ label: "No bill with input credit at risk is left unpaid (POL-109)", ok: unpaidRisk.length === 0, blocking: false,
        detail: unpaidRisk.length ? `${unpaidRisk.map((c) => c.it.docNo ?? c.it.itemId).join(", ")}: unpaid at day ${ITC_ALERT_DAYS}+; credit is reversed with interest if unpaid at day ${ITC_DAYS}` : undefined });
      if (lost.length) checks.push({ label: `Input credit past day ${ITC_DAYS} is reversed`, ok: false, blocking: false,
        detail: `${lost.map((c) => c.it.docNo ?? c.it.itemId).join(", ")}: reverse the credit in the return; it is re-availed when paid (CGST Rules r.37)` });
      checks.push({ label: "Approved by someone other than the preparer", ok: true, blocking: false, detail: `${preparedBy} prepared it` });
      const batchItems = chosen.map((c) => ({ itemId: c.it.itemId, journalId: c.it.journalId, accountId: c.it.accountId, partyId: c.it.partyId, amount: c.amount.toString(),
        docNo: c.it.docNo, beneficiary: c.beneficiary }));
      const batchId = stableId("payment-batch", `${ctx.tenant}/${ctx.book}/${s.seq}/${sub.version}/${i.bankAccount}/${payOn}/${batchItems.map((x) => `${x.itemId}=${x.amount}`).join(",")}`);
      // The payment this batch becomes, for the payment controls at commit (holds, the bank-verifier conflict, amount bands).
      const lines: Line[] = [...chosen.map((c) => ({ accountId: c.it.accountId, amount: c.amount.toString(), partyId: c.it.partyId, dimensions: { [BILL_DIM]: c.it.journalId } })),
        { accountId: i.bankAccount, amount: (-total).toString(), dimensions: {} }];
      return { title: `Payment batch from ${i.bankAccount} on ${payOn}: ${chosen.length} payment(s), ${rs(total)}`,
        summary: `Approving reserves these amounts for this batch; nothing is posted until release_payments. ${excluded.length} item(s) not included (see why).`,
        actions: chosen.length ? [{ type: "ext", module: SUBLEDGER_EXT, kind: "approve_batch", payload: { batchId, bankGlAccountId: i.bankAccount, payOn, items: batchItems, preparedBy } }] : [],
        checks, amountPaise: total,
        sections: [{ title: "Payments", kind: "table", columns: ["Item", "Supplier", "Document", "Due", "Why now", "Open", "Pay"], money: [5, 6],
          rows: chosen.map((c) => [c.it.itemId, c.name, c.it.docNo ?? "", c.due, [c.msme ? "MSME" : "", c.itc ? "input credit at risk" : ""].filter(Boolean).join(", "), c.it.inrOpen, c.amount.toString()]) },
          { title: "Not included", kind: "table", columns: ["Item", "Supplier", "Document", "Open", "Why"], money: [3], rows: excluded }],
        data: { batchId, payOn, bankAccount: i.bankAccount, total: total.toString(), approvedAmount: total.toString(), items: batchItems, preparedBy, journalsFromDrafts: chosen.length ? [{ lines }] : [] },
        links: [["Payables", "/payables"]] };
    },
  };

  /**
   * FIN-AP-05. release_payments records the bank's acceptance of a submitted batch: Dr payments in transit, Cr the bank
   * account, with the bank reference in the narration so the statement line that later shows the payment clears this entry
   * (the bank module's settlement matching). The bills stay open: acceptance is not settlement.
   */
  const ReleaseInput = z.object({
    batchId: Id, bankReference: z.string().trim().min(3).max(100).describe("the bank's batch or UTR reference acknowledging the payments"),
    valueDate: IsoDate.optional().describe("default: the batch's value date"),
  });
  const release: OpDef<z.infer<typeof ReleaseInput>> = {
    name: "release_payments", title: "Record the bank's acceptance of a payment batch", kind: "write", gate: "policy",
    description: "Record that the bank accepted a submitted payment batch (its reference). Posts Dr payments in transit, Cr the bank account; the supplier bills stay open until the bank statement shows the payment (settle_payments). Refused unless the batch's exported file was submitted, while its outcome is unknown, when a beneficiary's bank details changed since approval, a payment hold applies, or an item no longer has the approved amount open.",
    input: ReleaseInput,
    async plan(ctx, i): Promise<Draft> {
      const checks: Check[] = [];
      const { state: sub } = await svc.annotations(ctx.tenant, ctx.book);
      const b = sub.batches.get(i.batchId);
      if (!b) throw new OpsError("no_batch", `no payment batch ${i.batchId}`, 404);
      checks.push({ label: "The bank file was exported", ok: b.exports.length > 0, blocking: true, detail: b.exports.length ? `${b.exports.length} export(s), last ${b.exports.at(-1)!.fileHash.slice(0, 16)}` : "export it first" });
      checks.push({ label: "The exported file was submitted to the bank", ok: b.status === "submitted", blocking: true,
        detail: b.status === "unknown" ? `outcome unknown since submission ${b.submissions.at(-1)?.submissionRef}: inquire with the bank by that reference first` : b.status === "submitted" ? `submission ${b.submissions.at(-1)!.submissionRef}` : b.status });
      const date = i.valueDate ?? b.payOn;
      const { items } = await svc.compute(ctx.tenant, ctx.book, "payable", "9999-12-31", { gl: ctx.state });
      const others = reservations(sub, b.batchId);
      const held = await svc.heldParties(ctx.tenant, b.items.map((x) => x.partyId));
      for (const it of b.items) {
        const cur = items.find((x) => x.itemId === it.itemId);
        const free = cur ? BigInt(cur.inrOpen) - (others.get(it.itemId) ?? 0n) : 0n;
        if (BigInt(it.amount) > free) checks.push({ label: `${it.itemId} still has ${rs(it.amount)} open`, ok: false, blocking: true, detail: `${rs(free > 0n ? free : 0n)} open: it was paid or reversed since approval` });
        const ben = await svc.beneficiary(ctx.tenant, it.partyId);
        if (!ben.ok || ben.hash !== it.beneficiary) checks.push({ label: `${it.partyId}'s bank details are those approved`, ok: false, blocking: true, detail: ben.ok ? "changed since approval" : ben.reason });
        if (held.has(it.partyId)) checks.push({ label: `${it.partyId} has no payment hold`, ok: false, blocking: true });
      }
      const registered = svc.evidence ? await svc.evidence.registered(ctx.tenant, ctx.book, b.bankGlAccountId) : false;
      checks.push({ label: `${b.bankGlAccountId} is a registered bank account with statements`, ok: registered, blocking: true,
        detail: registered ? "the payment settles when its statement shows it" : "register the account and import its statements: a payment settles only from the bank statement" });
      const { state, actions } = withAccounts(ctx.state, ["PAYTRANSIT"]);
      const journalId = jid(ctx, `acknowledge/${b.batchId}`);
      const lines: Line[] = [{ accountId: "PAYTRANSIT", amount: b.total, dimensions: {} }, { accountId: b.bankGlAccountId, amount: (-BigInt(b.total)).toString(), dimensions: {} }];
      validates(state, date, lines, checks);
      return { title: `Bank accepted payment batch ${b.batchId}: ${b.items.length} payment(s), ${rs(b.total)} (${i.bankReference})`,
        summary: `Moves ${rs(b.total)} from ${b.bankGlAccountId} to payments in transit on ${date}. The bills stay open until the bank statement shows the payment.`,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Supplier payments accepted by the bank, batch ${b.batchId}, bank reference ${i.bankReference}`, lines, "payment"),
          { type: "ext", module: SUBLEDGER_EXT, kind: "acknowledge", payload: { batchId: b.batchId, bankReference: i.bankReference, journalId } }],
        checks, amountPaise: BigInt(b.total), data: { batchId: b.batchId, journalId }, links: [["Payables", "/payables"]] };
    },
  };

  /** FIN-AP-05: statement lines cleared the acceptance in full; settle each bill for exactly its approved amount, once. */
  const SettleInput = z.object({ batchId: Id, date: IsoDate.optional().describe("default: the date of the last statement line that cleared the payment") });
  const settleOp: OpDef<z.infer<typeof SettleInput>> = {
    name: "settle_payments", title: "Settle a payment batch from the bank statement", kind: "write", gate: "policy",
    description: "Once statement lines of the bank account clear an acknowledged payment batch in full, settle each supplier bill for exactly its approved amount (Dr the bills, Cr payments in transit). Refused until the statement shows the whole payment; a batch settles once.",
    input: SettleInput,
    async plan(ctx, i): Promise<Draft> {
      const checks: Check[] = [];
      const { state: sub } = await svc.annotations(ctx.tenant, ctx.book);
      const b = sub.batches.get(i.batchId);
      if (!b) throw new OpsError("no_batch", `no payment batch ${i.batchId}`, 404);
      checks.push({ label: "The bank accepted the batch and it is not yet settled", ok: b.status === "acknowledged", blocking: true, detail: b.status });
      const c = b.ackJournalId && svc.evidence ? await svc.evidence.cleared(ctx.tenant, ctx.book, b.bankGlAccountId, b.ackJournalId) : { amount: 0n, txnIds: [] };
      checks.push({ label: "The bank statement shows the whole payment", ok: c.amount === -BigInt(b.total), blocking: true,
        detail: `${rs(-c.amount)} of ${rs(b.total)} cleared${c.txnIds.length ? ` by ${c.txnIds.join(", ")}` : ": import the statement that shows it"}` });
      let date = i.date ?? b.payOn;
      if (!i.date && svc.evidence) for (const t of c.txnIds) { const l = await svc.evidence.line(ctx.tenant, ctx.book, t); if (l && l.txnDate > date) date = l.txnDate; }
      const { items } = await svc.compute(ctx.tenant, ctx.book, "payable", "9999-12-31", { gl: ctx.state });
      for (const it of b.items) {
        const cur = items.find((x) => x.itemId === it.itemId);
        if (!cur || BigInt(cur.inrOpen) < BigInt(it.amount)) checks.push({ label: `${it.itemId} still has ${rs(it.amount)} open`, ok: false, blocking: true,
          detail: `${rs(cur?.inrOpen ?? "0")} open: settled or reversed some other way since approval; investigate before settling twice` });
      }
      const journalId = jid(ctx, `settle/${b.batchId}`);
      const lines: Line[] = [...b.items.map((it) => ({ accountId: it.accountId, amount: it.amount, partyId: it.partyId, dimensions: { [BILL_DIM]: it.journalId } })),
        { accountId: "PAYTRANSIT", amount: (-BigInt(b.total)).toString(), dimensions: {} }];
      validates(ctx.state, date, lines, checks);
      return { title: `Settle payment batch ${b.batchId}: ${b.items.length} payment(s), ${rs(b.total)}`,
        summary: `The statement shows the payment (${c.txnIds.join(", ") || "not yet"}). Settles each bill on ${date} for its approved amount, from payments in transit.`,
        actions: blocked(checks) ? [] : [postJ(journalId, date, `Supplier payments settled, batch ${b.batchId}, bank reference ${b.bankReference ?? ""}`.trim(), lines, "payment"),
          { type: "ext", module: SUBLEDGER_EXT, kind: "settle", payload: { batchId: b.batchId, journalId } }],
        checks, amountPaise: BigInt(b.total), data: { batchId: b.batchId, journalId, statementTxnIds: c.txnIds }, links: [["Payables", "/payables"]] };
    },
  };

  /** FIN-AP-05: the bank refused a submitted or accepted batch; release the reservation (reversing the acceptance, if any). */
  const RejectInput = z.object({ batchId: Id, reason: z.string().trim().min(3).max(1000).describe("what the bank said"),
    bankReference: z.string().trim().max(100).optional(), date: IsoDate.optional() });
  const rejectOp: OpDef<z.infer<typeof RejectInput>> = {
    name: "reject_payments", title: "Record the bank's rejection of a payment batch", kind: "write", gate: "policy",
    description: "Record that the bank rejected a submitted or accepted payment batch before any of it left the account. An accepted batch's entry is reversed (Dr the bank, Cr payments in transit); the amounts are free to pay again. Refused once the statement shows the payment: record returns item by item instead.",
    input: RejectInput,
    async plan(ctx, i): Promise<Draft> {
      const checks: Check[] = [];
      const { state: sub } = await svc.annotations(ctx.tenant, ctx.book);
      const b = sub.batches.get(i.batchId);
      if (!b) throw new OpsError("no_batch", `no payment batch ${i.batchId}`, 404);
      checks.push({ label: "The batch is with the bank and not settled", ok: b.status === "submitted" || b.status === "acknowledged", blocking: true,
        detail: b.status === "unknown" ? "outcome unknown: inquire with the bank by the submission reference (an inquiry can record the rejection)" : b.status });
      let reversal: string | null = null;
      const actions: Action[] = [];
      if (b.status === "acknowledged" && b.ackJournalId) {
        const c = svc.evidence ? await svc.evidence.cleared(ctx.tenant, ctx.book, b.bankGlAccountId, b.ackJournalId) : { amount: 0n, txnIds: [] };
        checks.push({ label: "The statement does not show the payment leaving", ok: c.amount === 0n, blocking: true, detail: c.amount === 0n ? "nothing cleared" : `cleared by ${c.txnIds.join(", ")}: record returns instead` });
        reversal = jid(ctx, `reject/${b.batchId}`);
        const lines: Line[] = [{ accountId: b.bankGlAccountId, amount: b.total, dimensions: {} }, { accountId: "PAYTRANSIT", amount: (-BigInt(b.total)).toString(), dimensions: {} }];
        const date = i.date ?? ctx.today;
        validates(ctx.state, date, lines, checks);
        actions.push(postJ(reversal, date, `Payment batch ${b.batchId} rejected by the bank${i.bankReference ? ` (${i.bankReference})` : ""}: ${i.reason}`, lines, "payment"));
      }
      actions.push({ type: "ext", module: SUBLEDGER_EXT, kind: "reject", payload: { batchId: b.batchId, reason: i.reason, bankReference: i.bankReference || null, reversalJournalId: reversal } });
      return { title: `Bank rejected payment batch ${b.batchId}: ${rs(b.total)}`,
        summary: reversal ? `Reverses the acceptance entry and frees the amounts to pay again.` : `Nothing was posted for this batch; the amounts are free to pay again.`,
        actions: blocked(checks) ? [] : actions, checks, amountPaise: BigInt(b.total), data: { batchId: b.batchId, reversalJournalId: reversal }, links: [["Payables", "/payables"]] };
    },
  };

  /** FIN-AP-05: a settled payment came back (a statement line, money in): reinstate that bill, linking the line. */
  const ReturnInput = z.object({ batchId: Id, itemId: Id, statementTxnId: z.string().trim().min(1).max(200).describe("the statement line that shows the money coming back"),
    reason: z.string().trim().min(3).max(1000).describe("the bank's return reason, for example: account closed") });
  const returnOp: OpDef<z.infer<typeof ReturnInput>> = {
    name: "record_payment_return", title: "Record a returned supplier payment", kind: "write", gate: "policy",
    description: "A settled supplier payment came back: the statement line (money in, exactly the item's amount, not yet in the books) is the evidence. Posts Dr the bank, Cr the supplier: the obligation is open again as its own item, linked to the original bill and keeping its due date, and the statement line is linked to that entry.",
    input: ReturnInput,
    async plan(ctx, i): Promise<Draft> {
      const checks: Check[] = [];
      const { state: sub } = await svc.annotations(ctx.tenant, ctx.book);
      const b = sub.batches.get(i.batchId);
      if (!b) throw new OpsError("no_batch", `no payment batch ${i.batchId}`, 404);
      const it = b.items.find((x) => x.itemId === i.itemId);
      if (!it) throw new OpsError("no_item", `batch ${i.batchId} has no item ${i.itemId}`, 404);
      checks.push({ label: "The batch settled", ok: b.status === "settled" && !b.legacy, blocking: true, detail: b.legacy ? "released before payment tracking: reverse it with a journal" : b.status });
      checks.push({ label: "This item has not been returned already", ok: !b.returns.some((x) => x.itemId === i.itemId), blocking: true });
      const line = svc.evidence ? await svc.evidence.line(ctx.tenant, ctx.book, i.statementTxnId) : null;
      checks.push({ label: `Statement line ${i.statementTxnId} is money in to ${b.bankGlAccountId} of ${rs(it.amount)}`, ok: !!line && line.glAccountId === b.bankGlAccountId && line.amount === BigInt(it.amount), blocking: true,
        detail: line ? `${line.glAccountId}, ${line.txnDate}, ${rs(line.amount)}` : "no such statement line in this book" });
      checks.push({ label: "The line is not already in the books", ok: !!line && !line.clearedTo.length && !line.posted, blocking: true,
        detail: line?.clearedTo.length ? `already clears ${line.clearedTo.join(", ")}` : line?.posted ? "it was posted as a new receipt: reverse that entry first" : "" });
      const date = line?.txnDate ?? ctx.today;
      const journalId = jid(ctx, `return/${b.batchId}/${it.itemId}`);
      // The settled bill cannot be re-opened by a line from the "wrong" side (the ledger's bill-wise rule), so the obligation
      // is raised again as its own item: same supplier and control account, the bill's original due date, and a link to it.
      const bill = ctx.state.journals.get(it.journalId);
      const orig = bill ? (await svc.compute(ctx.tenant, ctx.book, "payable", bill.txnDate, { gl: ctx.state })).items.find((x) => x.itemId === it.itemId) : undefined;
      const lines: Line[] = [{ accountId: b.bankGlAccountId, amount: it.amount, dimensions: {} },
        { accountId: it.accountId, amount: (-BigInt(it.amount)).toString(), partyId: it.partyId, dimensions: { [REINSTATES_DIM]: it.journalId, ...(orig?.dueDate ? { [DUE_DIM]: orig.dueDate } : {}) } }];
      validates(ctx.state, date, lines, checks);
      return { title: `Returned payment: ${it.partyId}, ${rs(it.amount)} (batch ${b.batchId})`,
        summary: `Reinstates ${it.docNo ?? it.itemId} for ${rs(it.amount)}: the bank returned it (${i.reason}). Evidence: statement line ${i.statementTxnId}.`,
        actions: blocked(checks) ? [] : [postJ(journalId, date, `Payment of ${it.docNo ?? it.itemId} returned by the bank (batch ${b.batchId}, statement line ${i.statementTxnId}): ${i.reason}`, lines, "receipt"),
          { type: "ext", module: SUBLEDGER_EXT, kind: "return", payload: { batchId: b.batchId, itemId: it.itemId, statementTxnId: i.statementTxnId, journalId, reason: i.reason, txnDate: date } }],
        checks, amountPaise: BigInt(it.amount), data: { batchId: b.batchId, journalId }, links: [["Payables", "/payables"]] };
    },
  };

  // ---------------------------------------------------------------- receivables
  const Difference = z.object({
    itemId: Id, kind: z.enum(["bank_charges", "tds", "discount", "exchange"]), amount: Rupees,
    evidence: z.string().trim().min(3).max(300).describe("what supports the difference: the TDS certificate, the bank advice, the agreed discount"),
  });
  const ReceiptInput = z.object({
    partyId: Id, amount: Rupees.describe("the amount received in the bank"), date: IsoDate.optional(), bankAccount: AccountId.default("BANK"),
    reference: z.string().trim().min(1).max(100).describe("the bank reference or the customer's remittance advice"),
    allocations: z.array(z.object({ itemId: Id, amount: Rupees })).default([]),
    differences: z.array(Difference).default([]),
    remainder: z.enum(["hold", "on_account"]).default("hold").describe("what is not allocated: kept as unapplied cash for investigation (default), or on account (settles the oldest invoices)"),
  });
  const receipt: OpDef<z.infer<typeof ReceiptInput>> = {
    name: "allocate_receipt", title: "Record and allocate a customer receipt", kind: "write", gate: "policy",
    description: "A customer's receipt into a bank account, allocated to named invoices with exact residuals. A short payment clears an invoice only with a supported difference (bank charges, TDS deducted, an agreed discount, an exchange difference) and its evidence; otherwise the invoice keeps its residual. What is not allocated is unapplied cash held for investigation (or on account if asked), never silently applied.",
    input: ReceiptInput,
    async plan(ctx, i): Promise<Draft> {
      const date = i.date ?? ctx.today, checks: Check[] = [];
      bankCheck(ctx.state, i.bankAccount, checks);
      const { items } = await svc.compute(ctx.tenant, ctx.book, "receivable", "9999-12-31", { gl: ctx.state, partyId: i.partyId });
      const lines: Line[] = [{ accountId: i.bankAccount, amount: i.amount.toString(), dimensions: {} }];
      const settle = new Map<string, bigint>();
      const rows: (string | number)[][] = [];
      let allocated = 0n;
      for (const a of i.allocations) { settle.set(a.itemId, (settle.get(a.itemId) ?? 0n) + a.amount); allocated += a.amount; }
      for (const d of i.differences) settle.set(d.itemId, (settle.get(d.itemId) ?? 0n) + d.amount);
      for (const [itemId, amt] of settle) {
        const it = items.find((x) => x.itemId === itemId);
        if (!it || it.status === "settled") { checks.push({ label: `${itemId} is an open invoice of ${i.partyId}`, ok: false, blocking: true }); continue; }
        if (it.currency !== "INR") { checks.push({ label: `${itemId} is in rupees`, ok: false, blocking: true, detail: `a ${it.currency} invoice is settled with a journal carrying its ${it.currency} amount` }); continue; }
        const open = BigInt(it.inrOpen);
        checks.push({ label: `${itemId}: no more than its open ${rs(open)}`, ok: amt <= open, blocking: true, detail: amt > open ? `${rs(amt)} allocated and supported` : undefined });
        const cash = i.allocations.filter((a) => a.itemId === itemId).reduce((x, a) => x + a.amount, 0n);
        const diff = amt - cash;
        rows.push([itemId, it.docNo ?? "", it.inrOpen, cash.toString(), diff.toString(), (open - amt).toString(), open - amt === 0n ? "cleared" : "residual stays open"]);
        lines.push({ accountId: it.accountId, amount: (-amt).toString(), partyId: i.partyId, dimensions: { [BILL_DIM]: it.journalId } });
      }
      const extra: string[] = [];
      for (const d of i.differences) {
        const accountId = DIFF_ACCOUNT[d.kind];
        extra.push(accountId);
        lines.push({ accountId, amount: d.amount.toString(), ...(accountId === "TDSREC" ? { partyId: i.partyId } : {}), dimensions: { evidence: d.evidence, against: d.itemId } });
      }
      checks.push({ label: "Allocations within the amount received", ok: allocated <= i.amount, blocking: true, detail: `${rs(allocated)} of ${rs(i.amount)}` });
      const left = i.amount - allocated;
      const rec = items.find((x) => x.status !== "settled")?.accountId ?? [...ctx.state.accounts.values()].find((a) => isSideAccount(a, "receivable") && !a.isGroupAccount)?.accountId;
      if (left > 0n) {
        if (!rec) checks.push({ label: "A receivables control account exists", ok: false, blocking: true });
        else lines.push({ accountId: rec, amount: (-left).toString(), partyId: i.partyId, dimensions: i.remainder === "hold" ? { [APPLY_DIM]: "hold" } : {} });
      }
      const { state, actions } = withAccounts(ctx.state, extra);
      validates(state, date, lines, checks);
      const journalId = jid(ctx, `receipt/${i.partyId}/${i.reference}`);
      return { title: `Receipt ${rs(i.amount)} from ${i.partyId} (${i.reference})`,
        summary: `${rs(allocated)} to ${i.allocations.length} invoice(s)${i.differences.length ? `, ${rs(i.differences.reduce((a, d) => a + d.amount, 0n))} of supported differences` : ""}${left > 0n ? `, ${rs(left)} ${i.remainder === "hold" ? "kept as unapplied cash for investigation" : "on account"}` : ""}.`,
        actions: [...actions, postJ(journalId, date, `Receipt from ${i.partyId}, ${i.reference}`, lines, "receipt")], checks, amountPaise: i.amount,
        sections: [{ title: "Allocation", kind: "table", columns: ["Invoice", "Document", "Open", "Cash", "Supported difference", "Left open", "Result"], money: [2, 3, 4, 5], rows }],
        data: { journalId, unapplied: left.toString() }, links: [["Receivables", "/receivables"]] };
    },
  };

  const ApplyInput = z.object({ partyId: Id, date: IsoDate.optional(), allocations: z.array(z.object({ itemId: Id, amount: Rupees })).min(1) });
  const apply: OpDef<z.infer<typeof ApplyInput>> = {
    name: "apply_unapplied", title: "Apply unapplied cash to invoices", kind: "write", gate: "policy",
    description: "Apply a customer's unapplied cash, held for investigation, to named invoices once it is known what it pays. Never more than is held, nor more than an invoice has open.",
    input: ApplyInput,
    async plan(ctx, i): Promise<Draft> {
      const date = i.date ?? ctx.today, checks: Check[] = [];
      const { items, unapplied } = await svc.compute(ctx.tenant, ctx.book, "receivable", date, { gl: ctx.state, partyId: i.partyId });
      const held = unapplied.filter((u) => u.held && u.currency === "INR").reduce((a, u) => a + BigInt(u.inr), 0n);
      const total = i.allocations.reduce((a, x) => a + x.amount, 0n);
      checks.push({ label: "Within the unapplied cash held", ok: total <= held, blocking: true, detail: `${rs(total)} of ${rs(held)} held` });
      const lines: Line[] = [];
      let rec: string | undefined;
      for (const a of i.allocations) {
        const it = items.find((x) => x.itemId === a.itemId);
        if (!it || it.status === "settled" || it.currency !== "INR") { checks.push({ label: `${a.itemId} is an open rupee invoice of ${i.partyId}`, ok: false, blocking: true }); continue; }
        rec ??= it.accountId;
        lines.push({ accountId: it.accountId, amount: (-a.amount).toString(), partyId: i.partyId, dimensions: { [BILL_DIM]: it.journalId } });
      }
      if (rec) lines.unshift({ accountId: rec, amount: total.toString(), partyId: i.partyId, dimensions: { [APPLY_DIM]: "hold" } });
      validates(ctx.state, date, lines, checks);
      return { title: `Apply ${rs(total)} of ${i.partyId}'s unapplied cash to ${i.allocations.length} invoice(s)`, summary: `${rs(held - total)} stays unapplied.`,
        actions: blocked(checks) ? [] : [postJ(jid(ctx, `apply/${i.partyId}`), date, `Unapplied cash of ${i.partyId} applied`, lines, "journal")], checks, amountPaise: total,
        links: [["Receivables", "/receivables"]] };
    },
  };

  const WriteOffInput = z.object({
    itemId: Id, amount: Rupees.optional().describe("default: all that is open"), date: IsoDate.optional(),
    kind: z.enum(["write_off", "waiver"]).default("write_off").describe("write_off: uncollectible (against the allowance first); waiver: a commercial concession"),
    reason: z.string().trim().min(5).max(300), evidence: z.string().trim().min(3).max(300).describe("the board or credit committee approval, legal advice, or settlement letter"),
  });
  const writeOff: OpDef<z.infer<typeof WriteOffInput>> = {
    name: "write_off_receivable", title: "Write off or waive a receivable", kind: "write", gate: "policy",
    personChecker: "a write-off is always approved by a person other than its preparer",
    description: "Write off (uncollectible) or waive (commercial concession) what is left of a customer invoice, with its reason and evidence. A write-off uses the allowance for credit losses first, then bad debts; a waiver is a discount allowed. Approved by a superuser or controller other than the preparer. The invoice, the write-off and any later recovery all stay in the books.",
    input: WriteOffInput,
    async plan(ctx, i): Promise<Draft> {
      const date = i.date ?? ctx.today, checks: Check[] = [];
      const { items } = await svc.compute(ctx.tenant, ctx.book, "receivable", "9999-12-31", { gl: ctx.state });
      const it = items.find((x) => x.itemId === i.itemId);
      if (!it || it.status === "settled") throw new OpsError("no_item", `${i.itemId} is not an open receivable of this book`, 404);
      const open = BigInt(it.inrOpen), amount = i.amount ?? open;
      checks.push({ label: "No more than is open", ok: amount <= open, blocking: true, detail: `${rs(amount)} of ${rs(open)}` });
      checks.push({ label: "In rupees", ok: it.currency === "INR", blocking: true });
      const lines: Line[] = [];
      const allowance = -(balancesFromState(ctx.state, { to: date }).get("ECLPROV") ?? 0n);   // a credit balance
      const fromAllowance = i.kind === "write_off" && allowance > 0n ? (allowance < amount ? allowance : amount) : 0n;
      const tag = { [WRITEOFF_DIM]: it.journalId, reason: i.reason, evidence: i.evidence };
      if (fromAllowance > 0n) lines.push({ accountId: "ECLPROV", amount: fromAllowance.toString(), dimensions: tag });
      if (amount - fromAllowance > 0n) lines.push({ accountId: i.kind === "waiver" ? "DISCALLOW" : "BADDEBT", amount: (amount - fromAllowance).toString(), dimensions: tag });
      lines.push({ accountId: it.accountId, amount: (-amount).toString(), partyId: it.partyId, dimensions: { [BILL_DIM]: it.journalId } });
      const { state, actions } = withAccounts(ctx.state, lines.map((l) => l.accountId));
      validates(state, date, lines, checks);
      checks.push({ label: "Approved by someone other than the preparer", ok: true, blocking: false, detail: `${ctx.onBehalfOf ?? ctx.principal} prepared it` });
      return { title: `${i.kind === "waiver" ? "Waive" : "Write off"} ${rs(amount)} of ${it.partyId}'s invoice ${it.docNo ?? it.journalId}`,
        summary: `${fromAllowance > 0n ? `${rs(fromAllowance)} against the allowance, ` : ""}${rs(amount - fromAllowance)} to ${i.kind === "waiver" ? "discounts and waivers" : "bad debts"}. ${i.reason}`,
        actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `writeoff/${it.itemId}`), date, `${i.kind === "waiver" ? "Waiver" : "Write-off"} of ${it.docNo ?? it.journalId} (${it.partyId}): ${i.reason}`, lines, "journal")],
        checks, amountPaise: amount, data: { itemId: it.itemId, partyId: it.partyId, kind: i.kind }, links: [["Receivables", "/receivables"]] };
    },
  };

  const RecoveryInput = z.object({ itemId: Id.describe("the written-off invoice"), amount: Rupees, date: IsoDate.optional(), bankAccount: AccountId.default("BANK"), reference: z.string().trim().min(1).max(100) });
  const recovery: OpDef<z.infer<typeof RecoveryInput>> = {
    name: "record_recovery", title: "Record a recovery of a written-off receivable", kind: "write", gate: "policy",
    description: "Cash later received on an invoice that was written off: credited to bad debts recovered, linked to the invoice. The write-off and its approval stay in the books; at most what was written off and not yet recovered.",
    input: RecoveryInput,
    async plan(ctx, i): Promise<Draft> {
      const date = i.date ?? ctx.today, checks: Check[] = [];
      bankCheck(ctx.state, i.bankAccount, checks);
      const journalId = i.itemId.split(":")[0]!;
      let written = 0n, recovered = 0n, partyId: string | undefined;
      for (const j of ctx.state.journals.values()) {
        if (j.reversedBy) continue;
        for (const l of j.lines) {
          if (l.dimensions?.[WRITEOFF_DIM] !== journalId) continue;
          if (["BADDEBT", "ECLPROV", "DISCALLOW"].includes(l.accountId) && BigInt(l.amount) > 0n) written += BigInt(l.amount);
          if (l.accountId === "BDRECOV") recovered += -BigInt(l.amount);
        }
        if (j.lines.some((l) => l.dimensions?.[BILL_DIM] === journalId && l.dimensions?.[WRITEOFF_DIM] === undefined)) partyId ??= j.lines.find((l) => l.partyId)?.partyId;
      }
      partyId ??= ctx.state.journals.get(journalId)?.lines.find((l) => l.partyId)?.partyId;
      checks.push({ label: "The invoice was written off", ok: written > 0n, blocking: true });
      checks.push({ label: "No more than written off and not yet recovered", ok: i.amount <= written - recovered, blocking: true, detail: `${rs(written - recovered)} recoverable` });
      const lines: Line[] = [{ accountId: i.bankAccount, amount: i.amount.toString(), dimensions: {} },
        { accountId: "BDRECOV", amount: (-i.amount).toString(), dimensions: { [WRITEOFF_DIM]: journalId, ...(partyId ? { party: partyId } : {}) } }];
      const { state, actions } = withAccounts(ctx.state, ["BDRECOV"]);
      validates(state, date, lines, checks);
      return { title: `Recovery of ${rs(i.amount)} on written-off invoice ${journalId}`, summary: "Bad debts recovered; the write-off stays as it was.",
        actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `recovery/${journalId}/${i.reference}`), date, `Recovery on written-off ${journalId}${partyId ? ` (${partyId})` : ""}, ${i.reference}`, lines, "receipt")],
        checks, amountPaise: i.amount, links: [["Receivables", "/receivables"]] };
    },
  };

  const EclInput = z.object({
    asOf: IsoDate.describe("the reporting date"),
    rates: z.record(z.enum(BUCKETS), z.number().min(0).max(100)).optional().describe("loss rates in percent by ageing bucket (expected-loss frameworks): historical loss experience adjusted for forward-looking information"),
    basis: z.string().trim().min(3).max(500).optional().describe("how the rates were derived (required when rates are given)"),
    specific: z.array(z.object({ itemId: Id, percent: z.number().min(0).max(100), reason: z.string().trim().min(3).max(300) })).default([])
      .describe("individually assessed invoices (credit-impaired): replaces the matrix rate for that invoice"),
  });
  const ecl: OpDef<z.infer<typeof EclInput>> = {
    name: "provide_ecl", title: "Allowance for credit losses on receivables", kind: "write", gate: "human",
    description: "Measure the allowance for credit losses on trade receivables at a reporting date and post the change. Under Ind AS 109 / IFRS 9 (simplified approach, lifetime expected losses) and US GAAP ASC 326 (CECL): a provision matrix of loss rates by ageing bucket, plus individually assessed invoices. Under AS (ICAI) and FRS 102 (incurred loss): only specific provisions for invoices with objective evidence of impairment. Shows gross receivables, the allowance and net receivables. A period operation: a person other than the preparer approves it.",
    input: EclInput,
    async plan(ctx, i): Promise<Draft> {
      const fw = ctx.state.config.framework, checks: Check[] = [];
      const expected = fw === "Ind AS" || fw === "IFRS" || fw === "US GAAP";
      const model = fw === "US GAAP" ? "current expected credit losses (ASC 326)" : expected ? "lifetime expected credit losses, simplified approach (Ind AS 109 / IFRS 9 §5.5.15)"
        : fw === "UK GAAP" ? "incurred loss (FRS 102 §11.21)" : "incurred loss, specific provisions (AS (ICAI) prudence)";
      if (!expected && i.rates) checks.push({ label: "A provision matrix is used only under an expected-loss framework", ok: false, blocking: true, detail: `${fw}: provide for individual invoices with evidence of impairment` });
      if (i.rates && !i.basis) checks.push({ label: "The basis of the loss rates is stated", ok: false, blocking: true });
      const v = await svc.report(ctx.tenant, ctx.book, "receivable", i.asOf);
      const spec = new Map(i.specific.map((x) => [x.itemId, x]));
      for (const x of i.specific) if (!v.items.some((it) => it.itemId === x.itemId)) checks.push({ label: `${x.itemId} is an open receivable at ${i.asOf}`, ok: false, blocking: true });
      const per: Record<Bucket, bigint> = Object.fromEntries(BUCKETS.map((b) => [b, 0n])) as Record<Bucket, bigint>;
      const rows: (string | number)[][] = [];
      let required = 0n;
      for (const it of v.items) {
        const open = BigInt(it.inrOpen), sp = spec.get(it.itemId);
        const pct = sp ? sp.percent : expected && i.rates ? (i.rates[it.bucket] ?? 0) : 0;
        const amt = (open * BigInt(Math.round(pct * 100))) / 10_000n;
        if (sp) rows.push([it.itemId, it.partyName ?? it.partyId, it.bucket, it.inrOpen, `${pct}%`, amt.toString(), sp.reason]);
        else per[it.bucket] += amt;
        required += amt;
      }
      const gross = v.items.reduce((a, it) => a + BigInt(it.inrOpen), 0n);
      const current = -(balancesFromState(ctx.state, { to: i.asOf }).get("ECLPROV") ?? 0n);
      const change = required - current;
      const lines: Line[] = change === 0n ? [] : [{ accountId: "ECLEXP", amount: change.toString(), dimensions: {} }, { accountId: "ECLPROV", amount: (-change).toString(), dimensions: {} }];
      const { state, actions } = withAccounts(ctx.state, ["ECLEXP", "ECLPROV"]);
      if (lines.length) validates(state, i.asOf, lines, checks);
      checks.push({ label: "Gross receivables, allowance and net receivables reconcile", ok: gross - required === gross - current - change, blocking: true,
        detail: `gross ${rs(gross)} − allowance ${rs(required)} = net ${rs(gross - required)}` });
      return { title: `Credit-loss allowance at ${i.asOf}: ${rs(required)} (${change >= 0n ? "increase" : "release"} ${rs(change < 0n ? -change : change)})`,
        summary: `${fw}: ${model}. Gross receivables ${rs(gross)}, allowance ${rs(required)}, net ${rs(gross - required)}.`,
        actions: blocked(checks) || !lines.length ? [] : [...actions.filter((a) => a.type === "gl" && a.command.kind === "AddAccount"),
          postJ(jid(ctx, `ecl/${i.asOf}`), i.asOf, `Allowance for credit losses at ${i.asOf} (${model})`, lines, "journal")],
        checks, amountPaise: change < 0n ? -change : change,
        sections: [{ title: "Gross to net receivables", kind: "kv", money: [1], rows: [["Gross trade receivables", gross.toString()], ["Allowance held before", current.toString()],
          ["Allowance required", required.toString()], ["Change posted", change.toString()], ["Net trade receivables", (gross - required).toString()]] },
          ...(expected && i.rates ? [{ title: "Provision matrix", kind: "table" as const, columns: ["Bucket", "Open", "Rate", "Allowance"], money: [1, 3],
            rows: BUCKETS.map((b) => [b, v.ageing.totals.buckets[b], `${i.rates![b] ?? 0}%`, per[b].toString()]) }] : []),
          ...(rows.length ? [{ title: "Individually assessed", kind: "table" as const, columns: ["Invoice", "Customer", "Bucket", "Open", "Rate", "Allowance", "Reason"], money: [3, 5], rows }] : [])],
        data: { framework: fw, model, gross: gross.toString(), required: required.toString(), current: current.toString(), basis: i.basis ?? null }, links: [["Receivables", "/receivables"]] };
    },
  };

  return [openItemsOp, proposal, release, settleOp, rejectOp, returnOp, receipt, apply, writeOff, recovery, ecl];
}

/** The `subledger` ext handler: the batch approval and release steps of committed plans. */
export const subledgerExtension = (svc: SubledgerService): ExtensionHandler => async (tx, ctx, a) => {
  try {
    if (a.kind === "approve_batch") return await svc.approveBatch(tx, ctx, a.payload as Parameters<SubledgerService["approveBatch"]>[2]);
    if (a.kind === "acknowledge") return await svc.acknowledgeBatch(tx, ctx, a.payload as Parameters<SubledgerService["acknowledgeBatch"]>[2]);
    if (a.kind === "settle") return await svc.settleBatch(tx, ctx, a.payload as Parameters<SubledgerService["settleBatch"]>[2]);
    if (a.kind === "reject") return await svc.rejectBatch(tx, ctx, a.payload as Parameters<SubledgerService["rejectBatch"]>[2]);
    if (a.kind === "return") return await svc.returnItem(tx, ctx, a.payload as Parameters<SubledgerService["returnItem"]>[2]);
  } catch (e) { if (e instanceof SubledgerError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
  throw new Error(`unknown subledger action ${a.kind}`);
};
