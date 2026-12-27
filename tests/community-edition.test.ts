/** Community and Premium editions (ORG-14): the server's paywall, subscription payment and enquiries. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer, type Cell } from "@kuber/core";
import { computeOrder, premiumActive, premiumPage } from "@kuber/contracts/edition";
import { PERSONAL_ROUTES, personalRoute, premiumRequest, upgradeReply } from "../apps/core/src/community.ts";
import { parseGrants } from "../apps/core/src/mcp.ts";
import { periodEnd, razorpayFromEnv, type PaymentGateway, type PaymentOrder } from "../apps/core/src/subscription-routes.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const TODAY = "2026-11-14";

describe("edition rules", () => {
  const base = { source: "operator" as const, plan: "Premium", validUntil: "2026-12-01", graceDays: 0 };
  it("premium needs a provider, key or payment licence of plan Premium that is in date", () => {
    expect(premiumActive(base, TODAY)).toBe(true);
    expect(premiumActive({ ...base, plan: " premium " }, TODAY)).toBe(true);
    expect(premiumActive({ ...base, source: null }, TODAY)).toBe(false);
    expect(premiumActive({ ...base, plan: "standard" }, TODAY)).toBe(false);
    expect(premiumActive({ ...base, validUntil: "2026-11-13" }, TODAY)).toBe(false);
    expect(premiumActive({ ...base, validUntil: "2026-11-13", graceDays: 7 }, TODAY)).toBe(true);
    expect(premiumActive({ ...base, validUntil: null }, TODAY)).toBe(true);
  });
  it("prices by volume tier, a year as ten months", () => {
    expect(computeOrder(10, "ANNUAL", 83)).toMatchObject({ months: 10, centsPerUser: 500, totalUsdCents: 50_000, totalPaise: 4_150_000 });
    expect(computeOrder(51, "MONTHLY", 83)).toMatchObject({ months: 1, centsPerUser: 400, totalUsdCents: 20_400 });
  });
  it("a period ends on the same day, or the month's last", () => {
    expect(periodEnd("2026-01-31", "MONTHLY")).toBe("2026-02-28");
    expect(periodEnd("2026-11-14", "ANNUAL")).toBe("2027-11-14");
  });
  it("marks Premium pages and leaves a person's own pages free", () => {
    for (const p of ["/cfo", "/reports/writer", "/settings/authority", "/budgets/abc", "/bank"]) expect(premiumPage(p), p).not.toBeNull();
    for (const p of ["/", "/record", "/accounts", "/ledger", "/journals", "/reports", "/reports/cash-flow", "/reports/fund-flow", "/loans", "/investments", "/statements", "/inbox", "/settings", "/settings/licence", "/settings/organisation", "/settings/members", "/settings/account", "/setup", "/subscribe", "/help"])
      expect(premiumPage(p), p).toBeNull();
  });
  it("is closed by default, and a person may ask the assistant anything except development work", () => {
    const at = (route: string, body?: unknown, method = "POST") => personalRoute(method, `/v1/tenants/:tenant${route}`, {}, body);
    expect(at("/books/:book/budgets", undefined, "GET")).toBe(false);
    expect(at("/members/invitations")).toBe(false);
    expect(at("/me/recovery-email", { email: "a@example.com" }, "PUT")).toBe(true);
    expect(at("/books/:book/copilot", { text: "show my dashboard" })).toBe(true);
    expect(at("/books/:book/copilot", { text: "what did I spend on fuel last year?" })).toBe(true);
    expect(at("/books/:book/copilot", { text: "change the code", mode: "administration" })).toBe(false);
  });
  it("sends Premium requests in a free workspace to the subscription page, and answers ordinary personal finance", () => {
    for (const t of ["show my dashboard", "how much did I spend on rent", "what is my cash position", "compare this year's expenses with last year"]) expect(premiumRequest(t), t).toBeNull();
    for (const [t, f] of [["plan my payment run", "Payments and payables"], ["run a quantum optimisation", "Quantum"], ["prepare a board pack", "CFO and reports"],
      ["file my GST return", "Tax, payroll and compliance"], ["invite my accountant", "Adding people to a workspace"], ["run it as a task in the background", "The whole Premium product"]] as const)
      expect(premiumRequest(t), t).toBe(f);
    expect(upgradeReply("Quantum").upgrade.subscribe).toBe("/subscribe?feature=Quantum");
  });
  it("lets a person or a household open their own books, and no business", () => {
    const post = (route: string, body: unknown) => personalRoute("POST", `/v1/tenants/:tenant${route}`, {}, body);
    for (const entityType of ["individual", "household"]) {
      expect(post("/books", { bookId: "main", entityType })).toBe(true);
      expect(post("/books/:book/entity-type", { entityType })).toBe(true);
      expect(personalRoute("PUT", "/v1/tenants/:tenant/organisation", {}, { profile: { identity: { orgType: entityType }, modules: [] } })).toBe(true);
    }
    expect(post("/books", { bookId: "main", entityType: "company" })).toBe(false);
  });
  it("lets a free user read and comment on the public blog, not write articles or moderate", () => {
    const at = (method: string, route: string, body?: unknown) => personalRoute(method, `/v1/tenants/:tenant${route}`, {}, body);
    for (const route of ["/blog", "/blog/published", "/blog/published/:id/banner", "/blog/sitemap"]) expect(at("GET", route), route).toBe(true);
    expect(at("POST", "/blog", { parentId: "0b0c7d0e-0000-4000-8000-000000000000", body: "Useful, thank you." })).toBe(true);
    expect(at("POST", "/blog", { title: "An article", body: "Text" })).toBe(false);
    for (const route of ["/blog/moderate", "/blog/feature"]) expect(at("POST", route, {}), route).toBe(false);
    expect(at("PUT", "/blog/authors", {})).toBe(false);
  });
  it("lets a free user run the same-firm check at setup", () => {
    expect(personalRoute("POST", "/v1/tenants/:tenant/me/same-firm", {}, { legalName: "Sharma Household" })).toBe(true);
  });
  it("has no checkout without both Razorpay keys, and checks the signature", () => {
    expect(razorpayFromEnv({ RAZORPAY_KEY_ID: "rzp_test_x" })).toBeNull();
    const g = razorpayFromEnv({ RAZORPAY_KEY_ID: "rzp_test_x", RAZORPAY_KEY_SECRET: "test-secret" })!;
    expect(g.signatureValid("order_1", "pay_1", "0".repeat(64))).toBe(false);
    expect(g.signatureValid("order_1", "pay_1", "short")).toBe(false);
  });
});

const orders = new Map<string, PaymentOrder>();
const fake: PaymentGateway = {
  keyId: "rzp_test_fake",
  createOrder: async (i) => { const o = { id: `order_${orders.size + 1}`, amount: i.amount, currency: "INR", notes: i.notes }; orders.set(o.id, o); return o; },
  fetchOrder: async (id) => orders.get(id)!,
  signatureValid: (o, p, s) => s === `ok:${o}:${p}`,
};

let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, open: FastifyInstance, send: ReturnType<typeof signedInject>;
const T = "community-test", OTHER = "other-test", ME = "superuser:asha";
const call = (method: "GET" | "POST", path: string, payload?: unknown, tenant = T, principal = ME) =>
  send({ method, url: `/v1/tenants/${tenant}${path}`, tenant, principal, ...(payload === undefined ? {} : { payload }) });

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: TODAY }));
  app = buildServer(cell, { clock: () => TODAY, auth: { secret: CORE_AUTH_SECRET }, community: true, payments: fake, rateLimits: false });
  open = buildServer(cell, { clock: () => TODAY, auth: { secret: CORE_AUTH_SECRET }, community: false, rateLimits: false });
  send = signedInject(app);
  await enrol(cell, T, [ME, "staff:ravi"]);
  await enrol(cell, OTHER, [ME]);
  await app.ready();
}, 120_000);
afterAll(async () => { await app.close(); await open.close(); await stop(); });

describe("the server paywall", () => {
  it("every free route is a real route (a typo would paywall a free page)", () => {
    const exists = (url: string, methods: ("GET" | "POST" | "PUT" | "DELETE")[]) => methods.some((method) => app.hasRoute({ method, url }));
    const missing = [
      ...PERSONAL_ROUTES.reads.filter((p) => !exists(`/v1/tenants/:tenant${p}`, ["GET"])),
      ...PERSONAL_ROUTES.bookReads.filter((p) => !exists(`/v1/tenants/:tenant/books/:book/${p}`, ["GET"])),
      ...PERSONAL_ROUTES.writes.filter((p) => !exists(`/v1/tenants/:tenant${p}`, ["POST"])),
      ...PERSONAL_ROUTES.bookWrites.filter((p) => !exists(`/v1/tenants/:tenant/books/:book/${p}`, ["POST", "PUT"])),
      ...PERSONAL_ROUTES.bookDeletes.filter((p) => !exists(`/v1/tenants/:tenant/books/:book/${p}`, ["DELETE"])),
    ];
    expect(missing.join(" ")).toBe("");
  });

  it("a Community workspace reads its own books and is refused Premium work", async () => {
    expect((await call("GET", "/me")).statusCode).toBe(200);
    expect((await call("GET", "/edition")).json()).toMatchObject({ edition: "community", enforced: true });
    for (const r of [await call("POST", "/members/invitations", { role: "staff", displayName: "New Hire" }), await call("POST", "/books/main/copilot", { text: "prepare the GST return", mode: "administration" })]) {
      expect(r.statusCode).toBe(402);
      expect(r.json()).toMatchObject({ error: "premium_required", subscribe: "/subscribe" });
    }
  });

  it("the free pages' data and actions pass the paywall", () => {
    const b = "/v1/tenants/:tenant/books/:book";
    for (const [method, route] of [["GET", `${b}/statements`], ["GET", `${b}/metrics`], ["GET", `${b}/framework`], ["GET", `${b}/inbox`], ["GET", "/v1/tenants/:tenant/parties"],
      ["GET", `${b}/centres`], ["POST", `${b}/accounts`], ["POST", `${b}/journals/:id/edit`], ["DELETE", `${b}/journal-views/:view`], ["POST", `${b}/investments/prices`]] as const)
      expect(personalRoute(method, route, {}, {}), `${method} ${route}`).toBe(true);
    for (const [method, route] of [["GET", `${b}/report-writer/:kind/export`], ["POST", `${b}/report-writer/export`], ["GET", `${b}/report-runs`], ["POST", `${b}/centres`], ["POST", `${b}/journals`]] as const)
      expect(personalRoute(method, route, {}, {}), `${method} ${route}`).toBe(false);
  });

  it("refuses an MCP token of a Community workspace", async () => {
    const mcp = buildServer(cell, { clock: () => TODAY, auth: { secret: CORE_AUTH_SECRET }, community: true, rateLimits: false,
      mcpGrants: parseGrants(JSON.stringify({ "0123456789abcdef0123456789abcdef": { tenant: T, book: "main", principal: "agent:claude" } })) });
    const r = await mcp.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer 0123456789abcdef0123456789abcdef" }, payload: {} });
    expect(r.statusCode).toBe(402);
    await mcp.close();
  });

  it("does nothing where editions are not enforced", async () => {
    const r = await signedInject(open)({ method: "GET", url: `/v1/tenants/${T}/books/main/budgets`, tenant: T, principal: ME });
    expect(r.statusCode).not.toBe(402);
  });

  it("takes a consented enquiry and keeps it", async () => {
    const e = { feature: "CFO briefing", name: "Asha Rao", email: "asha@example.com" };
    expect((await call("POST", "/subscription/enquiry", { ...e, consent: false })).statusCode).toBe(400);
    expect((await call("POST", "/subscription/enquiry", { ...e, feature: "Anything", consent: true })).statusCode).toBe(400);
    expect((await call("POST", "/subscription/enquiry", { ...e, consent: true })).statusCode).toBe(201);
    expect(await cell.identity.premiumEnquiries(T)).toMatchObject([{ ...e, by: ME }]);
  });
});

describe("subscribing", () => {
  it("only an administrator orders, for at least the people in the workspace", async () => {
    expect((await call("POST", "/subscription/create-order", { users: 2, period: "ANNUAL" }, T, "staff:ravi")).statusCode).toBe(403);
    expect((await call("POST", "/subscription/create-order", { users: 1, period: "ANNUAL" })).json()).toMatchObject({ error: "too_few_users" });
  });

  it("unlocks only after a verified payment for this workspace's order, applied once", async () => {
    const order = (await call("POST", "/subscription/create-order", { users: 2, period: "ANNUAL" })).json();
    expect(order).toMatchObject({ amount: 830_000, keyId: "rzp_test_fake" });
    const paid = { razorpayOrderId: order.orderId, razorpayPaymentId: "pay_1", razorpaySignature: `ok:${order.orderId}:pay_1` };
    expect((await call("POST", "/subscription/verify-payment", { ...paid, razorpaySignature: "forged" })).json()).toMatchObject({ error: "payment_not_verified" });
    expect((await call("POST", "/subscription/verify-payment", paid, OTHER)).statusCode).toBe(403);
    expect((await call("GET", "/books/main/budgets")).statusCode).toBe(402);

    const both = await Promise.all([call("POST", "/subscription/verify-payment", paid), call("POST", "/subscription/verify-payment", paid)]);
    for (const r of both) expect(r.json()).toMatchObject({ edition: "premium", validUntil: "2027-11-14" });
    expect((await call("POST", "/subscription/verify-payment", paid)).json()).toMatchObject({ validUntil: "2027-11-14" });
    expect(await cell.identity.licenceHistory(T)).toHaveLength(1);
    expect(await cell.identity.licence(T)).toMatchObject({ seats: 2, plan: "Premium", source: "operator" });
    expect((await call("GET", "/books/main/budgets")).statusCode).not.toBe(402);
  });

  it("a renewal starts where the paid period ends", async () => {
    const order = (await call("POST", "/subscription/create-order", { users: 2, period: "MONTHLY" })).json();
    const r = await call("POST", "/subscription/verify-payment", { razorpayOrderId: order.orderId, razorpayPaymentId: "pay_2", razorpaySignature: `ok:${order.orderId}:pay_2` });
    expect(r.json()).toMatchObject({ validUntil: "2027-12-14" });
  });
});
