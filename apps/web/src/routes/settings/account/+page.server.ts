/**
 * Your account (ORG-07): every member's own recovery email, used to reset their passkey from the
 * sign-in page when they lose their device. Setting or removing it needs a fresh passkey step-up.
 */
import { error } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const m = members(locals.session!);
  const fail = (e: unknown) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); };
  const [me, recovery] = await Promise.all([m.me().catch(fail), m.recoveryEmail().catch(fail)]);
  return { me: { principal: me!.principal, displayName: me!.displayName, role: me!.role, passkeys: me!.passkeys ?? 0, tenant: locals.session!.tenant }, recovery: recovery! };
};
