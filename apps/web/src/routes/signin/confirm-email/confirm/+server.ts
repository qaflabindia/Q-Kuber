/** ORG-07: open a recovery-email confirmation link (the code comes from the link's fragment, via the page). */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { slug } from "$lib/server/session";
import { allowRecoveryRequest } from "$lib/server/recovery-limit";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
  const b = (await request.json().catch(() => ({}))) as { workspace?: string; code?: string };
  const tenant = slug(String(b.workspace ?? "")), code = String(b.code ?? "").trim();
  if (!tenant || code.length < 16) throw error(400, "That confirmation link is incomplete. Open it again from the email.");
  if (!allowRecoveryRequest(getClientAddress())) throw error(429, "Too many attempts from this network. Wait a few minutes and try again.");
  try {
    return json(await identity(tenant).confirmRecoveryEmail(code));
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
