/**
 * The synthetic Aster group: three companies, their charts, parties, cost and profit centres, and
 * the plain helpers the activity generators share. Pure: no Cell, no I/O. Every name is invented.
 *
 *   Aster Holdings Ltd        group parent (Mumbai). Holds the consolidation book; charges a group
 *                             management and brand fee; lends to the airline in 2020.
 *   Aster Capital Markets Ltd investment bank (Mumbai), 100% owned since formation on 1 April 2016:
 *                             M&A advisory, equity and debt capital markets, treasury services,
 *                             investment products, private wealth (high-value accounts), loans
 *                             against securities.
 *   Aster Airways Ltd         airline (Delhi), 76% acquired on 1 April 2016: passenger, cargo,
 *                             holidays and loyalty revenue; owned and leased fleet; spares stock.
 */
import { stableId, type Account, type Line } from "@kuber/contracts";

export const BOOK = "company";
export const GROUP_BOOK = "group";
export const GROUP_ID = "aster-group";
export const FRAMEWORK = "Ind AS";
export const OWNER = "superuser:maya";
export const CONTROLLER = "controller:arjun";
export const TREASURER = "treasurer:leela";
export const AUDITOR = "auditor:isha";
export const STAFF = "staff:dev";
/** Approves the seeded plans: a synthetic member, so nothing is approved in a real person's name. */
export const CHECKER = "superuser:demo-checker";
export const PEOPLE: [string, string][] = [
  [OWNER, "Maya Sen"], [CONTROLLER, "Arjun Rao"], [TREASURER, "Leela Shah"], [AUDITOR, "Isha Menon"], [STAFF, "Dev Kulkarni"],
  [CHECKER, "Synthetic reviewer (demo seed)"],
];

// ------------------------------------------------------------------ money and dates
/** Crores (1 crore = ₹1,00,00,000) to paise, rounded to the rupee. */
export const cr = (crores: number) => BigInt(Math.round(crores * 1e7)) * 100n;
/** Rupees to paise. */
export const rs = (rupees: number) => BigInt(Math.round(rupees * 100));
/** basis points of a paise amount, rounded to the paisa. */
export const bp = (amount: bigint, basisPoints: number) => {
  const n = amount * BigInt(Math.round(basisPoints));
  return (n >= 0n ? n + 5_000n : n - 5_000n) / 10_000n;
};
/** A paise amount as the rupee string the operations take ("1234.50"). */
export const rupees = (paise: bigint) => {
  const n = paise < 0n ? -paise : paise;
  return `${paise < 0n ? "-" : ""}${n / 100n}.${String(n % 100n).padStart(2, "0")}`;
};
/** Rounded to the rupee (invoice amounts). */
export const roundRupee = (paise: bigint) => ((paise + 50n) / 100n) * 100n;
export const show = (paise: bigint) => {
  const n = paise < 0n ? -paise : paise;
  return `${paise < 0n ? "-" : ""}₹${(Number(n / 100n) / 1e7).toFixed(2)} Cr`;
};

export const addDays = (day: string, count: number) => new Date(Date.parse(day) + count * 86_400_000).toISOString().slice(0, 10);
export const monthEnd = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
export const addMonths = (month: string, count: number) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const t = y * 12 + (m - 1) + count;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
};
export const day = (month: string, d: number) => {
  const last = Number(monthEnd(month).slice(8));
  return `${month}-${String(Math.min(d, last)).padStart(2, "0")}`;
};
export function monthsBetween(from: string, to: string) {
  const out: string[] = [];
  for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addMonths(m, 1)) out.push(m);
  return out;
}
/** Indian fiscal year (April–March) of a date: start year and index from FY2016-17. */
export const fyStart = (date: string) => { const y = Number(date.slice(0, 4)); return Number(date.slice(5, 7)) >= 4 ? y : y - 1; };
export const fyIndex = (date: string) => fyStart(date) - 2016;
export const fyLabel = (date: string) => { const y = fyStart(date); return `FY${y}-${String((y + 1) % 100).padStart(2, "0")}`; };
export const fyEnd = (date: string) => `${fyStart(date) + 1}-03-31`;
export const fyFrom = (date: string) => `${fyStart(date)}-04-01`;
/** Month within the fiscal year: April 0 … March 11. */
export const fyMonth = (month: string) => (Number(month.slice(5, 7)) + 8) % 12;

/** Deterministic pseudo-random numbers (mulberry32). */
export function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { next, between: (lo: number, hi: number) => lo + (hi - lo) * next(), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

// ------------------------------------------------------------------ identifiers
const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** A GSTIN with a correct check digit: state code, PAN, entity number, Z, check. */
export function gstin(state: string, pan: string, entity = "1") {
  const body = `${state}${pan}${entity}Z`;
  let factor = 2, total = 0;
  for (let i = 0; i < 14; i++) {
    const d = GSTIN_CHARS.indexOf(body[i]!) * factor;
    total += Math.floor(d / 36) + (d % 36);
    factor = factor === 2 ? 1 : 2;
  }
  return body + GSTIN_CHARS[(36 - (total % 36)) % 36];
}
/** A synthetic company PAN (fourth letter C) from a short seed. */
export function companyPan(seed: string, digits: number) {
  const letters = (seed.toUpperCase().replace(/[^A-Z]/g, "") + "XYZQW").slice(0, 3);
  return `A${letters.slice(0, 2)}C${letters[2]}${String(digits).padStart(4, "0")}${letters[0]}`;
}

// ------------------------------------------------------------------ lines
export interface LineOpts { party?: string; cc?: string; pc?: string; dims?: Record<string, string> }
export const line = (accountId: string, amount: bigint, o: LineOpts = {}): Line => ({
  accountId, amount: amount.toString(),
  dimensions: { ...(o.cc ? { costCentre: o.cc } : {}), ...(o.pc ? { profitCentre: o.pc } : {}), ...(o.dims ?? {}) },
  ...(o.party ? { partyId: o.party } : {}),
});
export const journalId = (tenant: string, ref: string) => stableId("aster-group-journal", `${tenant}/${ref}`);

// ------------------------------------------------------------------ chart
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });

/** Accounts every company adds to the seeded company chart. */
export const COMMON_ACCOUNTS: Account[] = [
  acct("RETAINED", "Retained earnings", "equity", "BS.reserves"),
  acct("PRIORPER", "Prior period errors corrected (Ind AS 8)", "equity", "BS.reserves"),
  acct("TDSPAY", "TDS payable", "liability", "BS.statutory_dues"),
  acct("ADVTAX", "Advance income tax paid", "asset", "BS.current_tax_assets"),
  acct("TAXPROV", "Provision for income tax", "liability", "BS.current_tax_liabilities"),
  acct("CURTAX", "Current tax", "expense", "PL.tax"),
  acct("PREPAID", "Prepaid expenses", "asset", "BS.other_current_assets"),
  acct("SECDEP", "Security deposits", "asset", "BS.long_term_loans_advances"),
  acct("FD", "Fixed deposits with banks (over three months)", "asset", "BS.other_bank_balances"),
  acct("INTACCR", "Interest accrued on deposits", "asset", "BS.other_current_assets"),
  acct("FDINT", "Interest on bank deposits", "income", "PL.interest_income"),
  acct("SALARIES", "Salaries, wages and allowances", "expense", "PL.employee_benefits"),
  acct("BONUS", "Performance bonus and incentives", "expense", "PL.employee_benefits"),
  acct("STAFFWELF", "Contribution to provident fund and staff welfare", "expense", "PL.employee_benefits"),
  acct("PROVBONUS", "Provision for bonus and incentives", "liability", "BS.provisions"),
  acct("RENT", "Rent and premises costs", "expense", "PL.other_expenses"),
  acct("LEGAL", "Legal and professional fees", "expense", "PL.other_expenses"),
  acct("ITCOST", "Technology, software and cloud", "expense", "PL.other_expenses"),
  acct("INSURANCE", "Insurance", "expense", "PL.other_expenses"),
  acct("TRAVEL", "Travel and conveyance", "expense", "PL.other_expenses"),
  acct("OFFICE", "Office administration and utilities", "expense", "PL.other_expenses"),
  acct("AUDITFEE", "Payment to auditors", "expense", "PL.other_expenses"),
  acct("CSR", "Corporate social responsibility expenditure", "expense", "PL.other_expenses"),
  acct("BANKCHG", "Bank charges", "expense", "PL.finance_costs"),
  acct("MGMTEXP", "Group management and brand fee", "expense", "PL.other_expenses"),
  acct("TDSGRP", "TDS deducted by group companies (receivable)", "asset", "BS.statutory_receivables"),
  acct("BADDEBT", "Bad debts and loans written off", "expense", "PL.other_expenses"),
];

export const HOLDING_ACCOUNTS: Account[] = [
  acct("INVSUBIB", "Investment in Aster Capital Markets Ltd (subsidiary, at cost)", "asset", "BS.investments"),
  acct("INVSUBAIR", "Investment in Aster Airways Ltd (subsidiary, at cost)", "asset", "BS.investments"),
  acct("ICLOAN", "Loan to Aster Airways Ltd (intercompany)", "asset", "BS.long_term_loans_advances", { isControl: true }),
  acct("MGMTFEE", "Group management and brand fees", "income", "PL.revenue"),
  acct("ICINTINC", "Interest on loan to subsidiary", "income", "PL.interest_income"),
  acct("DIRREM", "Directors' remuneration and sitting fees", "expense", "PL.employee_benefits"),
];

export const BANK_ACCOUNTS: Account[] = [
  acct("ADVFEE", "M&A advisory fees", "income", "PL.revenue"),
  acct("ECMFEE", "Equity capital markets fees", "income", "PL.revenue"),
  acct("DCMFEE", "Debt capital markets and syndication fees", "income", "PL.revenue"),
  acct("TRSYINC", "Treasury services income (FX and money-market desk)", "income", "PL.revenue"),
  acct("DISTCOM", "Investment products distribution commission", "income", "PL.revenue"),
  acct("WEALTHFEE", "Private wealth and high-value account management fees", "income", "PL.revenue"),
  acct("LASINT", "Interest on loans against securities", "income", "PL.revenue"),
  acct("DEFREV", "Fees billed in advance (deferred revenue)", "liability", "BS.other_current_liabilities"),
  acct("LAS", "Loans against securities to clients", "asset", "BS.loans_advances", { isControl: true }),
  acct("ECLPROV", "Impairment allowance on loans (expected credit loss)", "asset", "BS.loans_advances", { isContra: true }),
  acct("ECLEXP", "Impairment on financial instruments", "expense", "PL.other_expenses"),
  acct("MKTDATA", "Market data and research subscriptions", "expense", "PL.other_expenses"),
  acct("DEALEXP", "Deal execution and syndicate costs", "expense", "PL.other_expenses"),
];

export const AIRLINE_ACCOUNTS: Account[] = [
  acct("PAXDOM", "Passenger revenue – domestic", "income", "PL.revenue"),
  acct("PAXINTL", "Passenger revenue – international", "income", "PL.revenue"),
  acct("CARGO", "Cargo and mail revenue", "income", "PL.revenue"),
  acct("ANCIL", "Ancillary revenue (baggage, seats, change fees)", "income", "PL.revenue"),
  acct("HOLIDAYS", "Holiday packages revenue", "income", "PL.revenue"),
  acct("LOYALTYREV", "Loyalty programme revenue (redemptions)", "income", "PL.revenue"),
  acct("TREASFEEEXP", "Treasury hedging advisory fees (group)", "expense", "PL.other_expenses"),
  acct("FWDSALES", "Forward sales – unearned transportation revenue", "liability", "BS.other_current_liabilities"),
  acct("LOYALTYLIAB", "Loyalty points liability (deferred revenue)", "liability", "BS.other_current_liabilities"),
  acct("TCSPAY", "TCS collected on overseas packages (payable)", "liability", "BS.statutory_dues"),
  acct("TCSREC", "TCS collected by suppliers (receivable)", "asset", "BS.statutory_receivables"),
  acct("FUEL", "Aircraft fuel (ATF)", "expense", "PL.other_expenses"),
  acct("AIRPORT", "Airport, landing and navigation charges", "expense", "PL.other_expenses"),
  acct("MRO", "Aircraft repair and maintenance", "expense", "PL.other_expenses"),
  acct("SPARESCONS", "Stores and spares consumed", "expense", "PL.other_expenses"),
  acct("CATERING", "In-flight catering and supplies", "expense", "PL.other_expenses"),
  acct("DISTRIB", "Distribution costs (GDS, agents, payment fees)", "expense", "PL.other_expenses"),
  acct("MKTG", "Advertising and sales promotion", "expense", "PL.other_expenses"),
  acct("HOLCOST", "Cost of holiday packages (hotels, ground)", "expense", "PL.other_expenses"),
  acct("LEASERENT", "Aircraft lease rentals (before Ind AS 116)", "expense", "PL.other_expenses"),
  acct("ROU", "Right-of-use assets – leased aircraft", "asset", "BS.ppe"),
  acct("ROUDEP", "Accumulated depreciation – right-of-use assets", "asset", "BS.accumulated_depreciation", { isContra: true }),
  acct("ROUDEPEXP", "Depreciation of right-of-use assets", "expense", "PL.depreciation"),
  acct("LEASELIAB", "Lease liabilities – aircraft", "liability", "BS.other_long_term_liabilities"),
  acct("LEASEINT", "Interest on lease liabilities", "expense", "PL.finance_costs"),
  acct("MRESERVE", "Maintenance reserves with lessors", "asset", "BS.long_term_loans_advances"),
  acct("DEFMAINT", "Deferred heavy-maintenance (C-check) costs", "asset", "BS.long_term_loans_advances"),
  acct("DEFTRAIN", "Deferred pilot type-rating training costs", "asset", "BS.long_term_loans_advances"),
  acct("DEFAMORT", "Amortisation of deferred maintenance and training", "expense", "PL.other_expenses"),
  acct("ICBORROW", "Loan from Aster Holdings Ltd (intercompany)", "liability", "BS.long_term_borrowings", { isControl: true }),
  acct("ICINTEXP", "Interest on loan from holding company", "expense", "PL.finance_costs"),
];

// ------------------------------------------------------------------ centres
export interface CentreDef { kind: "cost" | "profit"; code: string; name: string; owner: string }
const cc = (code: string, name: string, owner: string): CentreDef => ({ kind: "cost", code, name, owner });
const pc = (code: string, name: string, owner: string): CentreDef => ({ kind: "profit", code, name, owner });

// ------------------------------------------------------------------ parties
export interface PartyDef { id: string; name: string; kind: "customer" | "vendor" | "both"; state?: string; pan?: string; creditDays: number; tds?: string }

export interface Company {
  key: "holding" | "bank" | "airline";
  entityId: string; legalName: string; shortName: string; industry: string; orgType: "service" | "trading";
  pan: string; tan: string; cin: string; state: string; city: string; gstin: string; incorporatedOn: string;
  invoicePrefix: string; accounts: Account[]; centres: CentreDef[]; parties: PartyDef[]; modules: string[];
}

const party = (id: string, name: string, kind: PartyDef["kind"], creditDays: number, state?: string, tds?: string): PartyDef => ({
  id, name, kind, creditDays, ...(state ? { state, pan: companyPan(id.replace(/[^a-z]/g, ""), 1000 + (id.length * 379) % 9000) } : {}), ...(tds ? { tds } : {}),
});

export const HOLDING: Company = (() => {
  const pan = "AAHCA4821K";
  return {
    key: "holding", entityId: "aster-holdings", legalName: "Aster Holdings Ltd", shortName: "Aster Holdings", industry: "Group holding company",
    orgType: "service", pan, tan: "MUMA48211K", cin: "U65100MH2016PLC281734", state: "27", city: "Mumbai", gstin: gstin("27", pan),
    incorporatedOn: "2016-02-12", invoicePrefix: "AHL", accounts: HOLDING_ACCOUNTS, modules: ["cost_accounting", "profitability", "indirect_tax", "withholding_tax", "group"],
    centres: [cc("CC-GRPOFF", "Group office", "Maya Sen"), cc("CC-TREASURY", "Group treasury", "Leela Shah"), pc("PC-HOLDCO", "Holding company", "Maya Sen")],
    parties: [
      party("ic-capital", "Aster Capital Markets Ltd", "both", 30), party("ic-airways", "Aster Airways Ltd", "both", 30),
      party("h-landlord", "Marine Drive Estates Pvt Ltd", "vendor", 15, "27", "194I"),
      party("h-counsel", "Kothari & Bhide Advocates", "vendor", 30, "27", "194J"),
      party("h-audit", "Sharma Deshpande & Co, Chartered Accountants", "vendor", 30, "27", "194J"),
      party("h-trustee", "Seaview Debenture Trustee Ltd", "vendor", 30, "27", "194J"),
    ],
  };
})();

export const BANK: Company = (() => {
  const pan = "AAKCA7310Q";
  return {
    key: "bank", entityId: "aster-capital", legalName: "Aster Capital Markets Ltd", shortName: "Aster Capital", industry: "Investment banking and treasury services",
    orgType: "service", pan, tan: "MUMA73101Q", cin: "U67190MH2016PLC281935", state: "27", city: "Mumbai", gstin: gstin("27", pan),
    incorporatedOn: "2016-03-08", invoicePrefix: "ACM", accounts: BANK_ACCOUNTS, modules: ["cost_accounting", "profitability", "indirect_tax", "withholding_tax", "group"],
    centres: [
      cc("CC-MA", "M&A advisory desk", "Arjun Rao"), cc("CC-ECM", "Equity capital markets", "Arjun Rao"), cc("CC-DCM", "Debt capital markets", "Arjun Rao"),
      cc("CC-TRSY", "Treasury and markets", "Leela Shah"), cc("CC-WEALTH", "Private wealth (high-value accounts)", "Maya Sen"),
      cc("CC-PROD", "Investment products", "Maya Sen"), cc("CC-RISK", "Risk and compliance", "Isha Menon"), cc("CC-CORP", "Corporate services", "Arjun Rao"),
      pc("PC-ADVISORY", "Advisory (M&A)", "Maya Sen"), pc("PC-CAPMKT", "Capital markets (ECM and DCM)", "Maya Sen"), pc("PC-TREASURY", "Treasury services", "Leela Shah"),
      pc("PC-WEALTH", "Wealth and lending", "Maya Sen"), pc("PC-PRODUCTS", "Investment products", "Maya Sen"),
    ],
    parties: [
      ...[
        ["c-indus", "Indus Valley Textiles Ltd", "24"], ["c-sahyadri", "Sahyadri Agro Foods Ltd", "27"], ["c-coromandel", "Coromandel Renewables Pvt Ltd", "33"],
        ["c-narmada", "Narmada Cement Works Ltd", "23"], ["c-deccan", "Deccan Pharma Labs Ltd", "36"], ["c-brahmaputra", "Brahmaputra Tea Estates Ltd", "18"],
        ["c-konkan", "Konkan Ports and Logistics Ltd", "27"], ["c-thar", "Thar Solar Parks Pvt Ltd", "08"], ["c-vindhya", "Vindhya Steel Castings Ltd", "22"],
        ["c-kaveri", "Kaveri Health Systems Ltd", "29"], ["c-aravalli", "Aravalli Retail Ventures Pvt Ltd", "06"], ["c-malabar", "Malabar Spice Exports Ltd", "32"],
      ].map(([id, name, state]) => party(id!, name!, "customer", 45, state)),
      party("amc-sapphire", "Sapphire Asset Management Co Ltd", "customer", 30, "27"), party("amc-banyan", "Banyan Tree Asset Managers Ltd", "customer", 30, "27"),
      party("amc-lotus", "Lotus Wealth AMC Pvt Ltd", "customer", 30, "29"),
      party("w-iyer", "Iyer Family Office LLP", "customer", 15, "33"), party("w-mehta", "Mehta Investments LLP", "customer", 15, "27"),
      party("w-kapoor", "Kapoor Holdings Pvt Ltd", "customer", 15, "07"), party("w-banerjee", "Banerjee Family Trust", "customer", 15, "19"),
      party("w-reddy", "Reddy Capital Partners LLP", "customer", 15, "36"),
      party("ic-holdings", "Aster Holdings Ltd", "both", 30), party("ic-airways", "Aster Airways Ltd", "both", 30),
      party("v-landlord", "Bandra Kurla Towers Pvt Ltd", "vendor", 15, "27", "194I"), party("v-blr-landlord", "Outer Ring Business Parks Pvt Ltd", "vendor", 15, "29", "194I"),
      party("v-mktdata", "Prism Market Data Services Pvt Ltd", "vendor", 30, "27", "194J"), party("v-legal", "Lex Partners and Associates", "vendor", 30, "27", "194J"),
      party("v-cloud", "Cloudnine Technologies Pvt Ltd", "vendor", 30, "29", "194J"), party("v-fitout", "Studio Arc Interiors Pvt Ltd", "vendor", 30, "27", "194C"),
      party("v-hardware", "Tekpoint Systems Pvt Ltd", "vendor", 30, "27", "194C"), party("v-syndicate", "Meridian Syndicate Services Pvt Ltd", "vendor", 30, "27", "194J"),
      party("v-insurer", "Shield General Insurance Co Ltd", "vendor", 7, "27"), party("v-audit", "Sharma Deshpande & Co, Chartered Accountants", "vendor", 30, "27", "194J"),
      party("v-motors", "Western Motors Pvt Ltd", "vendor", 7, "27"),
    ],
  };
})();

export const AIRLINE: Company = (() => {
  const pan = "AAJCA5592M";
  return {
    key: "airline", entityId: "aster-airways", legalName: "Aster Airways Ltd", shortName: "Aster Airways", industry: "Scheduled passenger and cargo airline",
    orgType: "service", pan, tan: "DELA55921M", cin: "U62100DL2004PLC126543", state: "07", city: "New Delhi", gstin: gstin("07", pan),
    incorporatedOn: "2004-06-21", invoicePrefix: "AAL", accounts: AIRLINE_ACCOUNTS, modules: ["cost_accounting", "profitability", "stock", "indirect_tax", "withholding_tax", "group"],
    centres: [
      cc("CC-FLTOPS", "Flight operations", "Arjun Rao"), cc("CC-ENGG", "Engineering and maintenance", "Dev Kulkarni"), cc("CC-INFLT", "In-flight services", "Arjun Rao"),
      cc("CC-GROUND", "Airports and ground handling", "Arjun Rao"), cc("CC-COMM", "Commercial and distribution", "Maya Sen"), cc("CC-CARGO", "Cargo", "Maya Sen"),
      cc("CC-CORP", "Corporate services", "Arjun Rao"),
      pc("PC-DOM", "Domestic network", "Maya Sen"), pc("PC-INTL", "International network", "Maya Sen"), pc("PC-CARGO", "Cargo", "Maya Sen"),
      pc("PC-HOLIDAYS", "Aster Holidays", "Maya Sen"), pc("PC-LOYALTY", "Aster Miles loyalty programme", "Maya Sen"),
    ],
    parties: [
      party("bsp", "Agency sales settlement (IATA BSP, synthetic)", "customer", 15), party("gateway", "PayStream Payment Gateway Pvt Ltd", "customer", 3, "27"),
      party("f-globe", "Globe Freight Forwarders Pvt Ltd", "customer", 30, "27"), party("f-swift", "Swift Cargo Logistics LLP", "customer", 30, "07"),
      party("f-himalaya", "Himalaya Express Couriers Ltd", "customer", 30, "09"),
      party("ic-holdings", "Aster Holdings Ltd", "both", 30), party("ic-capital", "Aster Capital Markets Ltd", "both", 30),
      party("v-fuel-bharat", "Bharat Aviation Fuels Ltd", "vendor", 15, "27", "194Q"), party("v-fuel-western", "Western Petro Aviation Ltd", "vendor", 15, "24", "194Q"),
      party("v-airports", "Metro Airports Infrastructure Ltd", "vendor", 15, "07", "194C"), party("v-nav", "Skyways Navigation Services Ltd", "vendor", 30, "07", "194C"),
      party("v-mro", "AeroTech MRO Services Pvt Ltd", "vendor", 30, "36", "194J"), party("v-spares", "Aero Components Supply Ltd", "vendor", 45, "29", "194C"),
      party("v-catering", "SkyChef Catering Pvt Ltd", "vendor", 30, "07", "194C"), party("v-gds", "Travelink Distribution Systems Pvt Ltd", "vendor", 30, "27", "194H"),
      party("v-ads", "Brightline Media Pvt Ltd", "vendor", 30, "27", "194C"), party("v-dmc", "Globetrot DMC Services Pvt Ltd", "vendor", 15, "27", "194C"),
      party("v-lessor", "Emerald Aviation Leasing DAC", "vendor", 0, undefined, "195"), party("v-oem", "Aerostar Aircraft Industries SAS", "vendor", 0),
      party("v-gse", "Groundline Equipment Pvt Ltd", "vendor", 30, "07", "194C"), party("v-insurer", "Shield General Insurance Co Ltd", "vendor", 7, "27"),
      party("v-hangar", "Dwarka Aviation Estates Pvt Ltd", "vendor", 15, "07", "194I"), party("v-it", "Cloudnine Technologies Pvt Ltd", "vendor", 30, "29", "194J"),
      party("v-audit", "Sharma Deshpande & Co, Chartered Accountants", "vendor", 30, "27", "194J"), party("v-training", "Aerostar Training Academy Pvt Ltd", "vendor", 30, "36", "194J"),
    ],
  };
})();

export const COMPANIES = [HOLDING, BANK, AIRLINE] as const;

/** TDS rates by section (basis points) as used in the demo; 194Q applies from 1 July 2021. */
export const TDS_BP: Record<string, number> = { "194C": 200, "194J": 1000, "194JT": 200, "194I": 1000, "194H": 500, "194Q": 10, "195": 1000, "194A": 1000, "192": 1100 };
/** Enacted rate under s.115BAA including surcharge and cess (25.168%); 34.944% before FY2019-20. */
export const taxRateBp = (fy: number) => (fy >= 3 ? 2517 : 3494);

/** Equity of Aster Airways at acquisition (1 April 2016): what the consolidation eliminates against the holding's cost. */
export const AIRLINE_ACQUISITION = { date: "2016-04-01", costPaise: cr(1950), ownershipBp: 7600, capital: cr(2000), retained: cr(460) };
export const BANK_FORMATION = { date: "2016-04-01", costPaise: cr(500), capital: cr(500) };
