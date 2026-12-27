/**
 * Organisation settings: who the organisation is, where it reports, which finance modules it runs,
 * which outside systems feed it, and how many people its licence covers.
 *
 * Q-Kuber is a multi-tenant finance application, not an ERP:
 *   - Finance modules run inside Q-Kuber (cost accounting, profitability, stock and trade accounting,
 *     bill of materials costing, fund accounting, ...). Some are not common to every organisation,
 *     so the organisation type proposes a set and the owner switches them on or off.
 *   - Operational systems (sales billing, subscriptions, leases, job work, payroll) are out of
 *     scope: future integrations, planned in docs/Kuber-Integrations-Plan.md, not modules.
 *   - The seat licence: how many people (internal roles) may hold a membership. The platform
 *     operator sets it; the workspace cannot raise its own.
 *
 * Plain TypeScript and zod, shared by the core, the web and the tests.
 */
import { z } from "zod";

// ------------------------------------------------------------------ organisation types
export const ORG_TYPES = [
  { id: "trading", label: "Trading", description: "Buys goods and sells them on without changing them (wholesale, retail, distribution).", entityType: "company" },
  { id: "manufacturing", label: "Manufacturing", description: "Converts raw materials into finished goods.", entityType: "company" },
  { id: "service", label: "Service", description: "Sells services or professional time (IT, consulting, healthcare, hospitality).", entityType: "company" },
  { id: "nonprofit", label: "Not-for-profit", description: "Trust, society, Section 8 company or charity; reports income and expenditure.", entityType: "nonprofit" },
  { id: "government", label: "Government body", description: "Public body or local authority funded by grants and appropriations.", entityType: "government" },
  { id: "freelancer", label: "Freelancer / professional", description: "One person billing for their own work.", entityType: "freelancer" },
  { id: "individual", label: "Individual", description: "Personal finances of one person.", entityType: "individual" },
  { id: "household", label: "Household", description: "Shared personal finances of a family.", entityType: "household" },
] as const;
export type OrgType = (typeof ORG_TYPES)[number]["id"];
export const ORG_TYPE_IDS = ORG_TYPES.map((t) => t.id) as [OrgType, ...OrgType[]];
export const BUSINESS_TYPES: ReadonlySet<OrgType> = new Set(["trading", "manufacturing", "service", "nonprofit", "government"]);
/** The book entity type an organisation type reports as (decides statement titles: income and expenditure for a not-for-profit). */
export const entityTypeFor = (orgType: OrgType): string => ORG_TYPES.find((t) => t.id === orgType)?.entityType ?? "company";

export const LEGAL_FORMS = [
  "proprietorship", "partnership", "llp", "private_limited", "public_limited", "one_person_company", "section_8_company",
  "trust", "society", "huf", "cooperative", "government", "limited_company", "plc", "corporation", "llc", "charity", "individual", "other",
] as const;
export type LegalForm = (typeof LEGAL_FORMS)[number];

// ------------------------------------------------------------------ territory and framework
/** Primary framework labels; must stay equal to FRAMEWORKS in @kuber/reporting (tests/organisation.test.ts checks). */
export const FRAMEWORK_LABELS = ["AS (ICAI)", "Ind AS", "IFRS", "UK GAAP", "US GAAP"] as const;
export type FrameworkLabel = (typeof FRAMEWORK_LABELS)[number];

/** Frameworks an organisation in a territory may report under (ISO 3166 alpha-2), the first being the default. */
export function frameworksFor(territory: string): FrameworkLabel[] {
  switch (territory.toUpperCase()) {
    case "IN": return ["AS (ICAI)", "Ind AS", "IFRS"];
    case "GB": case "IE": return ["UK GAAP", "IFRS"];
    case "US": return ["US GAAP", "IFRS"];
    default: return ["IFRS"];
  }
}
export const suggestFramework = (territory: string): FrameworkLabel => frameworksFor(territory)[0]!;
/** Default fiscal year start month for a territory (India and the UK tax year start in April). */
export const defaultFiscalYearStart = (territory: string) => (["IN", "GB"].includes(territory.toUpperCase()) ? 4 : 1);

// ------------------------------------------------------------------ finance modules
export type ModuleStatus = "available" | "planned";
export interface FinanceModule {
  id: string; label: string; description: string;
  /** Modules that must be on for this one to work. */
  needs: string[];
  /** available: built and usable today; planned: recorded now, screens arrive with the register rows named. */
  status: ModuleStatus;
  register: string[];
  /** Web paths this module owns (hidden from the menu when it is off). */
  paths: string[];
}

const CATALOGUE = [
  { id: "cost_accounting", label: "Cost accounting", description: "Cost centres with owners and dates, cost centre on journal lines, cost centre reports reconciled to the ledger.",
    needs: [], status: "available", register: ["FIN-COST-01"], paths: ["/centres", "/settings/centres"] },
  { id: "profitability", label: "Profitability accounting", description: "Profit centres, income and expense by profit centre, segment profitability.",
    needs: [], status: "available", register: ["FIN-COST-01", "FIN-RPT-11"], paths: [] },
  { id: "stock", label: "Stock", description: "Item master, units, locations, stock ledger tied to the GL, FIFO or weighted-average valuation, stock counts.",
    needs: [], status: "available", register: ["FIN-INV-01", "FIN-INV-02", "FIN-INV-03"], paths: ["/stock"] },
  { id: "trade", label: "Trade", description: "Goods bought and sold: item-wise purchases and GST sales invoices of stock-in-trade and finished goods, goods received not invoiced, credit notes, gross margin by item.",
    needs: ["stock"], status: "available", register: ["FIN-PRC-02", "FIN-PRC-04", "FIN-PRC-05", "FIN-REV-03"], paths: ["/sales", "/purchasing"] },
  { id: "bill_of_materials", label: "Bill of materials", description: "BOMs with versions, raw material consumption, work in progress, finished goods, by-products and scrap, standard cost and variances.",
    needs: ["stock", "cost_accounting"], status: "available", register: ["FIN-INV-03", "FIN-COST-02"], paths: ["/stock"] },
  { id: "fund_accounting", label: "Fund accounting", description: "Restricted, unrestricted and endowment funds, grants with conditions, fund-wise income and expenditure, donor receipts.",
    needs: ["cost_accounting"], status: "available", register: ["FIN-FUND-01", "FIN-FUND-02", "FIN-FUND-03"], paths: ["/funds"] },
  { id: "indirect_tax", label: "GST / VAT", description: "Tax codes on lines, input and output tax ledgers, return working.",
    needs: [], status: "available", register: ["FIN-TAX-01"], paths: [] },
  { id: "withholding_tax", label: "TDS / withholding tax", description: "Deduction at source on bills and payments, deposit tracking, deductee statements.",
    needs: [], status: "available", register: ["FIN-TAX-01"], paths: [] },
  { id: "foreign_currency", label: "Foreign currency", description: "Foreign currency lines, period-end revaluation, realised and unrealised exchange differences.",
    needs: [], status: "available", register: ["FIN-GL-04"], paths: [] },
  { id: "branches", label: "Branches", description: "Branch books under one legal entity, own GSTIN, inter-branch transfers and reconciliation.",
    needs: [], status: "available", register: ["FIN-GRP-01"], paths: [] },
  { id: "group", label: "Group and consolidation", description: "Subsidiaries, intercompany matching, consolidation book.",
    needs: [], status: "available", register: ["FIN-GRP-02", "FIN-GRP-03"], paths: [] },
] as const satisfies readonly FinanceModule[];
export type ModuleId = (typeof CATALOGUE)[number]["id"];
/** The catalogue, with each module's status as the general type (every module is available today; a new one may be planned). */
export const FINANCE_MODULES: readonly (Omit<FinanceModule, "id" | "needs"> & { id: ModuleId; needs: readonly ModuleId[] })[] = CATALOGUE;
export const MODULE_IDS = FINANCE_MODULES.map((m) => m.id) as [ModuleId, ...ModuleId[]];
export const financeModule = (id: string): FinanceModule | undefined => (FINANCE_MODULES as readonly FinanceModule[]).find((m) => m.id === id);

/** Modules each organisation type starts with. Cost accounting and profitability are finance, on for every business. */
export const TYPE_DEFAULT_MODULES: Record<OrgType, ModuleId[]> = {
  trading: ["cost_accounting", "profitability", "stock", "trade", "indirect_tax", "withholding_tax"],
  manufacturing: ["cost_accounting", "profitability", "stock", "bill_of_materials", "indirect_tax", "withholding_tax"],
  service: ["cost_accounting", "profitability", "indirect_tax", "withholding_tax"],
  nonprofit: ["cost_accounting", "profitability", "fund_accounting", "withholding_tax"],
  government: ["cost_accounting", "profitability", "fund_accounting"],
  freelancer: ["indirect_tax", "withholding_tax"],
  individual: [],
  household: [],
};

/** The selection plus everything it needs, in catalogue order. */
export function withDependencies(selected: readonly string[]): ModuleId[] {
  const on = new Set<string>();
  const add = (id: string) => { const m = financeModule(id); if (!m || on.has(id)) return; on.add(id); m.needs.forEach(add); };
  selected.forEach(add);
  return MODULE_IDS.filter((id) => on.has(id));
}

/** Problems with a module selection: unknown ids and missing dependencies (never fixed silently on save). */
export function moduleProblems(selected: readonly string[]): string[] {
  const out: string[] = [], on = new Set(selected);
  for (const id of selected) {
    const m = financeModule(id);
    if (!m) { out.push(`unknown module ${id}`); continue; }
    for (const n of m.needs) if (!on.has(n)) out.push(`${m.label} needs ${financeModule(n)!.label}`);
  }
  return out;
}

// ------------------------------------------------------------------ the profile
const opt = (s: z.ZodString) => s.trim().max(200).optional().or(z.literal("").transform(() => undefined));
export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const TAN_RE = /^[A-Z]{4}[0-9]{5}[A-Z]$/;
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const CIN_RE = /^[LU][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}$/;
export const LLPIN_RE = /^[A-Z]{3}-[0-9]{4}$/;

const Address = z.object({
  line1: opt(z.string()), line2: opt(z.string()), city: opt(z.string()), state: opt(z.string()), postalCode: opt(z.string()), country: opt(z.string()),
});
const Person = z.object({ name: z.string().trim().min(1).max(200), role: z.string().trim().min(1).max(100), identifier: opt(z.string()) });

export * from "./report-brand.ts";
import { ReportBrand } from "./report-brand.ts";

export const OrganisationProfile = z.object({
  reportBrand: ReportBrand.optional(),
  reportBrandEditor: z.string().regex(/^agent:[\w.@-]+$/).max(100).nullable().optional(),
  identity: z.object({
    legalName: z.string().trim().min(2).max(200),
    tradeName: opt(z.string()),
    orgType: z.enum(ORG_TYPE_IDS),
    legalForm: z.enum(LEGAL_FORMS).optional(),
    industry: opt(z.string()),
    industryCode: opt(z.string()),
    incorporatedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("").transform(() => undefined)),
  }),
  registration: z.object({
    companyNumber: opt(z.string()),
    taxId: opt(z.string()),
    tan: opt(z.string()),
    gstins: z.array(z.object({ state: z.string().trim().min(1).max(60), gstin: z.string().trim().toUpperCase() })).max(40).default([]),
    gstScheme: z.enum(["regular", "composition"]).optional(),
    vatNumber: opt(z.string()),
    msmeNumber: opt(z.string()),
    nonprofit: z.object({ reg12A: opt(z.string()), reg80G: opt(z.string()), fcra: opt(z.string()), csr1: opt(z.string()), charityNumber: opt(z.string()) }).default({}),
  }).default({ gstins: [], nonprofit: {} }),
  contact: z.object({
    registeredAddress: Address.default({}),
    businessAddress: Address.default({}),
    phone: opt(z.string()), email: opt(z.string()), website: opt(z.string()),
    people: z.array(Person).max(50).default([]),
  }).default({ registeredAddress: {}, businessAddress: {}, people: [] }),
  reporting: z.object({
    territory: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "territory is a two-letter country code"),
    framework: z.enum(FRAMEWORK_LABELS),
    fiscalYearStartMonth: z.number().int().min(1).max(12),
    booksBeginOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("").transform(() => undefined)),
    sizeClass: z.enum(["micro", "small", "medium", "large"]).optional(),
    audit: z.enum(["statutory", "tax", "statutory_and_tax", "none"]).optional(),
    rounding: z.enum(["units", "thousands", "lakhs", "crores", "millions"]).default("units"),
    numberFormat: z.enum(["indian", "international"]).default("indian"),
  }),
  modules: z.array(z.enum(MODULE_IDS)).default([]),
});
export type OrganisationProfile = z.infer<typeof OrganisationProfile>;
export type OrganisationProfileInput = z.input<typeof OrganisationProfile>;

/** Checks that need several fields together (territory formats, framework for territory, module dependencies). */
export function profileProblems(p: OrganisationProfile): string[] {
  const out: string[] = [];
  const t = p.reporting.territory, r = p.registration;
  if (!frameworksFor(t).includes(p.reporting.framework)) out.push(`${p.reporting.framework} is not offered for territory ${t}; choose ${frameworksFor(t).join(" or ")}`);
  if (t === "IN") {
    if (r.taxId && !PAN_RE.test(r.taxId.toUpperCase())) out.push("PAN must look like AAAPA1234A");
    if (r.tan && !TAN_RE.test(r.tan.toUpperCase())) out.push("TAN must look like ABCD12345E");
    if (r.companyNumber && !CIN_RE.test(r.companyNumber.toUpperCase()) && !LLPIN_RE.test(r.companyNumber.toUpperCase())) out.push("company number must be a CIN (U12345MH2020PTC123456) or an LLPIN (AAA-1234)");
    for (const g of r.gstins) {
      if (!GSTIN_RE.test(g.gstin)) out.push(`GSTIN ${g.gstin} is not a valid GSTIN`);
      else if (r.taxId && g.gstin.slice(2, 12) !== r.taxId.toUpperCase()) out.push(`GSTIN ${g.gstin} does not carry the PAN ${r.taxId.toUpperCase()}`);
    }
  }
  if (new Set(r.gstins.map((g) => g.gstin)).size !== r.gstins.length) out.push("a GSTIN is listed twice");
  out.push(...moduleProblems(p.modules));
  return out;
}

/**
 * Is a module on? With no saved profile (workspaces from before organisation settings) every
 * available module stays on, so nothing anyone uses today disappears; planned modules stay off.
 */
export function moduleEnabled(profile: Pick<OrganisationProfile, "modules"> | null | undefined, id: ModuleId): boolean {
  if (!profile) return financeModule(id)?.status === "available";
  return profile.modules.includes(id);
}

/** A starting profile for a type and territory: the type's modules and the territory's framework and fiscal year. */
export function draftProfile(orgType: OrgType, territory: string, legalName = ""): OrganisationProfileInput {
  return {
    identity: { legalName, orgType },
    reporting: { territory, framework: suggestFramework(territory), fiscalYearStartMonth: defaultFiscalYearStart(territory),
      numberFormat: territory.toUpperCase() === "IN" ? "indian" : "international" },
    modules: TYPE_DEFAULT_MODULES[orgType],
  };
}

/** Not-for-profit statement titles (the user's term: a not-for-profit calls its balance sheet a statement of affairs). */
export function statementTitles(orgType: OrgType | undefined) {
  const nfp = orgType === "nonprofit" || orgType === "government";
  return { balanceSheet: nfp ? "Statement of Affairs" : "Balance sheet", profitAndLoss: nfp ? "Income and Expenditure Account" : "Profit and Loss account" };
}

// ------------------------------------------------------------------ seat licence
/** Roles that never take a seat: agents, and outsiders who see only their own records. */
export const UNLICENSED_ROLES: ReadonlySet<string> = new Set(["agent", "agent_checker", "customer", "supplier", "investor", "guest"]);
export const takesSeat = (role: string) => !UNLICENSED_ROLES.has(role);
export interface Licence {
  /** Explicit premium grants; absent on legacy licences means no premium features. */
  features?: import("./premium.ts").PremiumFeature[];
  /** Seats bought; null = no limit set (development, or an operator-run workspace). */
  seats: number | null;
  plan: string | null;
  /** Last day the licence is valid; new seats stay open for `graceDays` after it, then none can be taken. */
  validUntil: string | null;
  /** Active members holding a seat. */
  used: number;
  /** Unredeemed, unexpired invitations to a seat-taking role: each reserves a seat. */
  reserved: number;
  /** Days after `validUntil` in which new seats can still be taken (renewal window). */
  graceDays?: number;
  /** Where the licence came from: the operator (CLI or platform console) or a signed licence key. */
  source?: LicenceSource | null;
  /** The signed key's licence id, when it came from one. */
  licenceId?: string | null;
  /** When the licence was issued; a licence key older than this is refused (no rollback). */
  issuedAt?: string | null;
}
export const seatsFree = (l: Licence) => (l.seats === null ? null : Math.max(0, l.seats - l.used - l.reserved));

export type LicenceSource = "operator" | "key";
/**
 * none: no licence recorded (no limit). active: valid. expiring: 30 days or fewer left. grace: past
 * its end date, inside the renewal window, new seats still open. expired: no new seat can be taken.
 * Expiry never locks anyone out of the books: statutory records stay readable and existing members keep working.
 */
export type LicenceState = "none" | "active" | "expiring" | "grace" | "expired";
export const LICENCE_EXPIRING_DAYS = 30;
export const MAX_GRACE_DAYS = 90;
const dayNumber = (iso: string) => Math.floor(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000);
/** Whole days from `today` to the licence's last valid day (negative once past it); null without an end date. */
export function licenceDaysLeft(l: Pick<Licence, "validUntil">, today: string): number | null {
  return l.validUntil ? dayNumber(l.validUntil) - dayNumber(today) : null;
}
export function licenceState(l: Pick<Licence, "seats" | "validUntil" | "graceDays" | "source">, today: string): LicenceState {
  if (l.source == null && l.seats === null && l.validUntil === null) return "none";
  const left = licenceDaysLeft(l, today);
  if (left === null) return "active";
  if (left >= 0) return left <= LICENCE_EXPIRING_DAYS ? "expiring" : "active";
  return -left <= (l.graceDays ?? 0) ? "grace" : "expired";
}
/** Seat pressure for warnings: "full" when no seat is free, "high" at 90% or more taken or held. */
export function seatPressure(l: Licence): "ok" | "high" | "full" {
  if (l.seats === null) return "ok";
  const taken = l.used + l.reserved;
  return taken >= l.seats ? "full" : taken >= Math.ceil(l.seats * 0.9) ? "high" : "ok";
}
export * from "./report-layout.ts";
