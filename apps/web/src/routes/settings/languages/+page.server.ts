/**
 * Interface languages: how much of the interface each language has, and seeding what is missing when it is needed. For the
 * person who runs this deployment; the core checks that on every call, because the words are shared by all workspaces.
 */
import { error, fail } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";
const failed = (e: unknown) => fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { message: e instanceof ApiError ? e.message : unreachable });

export const load: PageServerLoad = async ({ locals, depends }) => {
  depends("kuber:languages");
  return await members(locals.session!).languages().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
};

export const actions: Actions = {
  seed: async ({ request, locals }) => {
    const f = await request.formData();
    try { await members(locals.session!).seedLanguage(String(f.get("lang") ?? ""), f.get("check") === "on"); } catch (e) { return failed(e); }
    return { message: "" };
  },
  stop: async ({ locals }) => {
    try { await members(locals.session!).stopSeeding(); } catch (e) { return failed(e); }
    return { message: "" };
  },
};
