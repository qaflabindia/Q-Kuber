import { fail } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import { conversationOf } from "$lib/server/conversation";
import { saveAccounting } from "$lib/server/accounting";
import { reasonFrom } from "$lib/reasons";
import { stepUpAt } from "$lib/server/stepup";
import { setupStillOpen } from "$lib/server/setup-state";
import type { Actions, PageServerLoad } from "./$types";

/** The canvas: live position, plans waiting for approval, and the agent. */
export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const a = api(s);
  const [position, pending, copilot, setup] = await Promise.all([
    a.plan(s.book!, "dashboard", {from:locals.accounting!.from,to:locals.accounting!.to}).catch(() => null),
    // null = could not load (shown as unavailable), not "no plans waiting" (F15).
    a.plans(s.book!).catch(() => null),
    a.copilotInfo().catch(() => ({ engine: "rules", suggestions: [] as string[] })),
    setupStillOpen(s),
  ]);
  // Offered only while nothing at all is posted; once balances are in, /setup still opens until the first entry.
  return { position, pending, copilot, finishSetup: !!setup?.nothingPosted };
};

const problem = (e: unknown, fallback: string) =>
  e instanceof ApiError ? { code: e.code, message: e.message } : { code: "error", message: e instanceof Error ? e.message : fallback };

export const actions: Actions = {
  ask: async (event) => {
    const {request,locals}=event;
    const s = locals.session!;
    const f = await request.formData();
    const text = String(f.get("text") ?? "").trim().slice(0, 2000);
    if (!text) return fail(400, { message: "Tell Q-Kuber what to do." });
    let history: { role: "user" | "assistant"; text: string }[] = [];
    try { history = JSON.parse(String(f.get("history") ?? "[]")).slice(-8); } catch { /* ignore malformed history */ }
    try { const mode=String(f.get("mode")??"auto");if(!["auto","finance","administration"].includes(mode))return fail(400,{message:"Choose a valid agent mode."});const answer=await api(s).ask(s.book!,text,history,locals.accounting,mode as "auto"|"finance"|"administration",String(f.get("requestId")??"")||undefined,String(f.get("project")??"")||undefined,conversationOf(f));if(answer.accountingContextChanged&&answer.accountingContext)saveAccounting(event,answer.accountingContext);return {asked:text,answer}; }
    catch (e) { return fail(502, { asked: text, ...problem(e, "Q-Kuber could not answer.") }); }
  },
  configureCentre:async({request,locals})=>{const f=await request.formData();try{const body=JSON.parse(String(f.get("body"))),hash=String(f.get("hash"));const {createHash}=await import("node:crypto");if(createHash("sha256").update(JSON.stringify(body)).digest("hex")!==hash)return fail(409,{message:"Configuration changed. Prepare it again."});await api(locals.session!).configureCentre(locals.session!.book!,body);return {message:"Centre configuration saved."};}catch(e){return fail(422,{message:e instanceof Error?e.message:"Configuration failed."});}},
  commit: async ({ request, locals, cookies }) => {
    const f = await request.formData();
    const id = String(f.get("planId") ?? ""), hash = String(f.get("hash") ?? "");
    const s = locals.session!;
    let assertion: unknown;
    try { assertion = f.get("assertion") ? JSON.parse(String(f.get("assertion"))) : undefined; }
    catch { return fail(400, { planId: id, code: "bad_signature", message: "That passkey signature could not be read. Try again." }); }
    try {
      // The passkey signature over this plan, when it is a signed command (the core decides and verifies).
      // A recent step-up also travels: the core accepts it only for development sign-in, labelled as such.
      const r = await api({ ...s, stepUpAt: stepUpAt(cookies, s) }).commit(id, hash, assertion);
      return { planId: id, status: r.status === "committed" ? "committed" : "proposed", message: r.message ?? null };
    } catch (e) {
      if (e instanceof ApiError && e.code === "step_up_required") return fail(403, { planId: id, ...problem(e, "Sign with your passkey.") });
      return fail(409, { planId: id, ...problem(e, "Could not post.") });
    }
  },
  /** An open plan the books moved past: prepare it again as the books are now (the old plan is withdrawn). */
  refresh: async ({ request, locals }) => {
    const id = String((await request.formData()).get("planId") ?? "");
    try { await api(locals.session!).refreshPlan(id); return { planId: id, status: "discarded", message: "Prepared again on the books as they are now: approve the new plan." }; }
    catch (e) { return fail(409, { planId: id, ...problem(e, "Could not prepare it again.") }); }
  },
  discard: async ({ request, locals }) => {
    const f = await request.formData();
    const id = String(f.get("planId") ?? "");
    try { await api(locals.session!).discard(id, reasonFrom(f)); return { planId: id, status: "discarded" }; }
    catch (e) { return fail(409, { planId: id, ...problem(e, "Could not discard.") }); }
  },
};
