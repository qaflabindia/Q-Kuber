import { fail } from "@sveltejs/kit";
import { loadSubledger, paise, prepare, subledgerActions } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

/** FIN-REV-04..06: customer invoices, ageing, receipts and their allocation, collections, write-offs and the credit-loss allowance. */
export const load: PageServerLoad = (e) => loadSubledger("receivable", e);

const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);

export const actions: Actions = {
  ...subledgerActions("receivable"),
  /** FIN-REV-04/05: a receipt allocated to named invoices; a short payment clears only with a supported difference. */
  receipt: async ({ request, locals }) => {
    const f = await request.formData();
    const amount = paise(f.get("amount"));
    if (!amount) return fail(400, { code: "bad_amount", message: "Enter the amount received in rupees." });
    const allocations: { itemId: string; amount: string }[] = [], differences: { itemId: string; kind: string; amount: string; evidence: string }[] = [];
    for (const itemId of f.getAll("itemId").map(String)) {
      const a = String(f.get(`alloc:${itemId}`) ?? "").trim(), d = String(f.get(`diff:${itemId}`) ?? "").trim();
      if (a) { const p = paise(a); if (!p) return fail(400, { code: "bad_amount", message: `The amount for ${itemId} is not a rupee amount.` }); allocations.push({ itemId, amount: rupees(p) }); }
      if (d) {
        const p = paise(d); if (!p) return fail(400, { code: "bad_amount", message: `The difference for ${itemId} is not a rupee amount.` });
        differences.push({ itemId, kind: String(f.get(`kind:${itemId}`) ?? "bank_charges"), amount: rupees(p), evidence: String(f.get(`evidence:${itemId}`) ?? "") });
      }
    }
    return prepare(locals, "allocate_receipt", { partyId: String(f.get("partyId") ?? ""), amount: rupees(amount), date: String(f.get("date") ?? "") || undefined,
      bankAccount: String(f.get("bankAccount") ?? "BANK"), reference: String(f.get("reference") ?? ""), allocations, differences, remainder: f.get("remainder") === "on_account" ? "on_account" : "hold" });
  },
  apply: async ({ request, locals }) => {
    const f = await request.formData();
    const allocations = f.getAll("itemId").map(String).flatMap((itemId) => { const p = paise(f.get(`alloc:${itemId}`)); return p ? [{ itemId, amount: rupees(p) }] : []; });
    if (!allocations.length) return fail(400, { code: "bad_request", message: "Enter what to apply to at least one invoice." });
    return prepare(locals, "apply_unapplied", { partyId: String(f.get("partyId") ?? ""), allocations });
  },
  writeoff: async ({ request, locals }) => {
    const f = await request.formData();
    const amount = String(f.get("amount") ?? "").trim() ? paise(f.get("amount")) : undefined;
    if (amount === null) return fail(400, { code: "bad_amount", message: "Enter the amount in rupees, or leave it empty for all that is open." });
    return prepare(locals, "write_off_receivable", { itemId: String(f.get("itemId") ?? ""), kind: f.get("kind") === "waiver" ? "waiver" : "write_off",
      reason: String(f.get("reason") ?? ""), evidence: String(f.get("evidence") ?? ""), ...(amount ? { amount: rupees(amount) } : {}) });
  },
  recovery: async ({ request, locals }) => {
    const f = await request.formData();
    const amount = paise(f.get("amount"));
    if (!amount) return fail(400, { code: "bad_amount", message: "Enter the amount recovered in rupees." });
    return prepare(locals, "record_recovery", { itemId: String(f.get("itemId") ?? ""), amount: rupees(amount), bankAccount: String(f.get("bankAccount") ?? "BANK"), reference: String(f.get("reference") ?? "") });
  },
  /** FIN-REV-06: the allowance; a matrix under an expected-loss framework, specific provisions otherwise. */
  ecl: async ({ request, locals }) => {
    const f = await request.formData();
    const buckets = ["not_due", "1-30", "31-60", "61-90", "91-180", "180+"];
    const rates = Object.fromEntries(buckets.flatMap((b) => { const v = String(f.get(`rate:${b}`) ?? "").trim(); return v ? [[b, Number(v)]] : []; }));
    return prepare(locals, "provide_ecl", { asOf: String(f.get("asOf") ?? ""), ...(Object.keys(rates).length ? { rates, basis: String(f.get("basis") ?? "") } : {}) });
  },
};
