/**
 * Step 2: the browser's passkey response goes to the core, which verifies it against the
 * challenge it issued and the credential it holds. Only then is a session issued.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { CEREMONY_COOKIE, decodeCeremony, newSessionId } from "$lib/server/session";
import { startSession } from "$lib/server/signin";
import { allowSignup } from "$lib/server/recovery-limit";
import { ANY_WORKSPACE, workspaceOfPasskey } from "@kuber/auth/workspace-id";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, cookies, url, getClientAddress }) => {
  const c = decodeCeremony(cookies.get(CEREMONY_COOKIE));
  cookies.delete(CEREMONY_COOKIE, { path: "/signin" });                 // one attempt per ceremony
  if (!c) throw error(400, "That sign-in took too long. Try again.");
  const b = (await request.json().catch(() => ({}))) as { response?: { response?: { clientDataJSON?: string; userHandle?: string } } };
  if (!b.response) throw error(400, "No passkey response.");
  // The response must answer this browser's ceremony, not one started elsewhere.
  try {
    const cd = JSON.parse(Buffer.from(String(b.response.response?.clientDataJSON ?? ""), "base64url").toString("utf8")) as { challenge?: string };
    if (cd.challenge !== c.challenge) throw new Error("challenge");
  } catch { throw error(400, "That passkey response does not belong to this sign-in."); }
  // ORG-14: the passkey says which workspace it is for; one made before that needs the workspace's name.
  const tenant = c.mode === "signin" && c.tenant === ANY_WORKSPACE ? workspaceOfPasskey(b.response.response?.userHandle) : c.tenant;
  if (!tenant) throw error(409, "This passkey is from an earlier version of Q-Kuber. Enter your workspace once and try again.");
  if (c.mode === "register" && !c.code && !allowSignup(getClientAddress())) throw error(429, "Too many new accounts from this network. Wait a few minutes and try again.");
  try {
    const sid = newSessionId();                                           // bound by the core to this passkey
    const id = identity(tenant, sid);
    const member = c.mode === "register" ? await id.register(c.name ?? "", b.response, c.code, c.email, c.signup) : await id.authenticate(b.response);
    return json({ redirect: await startSession(cookies, member, url.searchParams.get("next"), sid) });
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status === 401 ? 401 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
