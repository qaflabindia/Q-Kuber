/**
 * Tax operations (FIN-TAX-02/03), registered with the ops service by the cell:
 *
 *   deduct_tds    write: TDS on a supplier bill (credit) or an advance (payment), whichever comes first, at the approved
 *                 rule's rate for the section on that date (the higher no-PAN rate, or a lower-deduction certificate's
 *                 rate); thresholds per transaction and per income-tax year, with earlier bills caught up when the year's
 *                 threshold is crossed (every untaxed bill of the year becomes liable); an advance already taxed reduces the base of the bill it is adjusted against
 *   deposit_tds   write: deposit a month's TDS by section with its challan; late deposits show the interest due
 *   reverse_itc   write: reverse input credit (unpaid after 180 days, or ineligible) and re-avail it when paid
 *
 * With no approved rule in force, nothing is computed: the plan is blocked and a review case is raised (FIN-TAX-01).
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Account, type Line } from "@kuber/contracts";
import { BILL_DIM, validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { openItems, sideLines, isSideAccount } from "@kuber/subledger";
import { taxAt } from "./rules.ts";
import { ITC_DIM, ITC_REVERSED, TDS_ADJUSTED_DIM, TDS_ADVANCE_DIM, TDS_BASE_DIM, TDS_DIM, TDS_FOR_DIM, TDS_PAYABLE, TDS_PERIOD_DIM, isGstInput, live, tdsDueDate, tdsLedger } from "./registers.ts";
import { TaxError, type TaxService } from "./service.ts";

export const TAX_EXT = "tax";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });
export const TAX_ACCOUNTS: Record<string, Account> = {
  [TDS_PAYABLE]: acct(TDS_PAYABLE, "TDS payable", "liability", "BS.statutory_dues", { isControl: true }),
  [ITC_REVERSED]: acct(ITC_REVERSED, "Input tax credit reversed", "expense", "PL.other_expenses"),
};
const rs = (v: bigint | string) => { const p = BigInt(v), n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p; }
  catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[], voucherType = "journal"): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType, lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && TAX_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, TAX_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: TAX_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
/** The income-tax year (1 April to 31 March) containing a date: TDS thresholds run on it whatever the book's own year. */
export const taxYear = (iso: string) => { const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)), s = m >= 4 ? y : y - 1; return { from: `${s}-04-01`, to: `${s + 1}-03-31` }; };

/** The taxable value of a supplier bill: what it credits the supplier, less the GST input credit it carries. */
function billBase(s: BookState, journalId: string, partyId: string) {
  const j = s.journals.get(journalId)!;
  const credit = j.lines.filter((l) => l.partyId === partyId && isSideAccount(s.accounts.get(l.accountId) ?? { isControl: false }, "payable") && !l.dimensions?.[BILL_DIM] && BigInt(l.amount) < 0n)
    .reduce((a, l) => a - BigInt(l.amount), 0n);
  const gst = j.lines.filter((l) => isGstInput(s.accounts.get(l.accountId))).reduce((a, l) => a + BigInt(l.amount), 0n);
  const control = j.lines.find((l) => l.partyId === partyId && isSideAccount(s.accounts.get(l.accountId) ?? { isControl: false }, "payable"))?.accountId ?? null;
  return { base: credit - (gst > 0n ? gst : 0n), control };
}

export function taxOperations(svc: TaxService): OpDef<any>[] {
  const DeductInput = z.object({
    section: z.string().trim().min(3).max(10).describe("the TDS section, e.g. 194C, 194J, 194I, 194Q"),
    itemId: Id.optional().describe("a payable bill (journal:account:party): TDS at credit"),
    advanceJournalId: Id.optional().describe("an advance paid to a supplier before its bill: TDS at payment"),
    base: Rupees.optional().describe("advances: the gross amount the advance is for (default: the amount paid grossed up at the rate)"),
    date: IsoDate.optional(),
    certificate: z.object({ number: z.string().trim().min(3).max(40), ratePercent: z.number().min(0).max(100), validTo: IsoDate, limit: Rupees.optional() }).optional()
      .describe("a lower or nil deduction certificate (s.197) for this supplier"),
  }).refine((x) => !!x.itemId !== !!x.advanceJournalId, { message: "give either itemId (a bill) or advanceJournalId (an advance)" });

  const deduct: OpDef<z.infer<typeof DeductInput>> = {
    name: "deduct_tds", title: "Deduct TDS on a supplier bill or advance", kind: "write", gate: "policy",
    description: "Deduct tax at source on a supplier's bill (at credit) or on an advance paid before the bill (at payment), whichever is first, under the section's approved rule in force on that date: the rule's rate, the higher rate without a PAN (s.206AA), or a lower-deduction certificate's rate (s.197). Applies the per-transaction and yearly thresholds; when the year's threshold is first crossed, earlier bills of the year are included. An advance already taxed reduces the base of the bill it is adjusted against, so nothing is taxed twice. Never computes without an approved rule: the plan is blocked and a review case raised.",
    input: DeductInput,
    async plan(ctx, i): Promise<Draft> {
      const s = ctx.state, checks: Check[] = [], who = ctx.onBehalfOf ?? ctx.principal;
      const ledger = tdsLedger(s);
      let partyId: string, control: string | null, date: string, base: bigint, forJournal: string, advance = false, paidAdvance = 0n;
      if (i.itemId) {
        const [journalId, accountId, pid] = i.itemId.split(":") as [string, string, string];
        const j = s.journals.get(journalId);
        if (!j || !pid) throw new OpsError("no_item", `${i.itemId} is not a bill in this book`, 404);
        partyId = pid; forJournal = journalId; date = i.date ?? j.txnDate;
        const b = billBase(s, journalId, partyId); base = b.base; control = b.control ?? accountId;
        if (base <= 0n) checks.push({ label: "The bill credits the supplier", ok: false, blocking: true });
      } else {
        const j = s.journals.get(i.advanceJournalId!);
        const line = j?.lines.find((l) => l.partyId && !l.dimensions?.[BILL_DIM] && BigInt(l.amount) > 0n && isSideAccount(s.accounts.get(l.accountId) ?? { isControl: false }, "payable"));
        const paid = j?.lines.filter((l) => s.accounts.get(l.accountId)?.isCashLike && BigInt(l.amount) < 0n).reduce((a, l) => a - BigInt(l.amount), 0n) ?? 0n;
        if (!j || !line || paid <= 0n) throw new OpsError("no_advance", `${i.advanceJournalId} is not an advance paid to a supplier (a debit to payables with no bill, paid from a bank or cash account)`, 404);
        partyId = line.partyId!; control = line.accountId; forJournal = i.advanceJournalId!; date = i.date ?? j.txnDate; advance = true; base = i.base ?? 0n; paidAdvance = paid;
      }
      const { rule, case: raised } = await svc.applicable(ctx.tenant, ctx.book, who, "tds", i.section, date, forJournal);
      if (!rule) {
        checks.push({ label: `An approved TDS rule ${i.section} is in force on ${date}`, ok: false, blocking: true, detail: `review case ${raised!.caseId}: nothing is computed without one` });
        return { title: `TDS ${i.section}: no approved rule on ${date}`, summary: "Blocked: add or approve the rule, then prepare this again.", actions: [], checks, data: { caseId: raised!.caseId } };
      }
      if (advance && rule.trigger === "credit") checks.push({ label: `${i.section} is deducted at credit, not on an advance`, ok: false, blocking: true });
      if (!advance && rule.trigger === "payment") checks.push({ label: `${i.section} is deducted at payment, not on the bill`, ok: false, blocking: true });
      const already = ledger.deductions.find((d) => d.for === forJournal && d.section === i.section);
      checks.push({ label: "Not already deducted", ok: !already, blocking: true, detail: already ? `deducted in ${already.journalId}` : undefined });
      const party = await svc.partyTax(ctx.tenant, partyId, date);
      const cert = i.certificate && i.certificate.validTo >= date ? i.certificate : null;
      const bp = cert ? Math.round(cert.ratePercent * 100) : party.pan ? rule.rateBp : rule.rateNoPanBp ?? rule.rateBp;
      if (!party.pan) checks.push({ label: "The supplier's PAN is in the party master", ok: false, blocking: false, detail: `no PAN: the higher rate ${bp / 100}% applies (s.206AA)` });
      if (i.certificate && !cert) checks.push({ label: "The lower-deduction certificate is valid on the date", ok: false, blocking: true, detail: `valid to ${i.certificate.validTo}` });
      // An advance paid net of the tax: its gross is the amount paid grossed up at the rate.
      if (advance && !i.base) base = (paidAdvance * 10_000n) / BigInt(10_000 - bp);
      const fy = taxYear(date);
      const mine = ledger.deductions.filter((d) => d.partyId === partyId && d.section === i.section);
      const yearBase = mine.filter((d) => d.date >= fy.from && d.date <= fy.to).reduce((a, d) => a + BigInt(d.base), 0n);
      // Advances already taxed and not yet set against a bill reduce this bill's base.
      const unadjusted = mine.filter((d) => d.advance).reduce((a, d) => a + BigInt(d.base), 0n) - mine.reduce((a, d) => a + BigInt(d.adjusted), 0n);
      const adjust = !advance && unadjusted > 0n ? (unadjusted < base ? unadjusted : base) : 0n;
      // Earlier bills of the year not yet taxed: caught up when the year's threshold is first crossed.
      const taxed = new Set(ledger.deductions.map((d) => d.for));
      const lines0 = sideLines(s, "payable", { asOf: "9999-12-31", partyId });
      const earlier = advance ? [] : openItems(lines0, "payable", "9999-12-31").items
        .filter((it) => it.journalId !== forJournal && it.date >= fy.from && it.date <= fy.to && it.date <= date && !taxed.has(it.journalId))
        .map((it) => ({ journalId: it.journalId, accountId: it.accountId, base: billBase(s, it.journalId, partyId).base })).filter((x) => x.base > 0n);
      const earlierBase = earlier.reduce((a, x) => a + x.base, 0n);
      const single = rule.thresholdSingle ? BigInt(rule.thresholdSingle) : null, yearly = rule.thresholdYear ? BigInt(rule.thresholdYear) : null;
      const yearTotal = yearBase + earlierBase + base;
      const crossesYear = yearly !== null && yearTotal > yearly;
      const crossesSingle = single !== null && base > single;
      const applies = (single === null && yearly === null) || crossesSingle || crossesYear;
      // s.194Q: only the purchases above the yearly threshold are taxed.
      const excessOnly = rule.code === "194Q";
      const parts: { journalId: string; accountId: string; base: bigint; adjusted: bigint }[] = [];
      if (applies) {
        if (excessOnly) {
          const over = yearTotal - yearly! - (yearBase > yearly! ? yearBase - yearly! : 0n);
          parts.push({ journalId: forJournal, accountId: control!, base: over < base - adjust ? over : base - adjust, adjusted: adjust });
        } else {
          parts.push({ journalId: forJournal, accountId: control!, base: base - adjust, adjusted: adjust });
          if (crossesYear) for (const e of earlier) parts.push({ journalId: e.journalId, accountId: e.accountId, base: e.base, adjusted: 0n });
        }
      }
      checks.push({ label: "Above the section's threshold", ok: applies, blocking: true,
        detail: applies ? (crossesYear && earlier.length && !excessOnly ? `the year's total ${rs(yearTotal)} crosses ${rs(yearly!)}: ${earlier.length} earlier bill(s) of the year are included` : undefined)
          : `${rs(base)} (year ${rs(yearTotal)}) is within ${[single !== null ? `${rs(single)} per transaction` : "", yearly !== null ? `${rs(yearly)} a year` : ""].filter(Boolean).join(" and ")}: no TDS` });
      if (cert?.limit !== undefined) {
        const used = mine.filter((d) => d.date >= fy.from).reduce((a, d) => a + BigInt(d.base), 0n);
        checks.push({ label: "Within the certificate's limit", ok: used + base <= cert.limit, blocking: true, detail: `${rs(used)} used of ${rs(cert.limit)}` });
      }
      const lines: Line[] = [];
      let total = 0n;
      for (const p of parts) {
        const tds = taxAt(p.base, bp);
        if (tds <= 0n) continue;
        total += tds;
        lines.push({ accountId: p.accountId, amount: tds.toString(), partyId, dimensions: advance ? {} : { [BILL_DIM]: p.journalId } });
        lines.push({ accountId: TDS_PAYABLE, amount: (-tds).toString(), partyId, dimensions: { [TDS_DIM]: i.section, [TDS_FOR_DIM]: p.journalId, [TDS_BASE_DIM]: p.base.toString(),
          rate: String(bp), ...(advance ? { [TDS_ADVANCE_DIM]: "yes" } : {}), ...(p.adjusted > 0n ? { [TDS_ADJUSTED_DIM]: p.adjusted.toString() } : {}),
          ...(cert ? { certificate: cert.number } : {}), pan: party.pan ? "yes" : "no" } });
      }
      if (applies && !total) checks.push({ label: "Something to deduct", ok: false, blocking: true, detail: adjust ? `the advance already taxed covers ${rs(adjust)} of this bill` : undefined });
      const { state, actions } = withAccounts(s, [TDS_PAYABLE]);
      if (lines.length) validates(state, date, lines, checks);
      return { title: `TDS ${i.section} ${rs(total)} on ${advance ? "an advance to" : "a bill of"} ${party.name} (${bp / 100}%${cert ? `, certificate ${cert.number}` : ""})`,
        summary: `Rule ${rule.code} v${rule.version} from ${rule.effectiveFrom} (${rule.source}). Base ${rs(parts.reduce((a, p) => a + p.base, 0n))}${adjust ? `, after ${rs(adjust)} already taxed on an advance` : ""}.`,
        actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `tds/${forJournal}/${i.section}`), date, `TDS ${i.section} on ${forJournal} (${party.name})`, lines)],
        checks, amountPaise: total, data: { amount: total.toString(), rule: { ruleId: rule.ruleId, version: rule.version }, rateBp: bp, parts: parts.map((p) => ({ ...p, base: p.base.toString(), adjusted: p.adjusted.toString() })) },
        sections: [{ title: "Deduction", kind: "table", columns: ["Journal", "Base", "Rate", "TDS"], money: [1, 3], rows: parts.map((p) => [p.journalId, p.base.toString(), `${bp / 100}%`, taxAt(p.base, bp).toString()]) }],
        links: [["Tax", "/tax"]] };
    },
  };

  const DepositInput = z.object({
    period: z.string().regex(/^\d{4}-\d{2}$/).describe("the month of deduction, YYYY-MM"),
    section: z.string().trim().min(3).max(10).optional(), bankAccount: z.string().min(1).default("BANK"), depositedOn: IsoDate.optional(),
    bsr: z.string().regex(/^\d{7}$/).describe("the bank's BSR code on the challan"), challanNo: z.string().regex(/^\d{1,5}$/),
  });
  const deposit: OpDef<z.infer<typeof DepositInput>> = {
    name: "deposit_tds", title: "Deposit TDS with its challan", kind: "write", gate: "policy",
    description: "Deposit a month's TDS (optionally one section) from a bank account, with the challan's BSR code and serial number. Pays exactly what was deducted and is not yet deposited, deductee by deductee; a late deposit shows the interest due (s.201(1A), 1.5% a month or part). The challan is recorded once.",
    input: DepositInput,
    async plan(ctx, i): Promise<Draft> {
      const s = ctx.state, checks: Check[] = [], on = i.depositedOn ?? ctx.today;
      const bank = s.accounts.get(i.bankAccount);
      checks.push({ label: `${i.bankAccount} is a bank account`, ok: !!bank?.isCashLike && bank.nature === "asset", blocking: true });
      const { deductions, deposits } = tdsLedger(s);
      const key = (p: string, sec: string) => `${p}|${sec}`;
      const owe = new Map<string, bigint>();
      for (const d of deductions) if (d.period === i.period && (!i.section || d.section === i.section)) owe.set(key(d.partyId, d.section), (owe.get(key(d.partyId, d.section)) ?? 0n) + BigInt(d.tds));
      for (const d of deposits) if (d.period === i.period && owe.has(key(d.partyId, d.section))) owe.set(key(d.partyId, d.section), owe.get(key(d.partyId, d.section))! - BigInt(d.amount));
      const rows = [...owe].filter(([, v]) => v > 0n);
      const total = rows.reduce((a, [, v]) => a + v, 0n);
      checks.push({ label: "TDS deducted in the month and not yet deposited", ok: total > 0n, blocking: true, detail: rs(total) });
      const recorded = (await svc.bookState(ctx.tenant, ctx.book)).challans.find((c) => c.bsr === i.bsr && c.challanNo === i.challanNo && c.depositedOn === on);
      checks.push({ label: "The challan is not already recorded", ok: !recorded, blocking: true, detail: recorded ? `challan ${i.bsr}/${i.challanNo} of ${on} paid ${rs(recorded.amount)} for ${recorded.period}` : undefined });
      const due = tdsDueDate(i.period);
      const months = on > due ? Math.max(1, (Number(on.slice(0, 4)) - Number(i.period.slice(0, 4))) * 12 + Number(on.slice(5, 7)) - Number(i.period.slice(5, 7))) : 0;
      const interest = months ? (total * 150n * BigInt(months)) / 10_000n : 0n;
      checks.push({ label: `Deposited by the due date ${due}`, ok: on <= due, blocking: false, detail: months ? `late: interest about ${rs(interest)} (1.5% a month or part from the deduction date, s.201(1A)); deposit it with the tax` : undefined });
      const lines: Line[] = rows.map(([k, v]) => { const [partyId, section] = k.split("|") as [string, string]; return { accountId: TDS_PAYABLE, amount: v.toString(), partyId, dimensions: { [TDS_DIM]: section, [TDS_PERIOD_DIM]: i.period } }; });
      lines.push({ accountId: i.bankAccount, amount: (-total).toString(), dimensions: {} });
      if (total > 0n) validates(s, on, lines, checks);
      const journalId = jid(ctx, `tds-deposit/${i.period}/${i.section ?? "all"}/${i.bsr}/${i.challanNo}`);
      const challanId = stableId("tds-challan", `${ctx.tenant}/${ctx.book}/${i.bsr}/${i.challanNo}/${on}`);
      return { title: `Deposit TDS for ${i.period}${i.section ? ` (${i.section})` : ""}: ${rs(total)}, challan ${i.bsr}/${i.challanNo}`,
        summary: `${rows.length} deductee line(s). Due ${due}.`, checks, amountPaise: total,
        actions: blocked(checks) ? [] : [postJ(journalId, on, `TDS deposit ${i.period}${i.section ? ` ${i.section}` : ""}, challan ${i.bsr}/${i.challanNo}`, lines, "payment"),
          { type: "ext", module: TAX_EXT, kind: "challan", payload: { challanId, period: i.period, bsr: i.bsr, challanNo: i.challanNo, depositedOn: on, amount: total.toString(), journalId } }],
        sections: [{ title: "By deductee", kind: "table", columns: ["Party", "Section", "Amount"], money: [2], rows: rows.map(([k, v]) => [...k.split("|"), v.toString()]) }],
        data: { amount: total.toString(), challanId, journalId, interest: interest.toString(), dueDate: due }, links: [["Tax", "/tax"]] };
    },
  };

  const ItcInput = z.object({
    journalId: Id.describe("the purchase journal carrying the input credit"), kind: z.enum(["unpaid_180", "ineligible", "reavail"]),
    amount: Rupees.optional().describe("default: the credit on what is unpaid (unpaid_180), all of it (ineligible), or all reversed and now paid (reavail)"),
    date: IsoDate.optional(), reason: z.string().trim().min(3).max(300),
  });
  const reverse: OpDef<z.infer<typeof ItcInput>> = {
    name: "reverse_itc", title: "Reverse or re-avail input tax credit", kind: "write", gate: "policy",
    description: "Reverse GST input credit on a purchase (the supplier still unpaid 180 days after the invoice, CGST Rules r.37, or the credit ineligible, e.g. blocked under s.17(5)) and re-avail it once the supplier is paid. Unpaid-180 reverses only the credit on what is still unpaid; re-availment never exceeds what was reversed and has since been paid.",
    input: ItcInput,
    async plan(ctx, i): Promise<Draft> {
      const s = ctx.state, checks: Check[] = [], date = i.date ?? ctx.today;
      const j = s.journals.get(i.journalId);
      const gstLine = j?.lines.find((l) => isGstInput(s.accounts.get(l.accountId)) && BigInt(l.amount) > 0n);
      if (!j || !gstLine) throw new OpsError("no_invoice", `${i.journalId} is not a purchase with GST input credit`, 404);
      const credit = BigInt(gstLine.amount);
      let reversed = 0n, reclaimed = 0n;
      for (const [, x] of live(s)) for (const l of x.lines) if (l.accountId === ITC_REVERSED && l.dimensions?.[ITC_DIM] === i.journalId) { const a = BigInt(l.amount); if (a > 0n) reversed += a; else reclaimed += -a; }
      const party = j.lines.find((l) => l.partyId && isSideAccount(s.accounts.get(l.accountId) ?? { isControl: false }, "payable") && !l.dimensions?.[BILL_DIM]);
      const item = party ? openItems(sideLines(s, "payable", { asOf: date, partyId: party.partyId! }), "payable", date).items.find((x) => x.journalId === i.journalId) : undefined;
      const share = (open: bigint) => (item && BigInt(item.inrAmount) > 0n ? (credit * open) / BigInt(item.inrAmount) : 0n);
      let max: bigint;
      if (i.kind === "unpaid_180") {
        const day180 = new Date(Date.parse(`${j.txnDate}T00:00:00Z`) + 180 * 86_400_000).toISOString().slice(0, 10);
        checks.push({ label: `180 days have passed since the invoice (${day180})`, ok: date >= day180, blocking: true });
        max = share(BigInt(item?.inrOpen ?? "0")) - (reversed - reclaimed);
      } else if (i.kind === "ineligible") max = credit - (reversed - reclaimed);
      else {
        const paidShare = credit - share(BigInt(item?.inrOpen ?? "0"));
        const reversedNet = reversed - reclaimed;
        // What was reversed on the part now paid, less what has already been re-availed.
        max = (paidShare < reversed ? paidShare : reversed) - reclaimed;
        checks.push({ label: "The supplier has been paid for what is re-availed", ok: max > 0n, blocking: true, detail: `${rs(reversedNet)} reversed, credit on what is paid ${rs(paidShare)}` });
      }
      const amount = i.amount ?? max;
      checks.push({ label: "Within what can be " + (i.kind === "reavail" ? "re-availed" : "reversed"), ok: amount > 0n && amount <= max, blocking: true, detail: `${rs(amount)} of ${rs(max > 0n ? max : 0n)}` });
      const sign = i.kind === "reavail" ? -1n : 1n;
      const lines: Line[] = [{ accountId: ITC_REVERSED, amount: (amount * sign).toString(), dimensions: { [ITC_DIM]: i.journalId, kind: i.kind, reason: i.reason } },
        { accountId: gstLine.accountId, amount: (-amount * sign).toString(), dimensions: { [ITC_DIM]: i.journalId } }];
      const { state, actions } = withAccounts(s, [ITC_REVERSED]);
      validates(state, date, lines, checks);
      return { title: `${i.kind === "reavail" ? "Re-avail" : "Reverse"} input credit ${rs(amount)} on ${i.journalId}`, summary: i.reason, checks, amountPaise: amount,
        actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `itc/${i.journalId}/${i.kind}`), date, `Input credit ${i.kind === "reavail" ? "re-availed" : "reversed"} on ${i.journalId}: ${i.reason}`, lines)],
        data: { amount: amount.toString(), credit: credit.toString(), reversed: reversed.toString(), reclaimed: reclaimed.toString() }, links: [["Tax", "/tax"]] };
    },
  };
  return [deduct, deposit, reverse];
}

export const taxExtension = (svc: TaxService): ExtensionHandler => async (tx, ctx, a) => {
  if (a.kind !== "challan") throw new Error(`unknown tax action ${a.kind}`);
  try { return await svc.recordChallan(tx, ctx, a.payload as Parameters<TaxService["recordChallan"]>[2]); }
  catch (e) { if (e instanceof TaxError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
