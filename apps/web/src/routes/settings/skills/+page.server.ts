import { error, fail } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

/** The catalogue view a URL describes; every filter lives in the query string so a view can be bookmarked or shared. */
const FILTERS = ["q", "group", "collection", "mode", "sort"] as const;
export const load: PageServerLoad = async ({ locals, url }) => {
  const client = members(locals.session!);
  const me = await client.me();
  if (!me.permissions.includes("settings.manage")) throw error(403, "Your role cannot manage agent skills.");
  const view = Object.fromEntries(FILTERS.map((k) => [k, (url.searchParams.get(k) ?? "").slice(0, 200)])) as Record<(typeof FILTERS)[number], string>;
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
  const query = new URLSearchParams({ ...Object.fromEntries(Object.entries(view).filter(([, v]) => v)), offset: String(offset), limit: "50" });
  return { catalogue: await client.skills(`?${query}`), view, q: view.q };
};
const problem = (e: unknown) => fail(e instanceof ApiError ? e.status : 502, { message: e instanceof ApiError ? e.message : "The skill settings could not be saved." });
export const actions: Actions = {
  mode: async ({ locals, request }) => {
    const form = await request.formData();
    try {
      await members(locals.session!).setSkillMode(String(form.get("id")), { mode: String(form.get("mode")), digest: String(form.get("digest")), revision: Number(form.get("revision")) });
      return { message: `${String(form.get("title") || "Skill")} set to ${String(form.get("mode")).replace(/^./, (c) => c.toUpperCase())}.`, ok: true };
    } catch (e) { return problem(e); }
  },
  decide: async ({ locals, request }) => {
    const form = await request.formData(), decision = form.get("decision");
    if (decision !== "approve" && decision !== "deny") return fail(400, { message: "Choose Approve or Deny." });
    try { await members(locals.session!).decideSkillUse(String(form.get("id")), decision === "approve"); return { message: "Request decision saved.", ok: true }; }
    catch (e) { return problem(e); }
  },
};
