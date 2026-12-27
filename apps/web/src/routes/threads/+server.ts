import { error, json } from "@sveltejs/kit";
import { api } from "$lib/server/api";
import type { RequestHandler } from "./$types";

/** AGT-36: the person's saved chat threads in this book, newest first, for the Threads panel's side chats. */
export const GET: RequestHandler = async ({ locals }) => {
  const s = locals.session!;
  const list = await api(s).conversations(s.book!).catch(() => error(503, "Could not load saved conversations."));
  return json([...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), { headers: { "cache-control": "no-store" } });
};
