import { fail } from "@sveltejs/kit";
import { subledgerApi } from "$lib/server/api";
import { loadSubledger, paise, prepare, problem, subledgerActions } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

/** FIN-AP-01..06: supplier bills, ageing, disputes, statements, payment batches from proposal to the bank's answer and settlement. */
export const load: PageServerLoad = (e) => loadSubledger("payable", e);

export const actions: Actions = {
  ...subledgerActions("payable"),
  /** FIN-AP-04: a payment proposal (a person other than the preparer approves it in the plan card). */
  propose: async ({ request, locals }) => {
    const f = await request.formData();
    const limit = String(f.get("limit") ?? "").trim() ? paise(f.get("limit")) : undefined;
    if (limit === null) return fail(400, { code: "bad_amount", message: "Enter the most to pay in rupees, or leave it empty." });
    const items = f.getAll("itemId").map(String).filter(Boolean);
    return prepare(locals, "payment_proposal", { bankAccount: String(f.get("bankAccount") ?? "BANK"), payOn: String(f.get("payOn") ?? "") || undefined,
      dueBy: String(f.get("dueBy") ?? "") || undefined, ...(items.length ? { itemIds: items } : {}), ...(limit ? { limit: (Number(BigInt(limit)) / 100).toFixed(2) } : {}) });
  },
  /** FIN-AP-05: the bank accepted the batch (posts it to payments in transit; the bills stay open until the statement shows it). */
  release: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "release_payments", { batchId: String(f.get("batchId") ?? ""), bankReference: String(f.get("bankReference") ?? "") });
  },
  /** FIN-AP-05: the statement shows the whole payment; settle each bill once. */
  settle: async ({ request, locals }) => prepare(locals, "settle_payments", { batchId: String((await request.formData()).get("batchId") ?? "") }),
  reject: async ({ request, locals }) => {
    const f = await request.formData();
    const reason = String(f.get("reason") ?? "").trim();
    if (reason.length < 3) return fail(400, { message: "Say what the bank said." });
    return prepare(locals, "reject_payments", { batchId: String(f.get("batchId") ?? ""), reason, ...(String(f.get("bankReference") ?? "").trim() ? { bankReference: String(f.get("bankReference")).trim() } : {}) });
  },
  returned: async ({ request, locals }) => {
    const f = await request.formData();
    const reason = String(f.get("reason") ?? "").trim(), txn = String(f.get("statementTxnId") ?? "").trim();
    if (!txn) return fail(400, { message: "Give the statement line that shows the money coming back." });
    if (reason.length < 3) return fail(400, { message: "Give the bank's return reason." });
    return prepare(locals, "record_payment_return", { batchId: String(f.get("batchId") ?? ""), itemId: String(f.get("itemId") ?? ""), statementTxnId: txn, reason });
  },
  submit: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const channel = String(f.get("channel") ?? "bank_portal") as "bank_portal" | "host_to_host" | "api";
    const submissionRef = String(f.get("submissionRef") ?? "").trim();
    if (submissionRef.length < 3) return fail(400, { message: "Give the reference the bank's portal or channel returned for the upload." });
    try { await subledgerApi(s, s.book!).submitBatch(String(f.get("batchId") ?? ""), { channel, submissionRef }); return { done: "Recorded as submitted. Record the bank's acceptance when it comes, or mark the outcome unknown if it does not." }; }
    catch (e) { return problem(e, "Could not record the submission."); }
  },
  unknown: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await subledgerApi(s, s.book!).unknownBatch(String(f.get("batchId") ?? ""), String(f.get("note") ?? "")); return { done: "Outcome unknown. Nothing can be submitted again until the bank is asked, by the original reference, what happened." }; }
    catch (e) { return problem(e, "Could not record the unknown outcome."); }
  },
  inquiry: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const finding = String(f.get("finding") ?? "") as "received" | "not_received" | "rejected";
    if (!["received", "not_received", "rejected"].includes(finding)) return fail(400, { message: "Choose what the bank said." });
    try {
      await subledgerApi(s, s.book!).inquireBatch(String(f.get("batchId") ?? ""), { inquiryRef: String(f.get("inquiryRef") ?? ""), finding,
        bankReference: String(f.get("bankReference") ?? "").trim() || null, note: String(f.get("note") ?? "") });
      return { done: finding === "received" ? "The bank has it: record its acceptance next." : finding === "not_received" ? "The bank has no record: export the file again (it is marked as a re-export) and submit it." : "Recorded as rejected; the amounts are free to pay again." };
    } catch (e) { return problem(e, "Could not record the inquiry."); }
  },
  /** FIN-AP-06: the bank file of an approved batch; a second export is marked as a re-export in the file itself. */
  export: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { return { file: await subledgerApi(s, s.book!).exportBatch(String(f.get("batchId") ?? "")) }; }
    catch (e) { return problem(e, "Could not export the batch."); }
  },
  void: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await subledgerApi(s, s.book!).voidBatch(String(f.get("batchId") ?? ""), String(f.get("reason") ?? "")); return { done: "Batch voided; its reservations are released." }; }
    catch (e) { return problem(e, "Could not void the batch."); }
  },
};
