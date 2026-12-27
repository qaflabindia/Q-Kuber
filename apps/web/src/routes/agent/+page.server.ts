import { fail } from "@sveltejs/kit";
import { api, ApiError, type SavedConversation } from "$lib/server/api";
import { conversationOf } from "$lib/server/conversation";
import { saveAccounting } from "$lib/server/accounting";
import { stepUpAt } from "$lib/server/stepup";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const session = locals.session!;
  const client = api(session);
  const open = url.searchParams.get("c");
  const [copilot, pending, conversations, opened] = await Promise.all([
    client.copilotInfo().catch(() => ({ engine: "rules", suggestions: [] as string[] })),
    client.plans(session.book!).catch(() => null),
    client.conversations(session.book!).catch(() => [] as SavedConversation[]),
    open && /^[0-9a-f-]{36}$/i.test(open) ? client.conversation(open).catch(() => null) : Promise.resolve(null),
  ]);
  return { copilot, pending, conversations, opened: opened?.book === session.book ? opened : null };
};

export const actions: Actions = {
  /** ZTE: the person who gave the agent this task approves or declines the action it escalated, in place in the chat. */
  zte: async ({ request, locals, cookies }) => {
    const f = await request.formData(), s = locals.session!;
    const turn = String(f.get("turn") ?? ""), id = String(f.get("request") ?? ""), approve = f.get("approve") === "yes";
    const reason = String(f.get("reason") ?? "").trim().slice(0, 500) || (approve ? "Approved in the chat" : "Declined in the chat");
    if (!/^[0-9a-f-]{36}$/i.test(turn) || !/^[0-9a-f-]{36}$/i.test(id)) return fail(400, { zte: id, message: "Choose the action to answer." });
    try {
      await api({ ...s, stepUpAt: stepUpAt(cookies, s) }).answerZteEscalation(s.book!, turn, id, { approve, reason });
      return { zte: id, approved: approve };
    } catch (error) {
      return fail(error instanceof ApiError ? (error.status >= 500 ? 502 : error.status) : 502, { zte: id, code: error instanceof ApiError ? error.code : undefined,
        message: error instanceof ApiError ? error.message : "Q-Kuber could not record your answer." });
    }
  },
  forget: async ({ request, locals }) => {
    const id = conversationOf(await request.formData());
    if (!id) return fail(400, { message: "Choose a conversation to forget." });
    try { await api(locals.session!).forgetConversation(id); return { forgotten: id }; }
    catch (error) { return fail(error instanceof ApiError ? error.status : 502, { message: error instanceof ApiError ? error.message : "Q-Kuber could not forget that conversation." }); }
  },
  /** AGT-32: the person rates their own answer; kept for learning only when the workspace opted in. */
  rate: async ({ request, locals }) => {
    const f = await request.formData();
    const turn = String(f.get("turn") ?? ""), rating = String(f.get("rating") ?? "");
    const correction = String(f.get("correction") ?? "").trim().slice(0, 2000) || undefined;
    if (!/^[0-9a-f-]{36}$/i.test(turn) || (rating !== "up" && rating !== "down")) return fail(400, { rated: turn, message: "Choose an answer and a rating." });
    try { const r = await api(locals.session!).rateTurn(turn, { rating, correction }); return { rated: turn, rating, examples: r.examples }; }
    catch (error) { return fail(error instanceof ApiError ? (error.status >= 500 ? 502 : error.status) : 502, { rated: turn, message: error instanceof ApiError ? error.message : "Q-Kuber could not record the rating." }); }
  },
  ask: async (event) => {
    const { request, locals } = event;
    const session = locals.session!;
    const form = await request.formData();
    const text = String(form.get("text") ?? "").trim().slice(0, 2000);
    if (!text) return fail(400, { message: "Tell Q-Kuber what to do." });
    let history: { role: "user" | "assistant"; text: string }[] = [];
    try { history = JSON.parse(String(form.get("history") ?? "[]")).slice(-8); } catch { /* malformed history is not conversation context */ }
    const mode = String(form.get("mode") ?? "auto");
    if (!["auto", "finance", "administration"].includes(mode)) return fail(400, { message: "Choose a valid agent mode." });
    try {
      const answer = await api(session).ask(session.book!, text, history, locals.accounting, mode as "auto" | "finance" | "administration",String(form.get("requestId")??"")||undefined,String(form.get("project")??"")||undefined,conversationOf(form));
      if (answer.accountingContextChanged && answer.accountingContext) saveAccounting(event, answer.accountingContext);
      return { asked: text, answer };
    } catch (error) {
      return fail(502, error instanceof ApiError
        ? { code: error.code, message: error.message }
        : { code: "error", message: error instanceof Error ? error.message : "Q-Kuber could not answer." });
    }
  },
};
