/**
 * ORG-14 email first: "create an account" sends a link to the address. The answer is the same whether
 * or not the address already has a workspace.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { allowSignupRequest } from "$lib/server/recovery-limit";
import { ANY_WORKSPACE } from "@kuber/auth/workspace-id";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
  const b = (await request.json().catch(() => ({}))) as { name?: string; email?: string };
  const name = String(b.name ?? "").trim(), email = String(b.email ?? "").trim();
  if (name.length < 2 || name.length > 80) throw error(400, "Enter your name.");
  if (!email.includes("@") || email.length > 320) throw error(400, "Enter your email address.");
  if (!allowSignupRequest(getClientAddress())) throw error(429, "Too many sign-up requests from this network. Wait a few minutes and try again.");
  try {
    return json(await identity(ANY_WORKSPACE).requestSignup(email, name), { status: 202 });
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
