/**
 * Download a workspace snapshot to this device (ORG-13): the .kbs file, a standard tar whose data only this workspace's
 * keys can open. Needs a fresh passkey step-up, confirmed in the browser just before the download starts.
 */
import { error } from "@sveltejs/kit";
import { ApiError, coreBytes } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ params, locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  if (!/^[0-9a-f-]{36}$/.test(params.id)) throw error(400, "Choose a snapshot.");
  try {
    const f = await coreBytes({ ...s, stepUpAt: stepUpAt(cookies, s) }, `/settings/snapshots/${params.id}/file`);
    return new Response(f.body, { headers: { "content-type": f.contentType, "content-disposition": f.disposition || "attachment",
      "x-content-sha256": f.sha256, "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw e;
  }
};
