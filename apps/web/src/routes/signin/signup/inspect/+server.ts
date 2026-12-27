/** ORG-14 email first: the name and address an opened sign-up link stands for. The code arrives in the body, never in a URL. */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { ANY_WORKSPACE } from "@kuber/auth/workspace-id";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request }) => {
  const b = (await request.json().catch(() => ({}))) as { code?: string };
  const code = String(b.code ?? "").trim();
  if (code.length < 16 || code.length > 128) throw error(400, "This link is incomplete.");
  try {
    return json(await identity(ANY_WORKSPACE).inspectSignup(code));
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
