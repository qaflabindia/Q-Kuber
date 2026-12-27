/**
 * ORG-08/09, the OTP service and the mailbox connector: save, remove or check the workspace's own model
 * provider, message service, OTP service and approved mailbox (and read the mailbox now). Saving
 * and removing are confirmed with a passkey in the browser first (step-up); the core refuses without
 * a fresh one, so a stolen session cannot point the workspace's data or reset links at another service.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  const b = (await request.json().catch(() => ({}))) as { action?: string; kind?: string; settings?: unknown; expectedVersion?: number; to?: string; mobile?: string; code?: string };
  if (b.kind !== "llm" && b.kind !== "mail" && b.kind !== "mailbox" && b.kind !== "otp") throw error(400, "Say which setting: llm, mail, mailbox or otp.");
  const m = members({ ...s, stepUpAt: stepUpAt(cookies, s) });
  const version = typeof b.expectedVersion === "number" ? b.expectedVersion : undefined;
  try {
    if (b.action === "save") return json(await m.setIntegration(b.kind, b.settings, version));
    if (b.action === "remove") return json(await m.removeIntegration(b.kind, version));
    if (b.action === "run" && b.kind === "mailbox") return json(await m.runMailbox());
    if (b.kind === "otp" && b.action === "test") return json(await m.testOtp(String(b.mobile ?? "")));
    if (b.kind === "otp" && b.action === "verify") return json(await m.verifyOtp(String(b.mobile ?? ""), String(b.code ?? "")));
    if (b.action === "test" && b.kind !== "otp") return json(await m.testIntegration(b.kind, typeof b.to === "string" && b.to.trim() ? b.to.trim() : undefined));
    throw error(400, "Unknown action.");
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 && e.status !== 503 ? 502 : e.status, e.message);
    throw e;
  }
};

/** The current view (after a check, to show its recorded outcome). */
export const GET: RequestHandler = async ({ locals }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  try { return json(await members(s).integrations()); }
  catch (e) { if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message); throw e; }
};
