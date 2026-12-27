/**
 * ORG-07: "Lost your passkey?" on the sign-in page. Asks the core for a reset link; the answer is
 * the same whether or not the address belongs to anyone in the workspace.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { slug } from "$lib/server/session";
import { allowRecoveryRequest } from "$lib/server/recovery-limit";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
  const b = (await request.json().catch(() => ({}))) as { workspace?: string; email?: string };
  const tenant = slug(String(b.workspace ?? "")), email = String(b.email ?? "").trim();
  if (!tenant) throw error(400, "Enter your workspace.");
  if (!email.includes("@") || email.length > 320) throw error(400, "Enter the email address you set for account recovery.");
  if (!allowRecoveryRequest(getClientAddress())) throw error(429, "Too many reset requests from this network. Wait a few minutes and try again.");
  try {
    return json(await identity(tenant).requestRecovery(email));
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 && e.status !== 503 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
