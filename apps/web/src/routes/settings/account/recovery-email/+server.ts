/**
 * ORG-07: set or remove the signed-in member's recovery email. The browser confirms with a passkey
 * first (step-up); the core refuses without a fresh one, so a stolen session cannot point resets elsewhere.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  const b = (await request.json().catch(() => ({}))) as { action?: string; email?: string };
  const m = members({ ...s, stepUpAt: stepUpAt(cookies, s) });
  try {
    if (b.action === "remove") return json(await m.removeRecoveryEmail());
    const email = String(b.email ?? "").trim();
    if (!email) throw error(400, "Enter an email address.");
    return json(await m.setRecoveryEmail(email));
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 && e.status !== 503 ? 502 : e.status, e.message);
    throw e;
  }
};
