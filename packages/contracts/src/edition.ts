/**
 * Community and Premium editions (ORG-14 licensing). Community is the same application with
 * Premium work behind a paywall; the server decides, so a changed copy of the interface unlocks
 * nothing. Pricing and the subscribe flow follow LENS (per user, volume tiers, a year billed as
 * ten months).
 */
import type { Licence } from "./organisation.ts";

export const PREMIUM_PLAN = "Premium";
export const SUBSCRIBE_PATH = "/subscribe";
export const PAYWALL = { error: "premium_required", message: "Subscribe to Q-Kuber Premium to continue.", subscribe: SUBSCRIBE_PATH } as const;

/** Premium: a licence of plan Premium, set by the provider, a signed key or a verified payment, still in date. */
export function premiumActive(licence: Pick<Licence, "source" | "plan" | "validUntil" | "graceDays">, today = new Date().toISOString().slice(0, 10)): boolean {
  if (licence.source !== "operator" && licence.source !== "key") return false;
  if (licence.plan?.trim().toLowerCase() !== PREMIUM_PLAN.toLowerCase()) return false;
  if (licence.validUntil === null) return true;
  const end = new Date(`${licence.validUntil}T00:00:00Z`);
  if (Number.isNaN(end.getTime())) return false;
  end.setUTCDate(end.getUTCDate() + (licence.graceDays ?? 0));
  return end.toISOString().slice(0, 10) >= today;
}

export type BillingPeriod = "MONTHLY" | "ANNUAL";
export const BILLING_PERIODS: readonly BillingPeriod[] = ["ANNUAL", "MONTHLY"];
export const PRICING_TIERS: readonly { maxUsers: number; centsPer: number }[] = [
  { maxUsers: 50, centsPer: 500 }, { maxUsers: 500, centsPer: 400 }, { maxUsers: 5_000, centsPer: 300 },
  { maxUsers: 50_000, centsPer: 200 }, { maxUsers: Number.MAX_SAFE_INTEGER, centsPer: 100 },
];
export const MAX_ORDER_USERS = 100_000;
export const tierRate = (users: number) => (PRICING_TIERS.find((t) => users <= t.maxUsers) ?? PRICING_TIERS[PRICING_TIERS.length - 1]!).centsPer;

/** The price of an order. `usdToInr` comes from the server, so the page and the charge never differ. */
export function computeOrder(users: number, period: BillingPeriod, usdToInr: number) {
  const months = period === "ANNUAL" ? 10 : 1, centsPerUser = tierRate(users), totalUsdCents = users * centsPerUser * months;
  return { users, period, months, centsPerUser, totalUsdCents, totalPaise: Math.round(totalUsdCents * usdToInr) };
}

/** Web pages whose work is Premium: the menu marks them and Community is sent to Subscribe. First match wins. */
export const PREMIUM_PAGES: readonly { path: string; feature: string }[] = [
  { path: "/reports/writer", feature: "Report writer" },
  { path: "/reports/runs", feature: "Report writer" },
  { path: "/reports/account-groups", feature: "Accounting group report" },
  { path: "/reports/group", feature: "Combined reporting" },
  { path: "/reports/consolidation", feature: "Group consolidation" },
  { path: "/reports/management-pack", feature: "Management pack" },
  { path: "/cfo", feature: "CFO briefing" },
  { path: "/quantum", feature: "Quantum" },
  { path: "/schedules", feature: "Recurring entries" },
  { path: "/import", feature: "Bulk entry import" },
  { path: "/scan", feature: "Document scanning" },
  { path: "/cash", feature: "Cash and forecast" },
  { path: "/incidents", feature: "Financial incidents" },
  { path: "/valuations", feature: "Valuation and Risk" },
  { path: "/budgets", feature: "Budgets and forecasts" },
  { path: "/allocations", feature: "Cost allocation" },
  { path: "/analysis", feature: "Analysis" },
  { path: "/centres", feature: "Cost and profit centres" },
  { path: "/bank", feature: "Bank reconciliation" },
  { path: "/review", feature: "Review and approvals" },
  { path: "/close", feature: "Period close" },
  { path: "/confirm", feature: "Confirmations" },
  { path: "/tax", feature: "Tax" },
  { path: "/stock", feature: "Inventory" },
  { path: "/assets", feature: "Fixed assets" },
  { path: "/receivables", feature: "Receivables" },
  { path: "/payables", feature: "Payables" },
  { path: "/sales", feature: "Sales" },
  { path: "/purchasing", feature: "Purchasing" },
  { path: "/parties", feature: "Customers and suppliers" },
  { path: "/funds", feature: "Funds" },
  { path: "/fx-rates", feature: "Exchange rates" },
  { path: "/modules", feature: "Business modules" },
  { path: "/orchestrator", feature: "Automation" },
  { path: "/agent", feature: "Agent tasks" },
  { path: "/migration", feature: "Migration" },
  { path: "/setup/connections", feature: "Connections" },
  { path: "/settings/access-review", feature: "Access review" },
  { path: "/settings/authority", feature: "Members and access" },
  { path: "/settings/centres", feature: "Centre configuration" },
  { path: "/settings/admin", feature: "Admin settings and agent usage limits" },
  { path: "/settings/tools", feature: "Admin settings and agent usage limits" },
  { path: "/settings/skills", feature: "Automation" },
  { path: "/settings/triggers", feature: "Automation" },
  { path: "/settings/learning", feature: "Automation" },
  { path: "/settings/development", feature: "Automation" },
  { path: "/settings/instance", feature: "Admin settings and agent usage limits" },
];
export const premiumPage = (path: string) => PREMIUM_PAGES.find((p) => path === p.path || path.startsWith(`${p.path}/`)) ?? null;
/** Every feature an enquiry may name, plus the whole product. */
/** Premium actions on pages that are otherwise free. */
export const PREMIUM_ACTIONS: readonly string[] = ["Adding people to a workspace"];
export const ENQUIRY_FEATURES: readonly string[] = ["The whole Premium product", ...new Set(PREMIUM_PAGES.map((p) => p.feature)), ...PREMIUM_ACTIONS];

export interface Edition { edition: "community" | "premium"; enforced: boolean; validUntil: string | null }
