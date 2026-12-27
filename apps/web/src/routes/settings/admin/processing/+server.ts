/**
 * TAGOF Domain 12: approve sending this workspace's book data to its own model provider, from the
 * Model provider panel (Settings → Admin, or the new-business setup step). The core records the
 * signed-in person as the approver, now, at the data location given (settings.manage).
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  const b = (await request.json().catch(() => ({}))) as { location?: string };
  const location = String(b.location ?? "").trim();
  if (!/^[a-z]{2}(-[a-z0-9]+){0,3}$/i.test(location)) throw error(400, "Enter a data location, e.g. “in”, “us”, or “ap-south-1”.");
  try { return json(await members(s).updateAdminSettings({ approveProcessing: { location } })); }
  catch (e) { if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message); throw e; }
};
