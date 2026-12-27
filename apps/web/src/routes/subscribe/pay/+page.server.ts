/** Checkout: the core prices and creates the order, Razorpay takes the payment, the core verifies it. */
import { error, fail, redirect } from "@sveltejs/kit";
import { BILLING_PERIODS, computeOrder, type BillingPeriod } from "@kuber/contracts/edition";
import { ApiError, members } from "$lib/server/api";
import { isGuestSession } from "$lib/server/session";
import type { Actions, PageServerLoad } from "./$types";

const unreachable = "Q-Kuber's ledger service isn't reachable.";
const problem = (e: unknown) => fail(e instanceof ApiError && e.status < 500 ? e.status : 502, { message: e instanceof ApiError ? e.message : unreachable });

export const load: PageServerLoad = async ({ locals, url }) => {
  const users = Number(url.searchParams.get("users")), period = url.searchParams.get("period") as BillingPeriod;
  if (!Number.isInteger(users) || users < 1 || users > 100_000 || !BILLING_PERIODS.includes(period) || isGuestSession(locals.session!)) throw redirect(303, "/subscribe");
  const status = await members(locals.session!).subscriptionStatus()
    .catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, unreachable); });
  if (!status.checkout) throw redirect(303, "/subscribe");
  return { users, period, price: computeOrder(users, period, status.usdToInr) };
};

export const actions: Actions = {
  order: async ({ request, locals }) => {
    const f = await request.formData();
    try { return { order: await members(locals.session!).createOrder(Number(f.get("users")), String(f.get("period")) as BillingPeriod) }; }
    catch (e) { return problem(e); }
  },
  verify: async ({ request, locals }) => {
    const f = await request.formData(), text = (k: string) => String(f.get(k) ?? "");
    try {
      return { paid: await members(locals.session!).verifyPayment({ razorpayOrderId: text("razorpayOrderId"), razorpayPaymentId: text("razorpayPaymentId"), razorpaySignature: text("razorpaySignature") }) };
    } catch (e) { return problem(e); }
  },
};
