/**
 * Step 1 of a passkey ceremony: ask the core for WebAuthn options (it issues the challenge),
 * remember the ceremony in a short-lived encrypted cookie, and hand the options to the browser.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, identity } from "$lib/server/api";
import { CEREMONY_COOKIE, ceremonyCookieOptions, encodeCeremony, slug } from "$lib/server/session";
import { ANY_WORKSPACE, newWorkspaceId } from "@kuber/auth/workspace-id";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, cookies }) => {
  const b = (await request.json().catch(() => ({}))) as { mode?: string; workspace?: string; name?: string; code?: string; email?: string; signup?: string };
  const mode = b.mode === "register" ? "register" : "signin";
  const named = slug(String(b.workspace ?? ""));
  let name = String(b.name ?? "").trim();
  const code = String(b.code ?? "").trim() || undefined;
  // ORG-14 email first: an opened sign-up link names the person and proves the address; what the browser says is ignored.
  const signup = mode === "register" && !code ? String(b.signup ?? "").trim() || undefined : undefined;
  if (signup) {
    try { name = (await identity(ANY_WORKSPACE).inspectSignup(signup)).name; }
    catch (e) {
      if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
      throw error(502, "Q-Kuber's ledger service isn't reachable.");
    }
  }
  // With an invitation or recovery code the name is optional: the code already names the person (ORG-07's reset link asks for none).
  if (mode === "register" && name.length < 2 && !code) throw error(400, "Enter your name.");
  // ORG-14: a new person gets a workspace of their own, whose id is made here and never taken from the request:
  // a workspace that exists is joined only with an invitation. Signing in needs no workspace: the passkey names it.
  const joining = mode === "register" && code !== undefined;
  if (joining && !named) throw error(400, "Enter the workspace you were invited to.");
  const email = mode === "register" && !joining && !signup ? String(b.email ?? "").trim() : undefined;
  if (email !== undefined && !email.includes("@")) throw error(400, "Enter your email address.");
  const tenant = mode === "signin" ? named || ANY_WORKSPACE : joining ? named : newWorkspaceId(name);
  try {
    const id = identity(tenant);
    const options = mode === "register" ? await id.registrationOptions(name, code, email, signup) : await id.authenticationOptions();
    cookies.set(CEREMONY_COOKIE, encodeCeremony({ mode, tenant, challenge: options.challenge, name, code, email, signup, issuedAt: Date.now() }), ceremonyCookieOptions);
    return json({ mode, options });
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
