import { fail } from "@sveltejs/kit";
import { fundsApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);

/** FIN-FUND-01..03: balances by fund tied to the ledger, restrictions and breaches, transfers, grants and donation receipts. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, acc = locals.accounting!;
  const q = (k: string) => { const v = url.searchParams.get(k) ?? ""; return ISO.test(v) ? v : null; };
  const to = q("to") ?? acc.today, from = q("from") ?? (acc.from <= to ? acc.from : to);
  const view = await fundsApi(s, s.book!).view(from, to).catch(() => null);
  return { from, to, view, today: acc.today };
};

export const actions: Actions = {
  fund: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try {
      await fundsApi(s, s.book!).setFund({ name: str(f, "name"), kind: str(f, "kind") || "restricted", purpose: str(f, "purpose") || null, donor: str(f, "donor") || null,
        startDate: str(f, "startDate"), endDate: str(f, "endDate") || null, closedOn: str(f, "closedOn") || null,
        allowedBanks: str(f, "banks").split(/[\s,;]+/).filter(Boolean), ...(str(f, "fundId") ? { fundId: str(f, "fundId").toUpperCase() } : {}) });
      return { done: "Fund saved." };
    } catch (e) { return problem(e, "Could not save the fund."); }
  },
  receipt: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), amount = paise(f.get("amount"));
    if (amount === null || amount === "0") return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    try {
      const r = await fundsApi(s, s.book!).receipt({ journalId: str(f, "journalId"), donorName: str(f, "donorName"), donorPartyId: str(f, "donorPartyId") || null, pan: str(f, "pan") || null,
        address: str(f, "address") || null, amount: rupees(amount), mode: str(f, "mode") || "bank", fundId: str(f, "fundId") || null, date: str(f, "date"), section80G: str(f, "g80") !== "no" });
      return { done: `Receipt ${r.number} issued${r.note ? `: ${r.note}` : ""}.` };
    } catch (e) { return problem(e, "Could not issue the receipt."); }
  },
  cancel: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await fundsApi(s, s.book!).cancel(str(f, "receiptId"), str(f, "reason")); return { done: "Receipt cancelled; its number stays in the series." }; }
    catch (e) { return problem(e, "Could not cancel the receipt."); }
  },
  transfer: async ({ request, locals }) => {
    const f = await request.formData(), amount = paise(f.get("amount"));
    if (amount === null || amount === "0") return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    return prepare(locals, "transfer_between_funds", { fromFund: str(f, "fromFund"), toFund: str(f, "toFund"), amount: rupees(amount), date: str(f, "date") || undefined, reason: str(f, "reason"),
      ...(str(f, "evidence") ? { evidence: str(f, "evidence") } : {}), releasePrincipal: str(f, "principal") === "yes" });
  },
  grant: async ({ request, locals }) => {
    const f = await request.formData(), amount = paise(f.get("amount"));
    if (amount === null || amount === "0") return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    return prepare(locals, "recognise_grant", { fundId: str(f, "fundId"), amount: rupees(amount), date: str(f, "date") || undefined, evidence: str(f, "evidence") });
  },
};
