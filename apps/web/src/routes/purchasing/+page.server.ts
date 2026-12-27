import { fail } from "@sveltejs/kit";
import { purchasingApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const num = (v: string) => v.replace(/,/g, "");

/**
 * Order lines, one per line: code, description, quantity, unit price, GST %, the location for a stock item, and optionally the
 * approved requisition the line converts
 * (a line without a location is a non-stock purchase charged to the account named by its code), e.g.
 * "ITEM-WIDGET, Widget 10mm, 100, 100, 18, W1" or "BIZEXP, Annual maintenance, 1, 25000, 18".
 */
function orderLines(text: string) {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l, k) => {
    const [code = "", description = "", qty = "", price = "", gst = "", location = "", requisition = ""] = l.split(/\s*[\t;|]\s*|\s*,\s*/);
    return { lineNo: k + 1, ...(location ? { itemId: code, location } : { account: code }), description: description || code, qty: num(qty), price: num(price), taxRateBp: Math.round(Number(gst || 0) * 100), requisition: requisition || null };
  });
}
/** Per-line inputs named `<prefix>-<lineNo>`; lines left blank or zero are skipped. */
const perLine = (f: FormData, prefix: string) => [...f.keys()].filter((k) => k.startsWith(`${prefix}-`)).map((k) => Number(k.slice(prefix.length + 1))).filter((n, i, a) => n > 0 && a.indexOf(n) === i);

/** FIN-PRC-02/04/05: orders, receipts, three-way match, held invoices and returns. */
export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!, acc = locals.accounting!;
  const view = await purchasingApi(s, s.book!).view().catch(() => null);
  return { view, today: acc.today };
};

export const actions: Actions = {
  order: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const freight = paise(f.get("freight") || "0");
    if (freight === null) return fail(400, { code: "bad_amount", message: "Enter the freight in rupees." });
    try {
      const o = await purchasingApi(s, s.book!).setOrder({ number: str(f, "number"), partyId: str(f, "partyId"), date: str(f, "date"), currency: (str(f, "currency") || "INR").toUpperCase(), creditDays: Number(str(f, "creditDays") || 30),
        lines: orderLines(str(f, "lines")), freight, tolerance: { basis: str(f, "basis") === "line" ? "line" : "unit", priceBp: Math.round(Number(str(f, "pricePct") || 0) * 100),
          priceAbs: paise(f.get("priceAbs") || "0") ?? "0", overReceiptBp: Math.round(Number(str(f, "overPct") || 0) * 100) }, note: str(f, "note") || null });
      return { done: `Order ${o.number} saved; someone other than you approves it.` };
    } catch (e) { return problem(e, "Could not save the order."); }
  },
  decide: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      const o = await purchasingApi(s, s.book!).decide(str(f, "poId"), str(f, "approved") === "yes", str(f, "note"));
      return { done: `Order ${o.number} ${o.status}.` };
    } catch (e) { return problem(e, "Could not decide the order."); }
  },
  cancel: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await purchasingApi(s, s.book!).cancel(str(f, "poId"), { lineNo: Number(str(f, "lineNo")), qty: num(str(f, "qty")), reason: str(f, "reason") });
      return { done: "Unreceived quantity cancelled." };
    } catch (e) { return problem(e, "Could not cancel the quantity."); }
  },
  credit: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), a = paise(f.get("amount"));
    if (a === null) return fail(400, { code: "bad_amount", message: "Enter the credit note amount in rupees." });
    try {
      await purchasingApi(s, s.book!).creditNote(str(f, "returnId"), { number: str(f, "number"), date: str(f, "date"), amount: a });
      return { done: "Credit note recorded against the debit note." };
    } catch (e) { return problem(e, "Could not record the credit note."); }
  },
  receive: async ({ request, locals }) => {
    const f = await request.formData();
    const lines = perLine(f, "rec").map((n) => ({ lineNo: n, received: num(str(f, `rec-${n}`)) || "0", accepted: num(str(f, `acc-${n}`)) || num(str(f, `rec-${n}`)) || "0", rejected: num(str(f, `rej-${n}`)) || "0" }))
      .filter((l) => Number(l.received) > 0);
    if (!lines.length) return fail(400, { code: "no_lines", message: "Enter the quantity received on at least one line." });
    return prepare(locals, "receive_goods", { poId: str(f, "poId"), date: str(f, "date") || undefined, receiver: str(f, "receiver"), evidence: str(f, "evidence"), lines,
      ...(str(f, "overReason") ? { overReceiptReason: str(f, "overReason") } : {}) });
  },
  invoice: async ({ request, locals }) => {
    const f = await request.formData();
    const lines = perLine(f, "iq").map((n) => ({ lineNo: n, qty: num(str(f, `iq-${n}`)), price: num(str(f, `ip-${n}`)), tax: num(str(f, `it-${n}`)) || "0" })).filter((l) => Number(l.qty) > 0);
    if (!lines.length) return fail(400, { code: "no_lines", message: "Enter the quantity billed on at least one line." });
    const approve = perLine(f, "ia").filter((n) => str(f, `ia-${n}`)).map((n) => ({ lineNo: n, reason: str(f, `ia-${n}`) }));
    return prepare(locals, "match_supplier_invoice", { poId: str(f, "poId"), number: str(f, "number"), date: str(f, "date") || undefined, ...(str(f, "due") ? { due: str(f, "due") } : {}),
      freight: num(str(f, "freight")) || "0", lines, approve, ...(str(f, "approveFreight") ? { approveFreight: str(f, "approveFreight") } : {}) });
  },
  release: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "release_held_invoice", { invoiceId: str(f, "invoiceId"), reason: str(f, "reason"), date: str(f, "date") || undefined });
  },
  return: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "return_goods", { poId: str(f, "poId"), lineNo: Number(str(f, "lineNo")), qty: num(str(f, "qty")), date: str(f, "date") || undefined, reason: str(f, "reason") });
  },
};
