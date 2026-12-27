/** FDE workbench (AGT-22): the released patch of a change, passed through from the core with its digest. */
import { error } from "@sveltejs/kit";
import { coreFile } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, params }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  if (!/^[0-9a-f-]{36}$/.test(params.id)) throw error(404, "Change not found");
  const f = await coreFile(s, `/agent-changes/${params.id}/patch`);
  return new Response(f.body, { headers: { "content-type": f.contentType, "content-disposition": f.disposition } });
};
