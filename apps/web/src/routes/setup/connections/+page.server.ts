/**
 * ORG-12: setting up a new business, step 2 — the workspace's own connections (laksh, 15 November
 * 2026: "take the LLM Provider config while registering a new business"; "the Communication API for
 * OTP also need to be included in the business config").
 *
 * The same panels, endpoints, encryption, passkey step-up and audit trail as Settings → Admin
 * (ORG-08/09/11): nothing here is a second way to store a key. Every part is optional. Skipped, the
 * agent answers with its built-in rules, mail goes through the platform's service (when the operator
 * offers one) and no SMS codes are sent, until someone fills it in under Settings → Admin.
 */
import { error, redirect } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  if (!s.book) throw redirect(303, "/setup");
  const m = members(s);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); });
  if (!me.permissions.includes("settings.manage")) throw redirect(303, "/");
  const [integrations, recovery] = await Promise.all([m.integrations(), m.recoveryEmail().catch(() => null)]);
  return { integrations, recovery, name: s.name ?? me.displayName ?? "" };
};
