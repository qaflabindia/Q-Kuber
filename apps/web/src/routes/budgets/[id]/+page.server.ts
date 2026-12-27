import { error } from "@sveltejs/kit";
import { ApiError, planningApi } from "$lib/server/api";
import { problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

/** One budget, forecast or scenario as a table: account by month for its whole year, beside a whole year of actuals. */
export const load: PageServerLoad = async ({ locals, params }) => {
  const s = locals.session!;
  try { return { table: await planningApi(s, s.book!).version(params.id) }; }
  catch (e) { if (e instanceof ApiError && e.status === 404) error(404, "No such version in this book"); throw e; }
};

export const actions: Actions = {
  submit: async ({ locals, params }) => {
    const s = locals.session!;
    try { await planningApi(s, s.book!).submit(params.id); return { done: "Submitted: it waits for approval by someone other than the person who prepared it." }; }
    catch (e) { return problem(e, "Could not submit the version."); }
  },
  withdraw: async ({ locals, params, request }) => {
    const s = locals.session!;
    const reason = String((await request.formData()).get("reason") ?? "").trim();
    if (reason.length < 3) return problem(new Error("Say why it is withdrawn."), "Say why it is withdrawn.");
    try { await planningApi(s, s.book!).withdraw(params.id, reason); return { done: "Withdrawn: it is a draft again. Change it and submit it again when it is right." }; }
    catch (e) { return problem(e, "Could not withdraw the version."); }
  },
};
