/**
 * A device-pairing code (Phase 3) for the signed-in person's OWN principal — never one an admin
 * issues naming someone else. Requires a fresh step-up the same way another passkey does (design
 * 16.4): a stolen session alone cannot bind a new persistent credential to the account.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { pairingQr } from "$lib/server/pairing-qr";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  try {
    const r = await members({ ...s, stepUpAt: stepUpAt(cookies, s) }).requestDevicePairingCode();
    return json({ ...r, qrSvg: await pairingQr(s.tenant, r.code) });
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw error(502, "Q-Kuber's ledger service isn't reachable.");
  }
};
