import { error, json } from "@sveltejs/kit";
import { api, ApiError } from "$lib/server/api";
import type { RequestHandler } from "./$types";

/** AGT-36: one saved chat thread with its turns, to reopen it as a side chat. The core checks it is the person's own. */
export const GET: RequestHandler = async ({ locals, params }) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(params.id)) error(400, "Not a thread id.");
  const c = await api(locals.session!).conversation(params.id).catch((e: unknown) => {
    if (e instanceof ApiError && [403,404].includes(e.status)) return null;
    error(503, "Could not load this thread. Try again.");
  });
  if (!c || c.book !== locals.session!.book) error(404, "That thread is not available.");
  return json(c, { headers: { "cache-control": "no-store" } });
};
