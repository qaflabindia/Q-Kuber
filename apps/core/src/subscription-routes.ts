/**
 * Subscribe to Premium (after LENS's Razorpay flow): the server prices and creates the order, checks
 * the payment signature, and only then writes the workspace's Premium licence. Also the enquiry a
 * person sends when they want us to contact them.
 *
 *   GET  /edition                        community or premium, and whether this server enforces it
 *   GET  /subscription/status            price tiers, seats in use, whether checkout is configured
 *   POST /subscription/create-order      { users, period }
 *   POST /subscription/verify-payment    { razorpayOrderId, razorpayPaymentId, razorpaySignature }
 *   POST /subscription/enquiry           { feature, name, email, message?, consent: true }
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { BILLING_PERIODS, ENQUIRY_FEATURES, MAX_ORDER_USERS, PREMIUM_PLAN, PRICING_TIERS, computeOrder, premiumActive, type BillingPeriod, type Edition } from "@kuber/contracts";
import { IdentityError } from "@kuber/identity";
import type { Cell } from "./cell.ts";
import { composeMail, type Mailer } from "./mailer.ts";

export interface PaymentOrder { id: string; amount: number; currency: string; notes: Record<string, unknown> }
export interface PaymentGateway {
  keyId: string;
  createOrder(i: { amount: number; receipt: string; notes: Record<string, string> }): Promise<PaymentOrder>;
  fetchOrder(id: string): Promise<PaymentOrder>;
  signatureValid(orderId: string, paymentId: string, signature: string): boolean;
}

/** Razorpay over its REST API. Null without both keys: checkout is then off and only enquiries work. */
export function razorpayFromEnv(env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): PaymentGateway | null {
  const keyId = env.RAZORPAY_KEY_ID?.trim(), secret = env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !secret) return null;
  const call = async (path: string, body?: unknown): Promise<PaymentOrder> => {
    let res: Response;
    try {
      res = await fetcher(`https://api.razorpay.com/v1${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: `Basic ${Buffer.from(`${keyId}:${secret}`).toString("base64")}`, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
      });
    } catch { throw new IdentityError("payment_unavailable", "The payment service could not be reached. Try again.", 502); }
    if (!res.ok) {
      console.error(JSON.stringify({ msg: "razorpay request failed", path: path.split("/")[1], status: res.status }));
      throw new IdentityError("payment_unavailable", "The payment service refused the request. Try again, or contact us.", 502);
    }
    const o = (await res.json()) as PaymentOrder;
    return { id: o.id, amount: Number(o.amount), currency: o.currency, notes: (o.notes ?? {}) as Record<string, unknown> };
  };
  return {
    keyId,
    createOrder: (i) => call("/orders", { amount: i.amount, currency: "INR", receipt: i.receipt, notes: i.notes }),
    fetchOrder: (id) => call(`/orders/${encodeURIComponent(id)}`),
    signatureValid: (orderId, paymentId, signature) => {
      const expected = Buffer.from(createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex"));
      const given = Buffer.from(signature);
      return given.length === expected.length && timingSafeEqual(given, expected);
    },
  };
}

const RENEWAL_DAYS = 7;
export const SALES_ADDRESS = "crew@qkuber.com";

/** The last day of a period that starts on `from` (YYYY-MM-DD). */
export function periodEnd(from: string, period: BillingPeriod): string {
  const d = new Date(`${from}T00:00:00Z`), day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + (period === "ANNUAL" ? 12 : 1));
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString().slice(0, 10);
}

type Who = (req: FastifyRequest, action: "self" | "settings.manage", scope?: { allBooks?: boolean }) => Promise<{ tenant: string; principal: string }>;
export interface SubscriptionDeps {
  who: Who;
  today: () => string;
  enforced: boolean;
  gateway: PaymentGateway | null;
  usdToInr: number;
  salesMailer: Mailer | null;
}

export function registerSubscriptionRoutes(app: FastifyInstance, cell: Cell, d: SubscriptionDeps) {
  type P = { Params: { tenant: string } };
  const base = "/v1/tenants/:tenant";
  const edition = async (tenant: string): Promise<Edition> => {
    const l = await cell.identity.licence(tenant);
    return { edition: premiumActive(l, d.today()) ? "premium" : "community", enforced: d.enforced, validUntil: l.validUntil };
  };

  app.get<P>(`${base}/edition`, async (req) => edition((await d.who(req, "self")).tenant));

  app.get<P>(`${base}/subscription/status`, async (req) => {
    const { tenant } = await d.who(req, "self");
    const l = await cell.identity.licence(tenant);
    return { ...(await edition(tenant)), seatsInUse: l.used, seats: l.seats, tiers: PRICING_TIERS, usdToInr: d.usdToInr, checkout: !!d.gateway };
  });

  // One licence write at a time per workspace, so two copies of a payment cannot both extend it (one core process).
  const busy = new Map<string, Promise<unknown>>();
  const once = <T>(tenant: string, work: () => Promise<T>): Promise<T> => {
    const next = (busy.get(tenant) ?? Promise.resolve()).catch(() => undefined).then(work);
    busy.set(tenant, next);
    return next.finally(() => { if (busy.get(tenant) === next) busy.delete(tenant); });
  };

  const gateway = () => {
    if (!d.gateway) throw new IdentityError("checkout_off", "Online payment is not set up on this server. Send an enquiry and we will contact you.", 503);
    return d.gateway;
  };

  app.post<P>(`${base}/subscription/create-order`, async (req) => {
    const { tenant } = await d.who(req, "settings.manage", { allBooks: true });
    const b = z.object({ users: z.number().int().min(1).max(MAX_ORDER_USERS), period: z.enum(BILLING_PERIODS as [BillingPeriod, ...BillingPeriod[]]) }).strict().parse(req.body);
    const l = await cell.identity.licence(tenant);
    if (b.users < l.used) throw new IdentityError("too_few_users", `This workspace has ${l.used} people in it: subscribe for at least that many.`, 422);
    if (premiumActive(l, d.today()) && l.validUntil === null) throw new IdentityError("already_premium", "This workspace already has Premium with no end date.", 409);
    const price = computeOrder(b.users, b.period, d.usdToInr);
    const order = await gateway().createOrder({ amount: price.totalPaise, receipt: `qk-${Date.now().toString(36)}`, notes: { tenant, users: String(b.users), period: b.period } });
    return { orderId: order.id, amount: order.amount, currency: order.currency, keyId: gateway().keyId, price };
  });

  app.post<P>(`${base}/subscription/verify-payment`, async (req) => {
    const { tenant } = await d.who(req, "settings.manage", { allBooks: true });
    const b = z.object({ razorpayOrderId: z.string().regex(/^order_[A-Za-z0-9]{1,64}$/), razorpayPaymentId: z.string().regex(/^pay_[A-Za-z0-9]{1,64}$/),
      razorpaySignature: z.string().min(1).max(200) }).strict().parse(req.body);
    const g = gateway();
    if (!g.signatureValid(b.razorpayOrderId, b.razorpayPaymentId, b.razorpaySignature))
      throw new IdentityError("payment_not_verified", "The payment could not be verified. If you were charged, contact us.", 400);
    const order = await g.fetchOrder(b.razorpayOrderId);
    // The order this server created says whose it is and what was bought: nothing is taken from the browser.
    if (order.notes.tenant !== tenant) throw new IdentityError("other_workspace", "That payment belongs to another workspace.", 403);
    const users = Number(order.notes.users), period = order.notes.period as BillingPeriod;
    if (!Number.isInteger(users) || users < 1 || !BILLING_PERIODS.includes(period)) throw new IdentityError("bad_order", "That order cannot be applied. Contact us.", 422);
    // An order is applied once, however often it is sent: the licence history carries its id.
    await once(tenant, async () => {
      const mark = `order ${order.id},`;
      if ((await cell.identity.licenceHistory(tenant)).some((h) => h.reason?.includes(mark))) return;
      const l = await cell.identity.licence(tenant), today = d.today();
      const from = premiumActive(l, today) && l.validUntil && l.validUntil > today ? l.validUntil : today;
      await cell.identity.setLicence(tenant, "system:subscription", { seats: users, plan: PREMIUM_PLAN, validUntil: periodEnd(from, period), graceDays: RENEWAL_DAYS, features: ["valuation", "quantum"] },
        { reason: `paid ${order.currency} ${(order.amount / 100).toFixed(2)}, ${mark} payment ${b.razorpayPaymentId}, ${period.toLowerCase()}` });
    });
    return edition(tenant);
  });

  app.post<P>(`${base}/subscription/enquiry`, async (req, reply) => {
    const { tenant, principal } = await d.who(req, "self");
    const b = z.object({ feature: z.string().refine((f) => ENQUIRY_FEATURES.includes(f), "choose a listed feature"), name: z.string().trim().min(2).max(80),
      email: z.string().trim().email().max(254), message: z.string().trim().max(1000).optional(), consent: z.literal(true) }).strict().parse(req.body);
    if (/[\r\n]/.test(b.name)) throw new IdentityError("bad_name", "enter your name");
    await cell.identity.recordPremiumEnquiry(tenant, principal, b);
    // Kept first: a mail failure never loses the lead (identity-cli enquiries lists them).
    if (d.salesMailer) void d.salesMailer.send(composeMail(SALES_ADDRESS, `Q-Kuber Premium enquiry: ${b.feature}`,
      [`${b.name} <${b.email}> asked to be contacted about ${b.feature}.`, `Workspace: ${tenant}`, ...(b.message ? [b.message] : [])]))
      .catch((e) => console.error(JSON.stringify({ msg: "premium enquiry mail failed", tenant, error: e instanceof Error ? e.message : String(e) })));
    return reply.code(201).send({ received: true });
  });
}
