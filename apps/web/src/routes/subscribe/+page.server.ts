/**
 * Subscribe to Premium: what a Community workspace sees when it opens Premium work. Shows the price,
 * leads to checkout, and takes an enquiry from anyone who would rather be contacted.
 */
import { error, fail } from "@sveltejs/kit";
import { ENQUIRY_FEATURES, PREMIUM_ACTIONS, PREMIUM_PAGES } from "@kuber/contracts/edition";
import { ApiError, members } from "$lib/server/api";
import { isGuestSession } from "$lib/server/session";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";

export const load: PageServerLoad = async ({ locals, url }) => {
  const m = members(locals.session!);
  const [me, status] = await Promise.all([m.me(), m.subscriptionStatus()])
    .catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  const asked = url.searchParams.get("feature") ?? "";
  return {
    status,
    asked: ENQUIRY_FEATURES.includes(asked) ? asked : null,
    features: [...new Set(PREMIUM_PAGES.map((p) => p.feature)), ...PREMIUM_ACTIONS],
    enquiryFeatures: [...ENQUIRY_FEATURES],
    canPay: me.permissions.includes("settings.manage") && !isGuestSession(locals.session!),
  };
};

export const actions: Actions = {
  enquire: async ({ request, locals }) => {
    const f = await request.formData();
    const text = (k: string) => String(f.get(k) ?? "").trim();
    const values = { feature: text("feature"), name: text("name"), email: text("email"), message: text("message") };
    if (!f.get("consent")) return fail(400, { values, message: "Tick the box so that we may contact you." });
    try {
      await members(locals.session!).sendEnquiry({ ...values, message: values.message || undefined, consent: true });
      return { sent: true, values, message: "Thank you. We have your details and will contact you." };
    } catch (e) {
      return fail(e instanceof ApiError && e.status < 500 ? e.status : 502,
        { values, message: e instanceof ApiError ? (e.status === 400 ? "Check your name and email address." : e.message) : unreachable });
    }
  },
};
