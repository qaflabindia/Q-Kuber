import { fail } from "@sveltejs/kit";
import { members, salesApi, stockApi } from "$lib/server/api";
import { rupeesToPaise } from "$lib/rupees";
import { prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const num = (v: string) => v.replace(/[,₹\s]/g, "");

/**
 * Invoice lines, one per line, separated by commas, semicolons or tabs:
 *   item (a stock item's name or id, or "-" for a service or non-stock line), description, HSN/SAC, quantity, price, GST %, discount ₹, location
 * e.g. "Widget, Widget 10mm, 84713010, 10, 150.25, 18, 50, W1" or "-, Installation, 998729, 1, 500, 18".
 */
function invoiceLines(text: string, itemId: (x: string) => string | null) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [code = "", description = "", hsn = "", qty = "", price = "", gst = "", discount = "", location = ""] = l.split(/\s*[\t;|]\s*|\s*,\s*/);
    const id = code && code !== "-" ? itemId(code) : null;
    return { ...(id ? { itemId: id } : {}), description: description || code, hsn, qty: num(qty), price: num(price), gstRate: gst || "0", ...(discount ? { discount: num(discount) } : {}), ...(location ? { location } : {}) };
  });
}

/** FIN-REV-03: GST invoices, credit notes, cancellations, e-invoice status, the period's GST summary and margin by item. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!;
  const from = ISO.test(url.searchParams.get("from") ?? "") ? url.searchParams.get("from")! : acc.from;
  const to = ISO.test(url.searchParams.get("to") ?? "") ? url.searchParams.get("to")! : acc.to;
  const [view, stock, contracts, me] = await Promise.all([salesApi(s, s.book!).view(from, to).catch(() => null), stockApi(s, s.book!).view(acc.today).catch(() => null),
    salesApi(s, s.book!).contracts(to).catch(() => []), members(s).me().catch(() => null)]);
  const perms = new Set(me?.permissions ?? []);
  return { view, from, to, today: acc.today, contracts, principal: s.principal, canDefine: perms.has("sales.manage"), canApprove: perms.has("plan.approve"), items: (stock?.items ?? []).map((i) => ({ itemId: i.itemId, name: i.name, unit: i.unit, qty: i.qty })), locations: (stock?.locations ?? []).filter((l) => l.active) };
};

export const actions: Actions = {
  settings: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await salesApi(s, s.book!).settings({ gstin: str(f, "gstin").toUpperCase() || null, stateCode: str(f, "stateCode"), legalName: str(f, "legalName"), invoicePrefix: str(f, "invoicePrefix") || "INV",
        creditNotePrefix: str(f, "creditNotePrefix") || "CN", einvoice: str(f, "einvoice") === "yes", receivableAccount: str(f, "receivableAccount") || "DEBTORS", revenueAccount: str(f, "revenueAccount") || "SALES",
        roundOff: str(f, "roundOff") !== "no", hsnDigits: str(f, "hsnDigits") === "6" ? 6 : 4 });
      return { done: "Sales settings saved." };
    } catch (e) { return problem(e, "Could not save the settings."); }
  },
  invoice: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const items = (await stockApi(s, s.book!).view(locals.accounting!.today).catch(() => null))?.items ?? [];
    const lines = invoiceLines(str(f, "lines"), (x) => items.find((i) => i.itemId === x || i.name.toLowerCase() === x.toLowerCase())?.itemId ?? x);
    if (!lines.length) return fail(400, { code: "bad_lines", message: "Add at least one line: item, description, HSN, quantity, price, GST %." });
    return prepare(locals, "issue_sales_invoice", { partyId: str(f, "partyId"), date: str(f, "date") || undefined, ...(str(f, "dueDate") ? { dueDate: str(f, "dueDate") } : {}),
      ...(str(f, "placeOfSupply") ? { placeOfSupply: str(f, "placeOfSupply") } : {}), supplyType: str(f, "supplyType") || "domestic", lines, reference: str(f, "reference") || undefined,
      ...(str(f, "contractId") ? { contractId: str(f, "contractId") } : {}) });
  },
  creditNote: async ({ request, locals }) => {
    const f = await request.formData();
    const lines = str(f, "lines").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
      const [lineNo = "", qty = "", amount = ""] = l.split(/\s*[\t;|,]\s*/);
      return { lineNo: Number(lineNo), ...(qty && qty !== "-" ? { qty: num(qty) } : {}), ...(amount ? { amount: num(amount) } : {}) };
    });
    if (!lines.length || lines.some((l) => !Number.isInteger(l.lineNo) || l.lineNo < 1)) return fail(400, { code: "bad_lines", message: "One line each: invoice line number, quantity returned (or -), amount reduced." });
    return prepare(locals, "issue_credit_note", { invoiceId: str(f, "invoiceId"), date: str(f, "date") || undefined, kind: str(f, "kind") || "return", reason: str(f, "reason"),
      ...(str(f, "location") ? { location: str(f, "location") } : {}), lines });
  },
  cancel: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "cancel_sales_invoice", { invoiceId: str(f, "invoiceId"), reason: str(f, "reason"), date: str(f, "date") || undefined });
  },
  /**
   * FIN-REV-01: a revenue contract with one obligation (the accounting owner chooses its basis and says why). Milestones are
   * one per line, "description: amount". A second person approves it before it earns anything.
   */
  contract: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const basis = str(f, "basis"), price = rupeesToPaise(str(f, "price"));
    if (!["point_in_time", "straight_line", "milestone"].includes(basis)) return fail(400, { form: "contract", message: "Choose how the obligation is earned." });
    if (!price || price === "0") return fail(400, { form: "contract", message: "Give the price excluding GST, in rupees." });
    if (!ISO.test(str(f, "start")) || !ISO.test(str(f, "end"))) return fail(400, { form: "contract", message: "Give the contract's start and end dates." });
    const milestones: { milestoneId: string; description: string; amount: string }[] = [];
    if (basis === "milestone") {
      for (const [n, line] of str(f, "milestones").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).entries()) {
        const m = /^(.+?)\s*[:=]\s*([\d,.]+)$/.exec(line);
        const amount = m ? rupeesToPaise(m[2]!) : null;
        if (!m || !amount) return fail(400, { form: "contract", message: `Milestone line ${n + 1}: write it as "description: amount".` });
        milestones.push({ milestoneId: `m${n + 1}`, description: m[1]!, amount });
      }
      if (!milestones.length) return fail(400, { form: "contract", message: "List the milestones, one per line, as \"description: amount\"." });
    }
    try {
      await salesApi(s, s.book!).defineContract({ contractId: str(f, "contractId"), partyId: str(f, "partyId"), title: str(f, "title"), reference: str(f, "reference") || null,
        start: str(f, "start"), end: str(f, "end"), billingTerms: str(f, "billingTerms") || null, acceptanceTerms: str(f, "acceptanceTerms") || null, basisNote: str(f, "basisNote"),
        obligations: [{ obligationId: "o1", description: str(f, "obligation") || str(f, "title"), price, revenueAccount: str(f, "revenueAccount") || "SALESSVC", basis,
          start: null, end: str(f, "due") || null, milestones }] });
      return { form: "contract", done: "Contract recorded. A second person approves its recognition basis before it earns anything." };
    } catch (e) { return problem(e, "Could not record the contract."); }
  },
  approveContract: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await salesApi(s, s.book!).approveContract(str(f, "contractId"), str(f, "note") || null); return { done: "Recognition basis approved." }; }
    catch (e) { return problem(e, "Could not approve the contract."); }
  },
  evidence: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const [obligationId = "", milestoneId = ""] = str(f, "target").split("|");
    try {
      await salesApi(s, s.book!).contractEvidence(str(f, "contractId"), { obligationId, milestoneId: milestoneId || null, kind: milestoneId ? "milestone" : str(f, "kind") || "delivery",
        date: str(f, "date"), evidence: str(f, "evidence") });
      return { done: "Evidence recorded. The next revenue recognition takes it into account." };
    } catch (e) { return problem(e, "Could not record the evidence."); }
  },
  recognise: async ({ request, locals }) => {
    const f = await request.formData();
    if (!ISO.test(str(f, "asOf"))) return fail(400, { message: "Give the date to recognise revenue up to." });
    return prepare(locals, "recognise_contract_revenue", { asOf: str(f, "asOf") });
  },
  irn: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await salesApi(s, s.book!).irn(str(f, "docId"), { irn: str(f, "irn"), ackNo: str(f, "ackNo"), ackDate: str(f, "ackDate") }); return { done: "IRN recorded." }; }
    catch (e) { return problem(e, "Could not record the IRN."); }
  },
};
