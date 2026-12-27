import { fail } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import { reasonFrom } from "$lib/reasons";
import { loadQueues } from "$lib/review-queues";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const a = api(s);
  const book = s.books ? s.book ?? undefined : undefined;
  // A queue the core did not answer is named as failed, never shown as empty; the other queue still shows.
  const [queues, accounts, parties] = await Promise.all([loadQueues(a.drafts(book), a.documentDrafts(book)), a.accounts(s.book!), a.parties().catch(() => [])]);
  return { ...queues, accounts: accounts.map(({ account_id, name, nature, is_control }) => ({ account_id, name, nature, is_control: !!is_control })), parties };
};

export const actions: Actions = {
  approve: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("id") ?? ""), accountId = String(f.get("accountId") ?? "") || undefined;
    if (accountId === "SUSPENSE") return fail(400, { id, message: "Choose where this belongs before approving." });
    // Above the approval limit the approval is a signed command: the passkey signature travels with it.
    let assertion: unknown;
    try { assertion = f.get("assertion") ? JSON.parse(String(f.get("assertion"))) : undefined; }
    catch { return fail(400, { id, code: "bad_signature", message: "That passkey signature could not be read. Try again." }); }
    try { await api(locals.session!).approve(id, accountId, assertion, reasonFrom(f)); return { id, done: "approved" }; }
    catch (e) { return fail(e instanceof ApiError && e.code === "step_up_required" ? 403 : 409, { id, code: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : "Could not approve." }); }
  },
  reject: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("id") ?? ""), reason = String(f.get("reason") ?? "").trim() || "Not a real transaction";
    try { await api(locals.session!).reject(id, reason, reasonFrom(f)?.codes); return { id, done: "rejected" }; }
    catch (e) { return fail(409, { id, message: e instanceof Error ? e.message : "Could not reject." }); }
  },
  approveDocument: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("id") ?? "");
    const partyByLine: Record<number, string> = {};
    for (const [k, v] of f.entries()) { const m = /^party-(\d+)$/.exec(k); if (m && String(v)) partyByLine[Number(m[1])] = String(v); }
    try { await api(locals.session!).approveDocumentDraft(id, partyByLine); return { id, done: "approved" }; }
    catch (e) { return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 409, { id, message: e instanceof Error ? e.message : "Could not approve." }); }
  },
  rejectDocument: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("id") ?? ""), reason = String(f.get("reason") ?? "").trim() || "Not a real bill";
    try { await api(locals.session!).rejectDocumentDraft(id, reason); return { id, done: "rejected" }; }
    catch (e) { return fail(409, { id, message: e instanceof Error ? e.message : "Could not reject." }); }
  },
};
