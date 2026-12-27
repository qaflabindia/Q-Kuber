import { fail, redirect } from "@sveltejs/kit";
import { ApiError, api, identity } from "$lib/server/api";
import { COOKIE, devSignInEnabled, guestWorkspaces, newSessionId, slug } from "$lib/server/session";
import { ANY_WORKSPACE } from "@kuber/auth/workspace-id";
import { startSession } from "$lib/server/signin";
import { forgetStepUp } from "$lib/server/stepup";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.session) throw redirect(303, "/");
  // ORG-14: with platform mail, creating an account starts with an emailed link. An unreachable core shows the
  // direct form; the core still refuses a direct sign-up when it wants the link.
  const signup = await identity(ANY_WORKSPACE).signupMode().catch(() => ({ emailFirst: false }));
  const guests = guestWorkspaces();
  const demo = guests.length ? await identity(ANY_WORKSPACE).demoContactMode().catch(() => ({ required: true })) : { required: false };
  return { devSignIn: devSignInEnabled(), guests, emailFirst: signup.emailFirst, demoContact: demo.required };
};

export const actions: Actions = {
  /**
   * DEVELOPMENT ONLY (KUBER_DEV_SIGNIN=true here and in the core): an owner by name, no passkey.
   * The core refuses it for a workspace that already has people.
   */
  dev: async ({ request, cookies, url }) => {
    if (!devSignInEnabled()) return fail(403, { message: "Development sign-in is disabled. Use a passkey.", name: "", workspace: "" });
    const f = await request.formData();
    const name = String(f.get("name") ?? "").trim();
    const workspace = slug(String(f.get("workspace") ?? "") || name);
    if (name.length < 2) return fail(400, { message: "Enter your name.", name, workspace });
    if (!workspace) return fail(400, { message: "Choose a workspace name.", name, workspace });
    let to: string;
    try {
      const sid = newSessionId();
      to = await startSession(cookies, await identity(workspace, sid).devSignIn(name), url.searchParams.get("next"), sid);
    } catch (e) {
      if (e instanceof ApiError) return fail(e.status, { message: e.message, name, workspace });
      return fail(502, { message: "Q-Kuber's ledger service isn't reachable. Is the core running on port 8080?", name, workspace });
    }
    throw redirect(303, to);
  },
  /** Demo organisations, step one: who is there. The core emails a code to prove the address. */
  demoCode: async ({ request }) => {
    const f = await request.formData();
    const field = (k: string) => String(f.get(k) ?? "").trim();
    const workspace = field("workspace"), details = { name: field("name"), email: field("email"), phone: field("phone"), organisation: field("organisation") };
    const again = (status: number, demoError: string) => fail(status, { demo: workspace, details, demoError, name: "", workspace: "" });
    if (!guestWorkspaces().some((w) => w.tenant === workspace)) return again(403, "That workspace is not open to guests.");
    if (details.name.length < 2) return again(400, "Enter your name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) return again(400, "Enter your email address.");
    if (!/^\+?\d{8,15}$/.test(details.phone.replace(/[\s().-]/g, ""))) return again(400, "Enter your mobile number, 8 to 15 digits, with the country code.");
    if (f.get("consent") !== "yes") return again(400, "Tick the box so we may keep these details and contact you.");
    try {
      const sent = await identity(workspace).requestDemoCode(details);
      return { demo: workspace, contact: sent.contact, email: details.email, phone: details.phone, byEmail: sent.email, byWhatsapp: sent.whatsapp };
    } catch (e) {
      return again(e instanceof ApiError ? e.status : 502, e instanceof ApiError ? e.message : "We could not send the code just now. Try again in a moment.");
    }
  },
  /** Demo guest: the shared guest Superuser of a listed demo workspace, no passkey (KUBER_GUEST_WORKSPACES on both tiers). */
  guest: async ({ request, cookies }) => {
    const f = await request.formData();
    const workspace = String(f.get("workspace") ?? ""), contact = String(f.get("contact") ?? ""), code = String(f.get("code") ?? "").replace(/\s/g, ""), email = String(f.get("email") ?? ""), phone = String(f.get("phone") ?? ""), byEmail = f.get("by_email") === "1", byWhatsapp = f.get("by_whatsapp") === "1";
    const again = (status: number, guestMessage: string) => fail(status, { guestMessage, name: "", workspace: "", ...(contact ? { demo: workspace, contact, email, phone, byEmail, byWhatsapp } : {}) });
    if (!guestWorkspaces().some((w) => w.tenant === workspace)) return again(403, "That workspace is not open to guests.");
    let to: string;
    try {
      const sid = newSessionId();
      to = await startSession(cookies, await identity(workspace, sid).guestSignIn(contact, code), null, sid);
    } catch (e) {
      if (e instanceof ApiError) return again(e.status, e.message);
      return again(502, "Q-Kuber's ledger service isn't reachable right now. Try again in a moment.");
    }
    throw redirect(303, to);
  },
  signout: async ({ cookies, locals }) => {
    // Revoke the session in the core first, so the cookie is worthless even if it was copied.
    // Sign-out still completes locally when the core cannot be reached.
    if (locals.session) await api(locals.session).signOut().catch(() => undefined);
    cookies.delete(COOKIE, { path: "/" });
    forgetStepUp(cookies);
    throw redirect(303, "/signin");
  },
};
