/** The retained original of a scanned document (design 13.10): shown beside its extracted fields in Review. */
import { error } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, params }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  try {
    const o = await api(s).documentOriginal(params.id);
    return new Response(Buffer.from(o.base64, "base64"), { headers: { "content-type": o.contentType, "cache-control": "private, max-age=3600" } });
  } catch (e) {
    throw error(e instanceof ApiError ? e.status : 502, e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.");
  }
};
