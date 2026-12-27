/**
 * The workspace's key store (Settings → Admin → Keys): add, replace or remove a named key. Changes
 * are confirmed with a passkey in the browser first (step-up); the core refuses without a fresh one.
 * No response ever carries a stored value.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  const b = (await request.json().catch(() => ({}))) as { action?: string; name?: string; value?: string; expectedVersion?: number };
  const name = typeof b.name === "string" ? b.name.trim().toUpperCase() : "";
  if (!name) throw error(400, "Name the key.");
  const m = members({ ...s, stepUpAt: stepUpAt(cookies, s) });
  const version = typeof b.expectedVersion === "number" ? b.expectedVersion : undefined;
  try {
    if (b.action === "save") return json(await m.setStoredKey(name, String(b.value ?? ""), version));
    if (b.action === "remove") return json(await m.removeStoredKey(name, version));
    throw error(400, "Unknown action.");
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw e;
  }
};
