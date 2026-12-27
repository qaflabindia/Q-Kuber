/**
 * Sign-in from a paired device (the Q-Kuber iOS app's Workspace tab). iOS lets an app's web view use
 * passkeys only for the app's associated domains, so the app's own device key proves who it is
 * instead: the app asks the core for a one-time code with a request its device key signed, then
 * loads this URL in its web view with that code. The core redeems the code once, for the member the
 * device is still paired to, and binds the new session to the device (revoking the device signs
 * the session out). JSON only: a cross-site form cannot post it, and the code itself is never in a URL.
 */
import { error, redirect } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { newSessionId } from "$lib/server/session";
import { startSession } from "$lib/server/signin";
import type { RequestHandler } from "./$types";

const TENANT = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const POST: RequestHandler = async ({ request, cookies }) => {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) throw error(415, "Send the sign-in code as JSON.");
  const b = (await request.json().catch(() => null)) as { tenant?: unknown; code?: unknown } | null;
  const tenant = typeof b?.tenant === "string" ? b.tenant : "", code = typeof b?.code === "string" ? b.code : "";
  if (!TENANT.test(tenant) || code.length < 16 || code.length > 128) throw error(400, "That sign-in request is incomplete.");
  let to: string;
  try {
    const sid = newSessionId();                                           // bound by the core to the device
    const member = await identity(tenant, sid).redeemDeviceHandoff(code);
    to = await startSession(cookies, member, null, sid);
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.status === 401 ? "That sign-in code has expired or was already used. Reload to try again." : e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
  throw redirect(303, to);
};
