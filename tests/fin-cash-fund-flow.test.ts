/**
 * FIN-RPT-01 cash flow and fund flow statements under each supported reporting framework:
 *   India   AS (ICAI) with Schedule III Division I, cash flow under AS 3; Ind AS with Division II, Ind AS 7
 *   IFRS    IAS 1 / IAS 7 (interest and dividends classified as IFRS 18 requires)
 *   UK GAAP FRS 102 Section 7, Companies Act 2006 format 2
 *   US GAAP ASC 230 (interest paid and received are operating)
 * plus the fund flow statement (schedule of changes in working capital, sources and applications of funds).
 *
 * Figures come from the hand-computed golden book (modules/reporting/src/metrics/golden/company-small.json),
 * computed in memory: FY 2026-27 is the current period, FY 2025-26 the comparative.
 */
import { describe, expect, it } from "vitest";
import {
  FRAMEWORKS, MemoryLedgerData, computeStatements, loadFixture, loadMappings, mappingFor, validateMapping,
  type LedgerFixture, type StatementBundle, type StatementMapping,
} from "@kuber/reporting";

const golden = loadFixture("company-small") as LedgerFixture;
const mappings = loadMappings();
const PERIODS = [{ from: "2026-04-01", to: "2027-03-31" }, { from: "2025-04-01", to: "2026-03-31" }];

async function bundle(framework: string, fixture: LedgerFixture = golden): Promise<StatementBundle> {
  return computeStatements(new MemoryLedgerData(fixture), {
    tenantId: "t", bookId: "b", book: { framework, basis: "statutory", fiscalYearStartMonth: 4 },
    mapping: mappingFor(mappings, framework), periods: PERIODS, certifications: [null, null],
  });
}
const amt = (b: StatementBundle, st: keyof StatementBundle["statements"], key: string) => b.statements[st].rows.find((r) => r.key === key)?.amounts;
const allChecksOk = (b: StatementBundle) => Object.values(b.statements).every((s) => s.checks.every((c) => c.ok));

describe("FIN-RPT-01 reporting frameworks", () => {
  it("FIN-RPT-01 four framework families are offered, each served by a valid mapping that states its standards", () => {
    expect(new Set(FRAMEWORKS.map((f) => f.family))).toEqual(new Set(["India", "International", "United Kingdom", "United States"]));
    for (const f of FRAMEWORKS) {
      const m = mappingFor(mappings, f.label);
      expect(m?.id, f.label).toBe(f.mapping);
      expect(validateMapping(m)).toEqual([]);
      expect(m!.standards?.cashFlow, f.label).toBeTruthy();
      expect(m!.status).toBe("illustrative");                 // none is approved until a qualified accountant reviews it
    }
    expect(mappingFor(mappings, "Ind AS")!.standards!.cashFlow).toMatch(/Ind AS 7/);
    expect(mappingFor(mappings, "IFRS")!.standards!.cashFlow).toMatch(/IAS 7/);
    expect(mappingFor(mappings, "UK GAAP")!.standards!.cashFlow).toMatch(/FRS 102 Section 7/);
    expect(mappingFor(mappings, "US GAAP")!.standards!.cashFlow).toMatch(/ASC 230/);
  });

  it("FIN-RPT-01 a mapping's cash-flow classification of P&L items is validated", () => {
    const base = mappingFor(mappings, "AS (ICAI)")!;
    const bad: StatementMapping = { ...base, cashFlowTags: { "BS.cash": "investing", "PL.revenue": "cash" as never, "PL.unknown": "financing" },
      lines: base.lines.map((l) => (l.key === "PL.REVENUE" ? { ...l, cashFlow: "noncash" as const } : l)) };
    const problems = validateMapping(bad).join("; ");
    expect(problems).toMatch(/cashFlowTags.BS.cash: only profit and loss tags/);
    expect(problems).toMatch(/cashFlowTags.PL.revenue: operating, investing or financing/);
    expect(problems).toMatch(/cashFlowTags.PL.unknown: not a tag of this mapping/);
    expect(problems).toMatch(/PL.REVENUE: a P&L line's cashFlow is operating, investing or financing/);
  });

  it("FIN-RPT-01 every framework's statements balance and tie out on the golden book", async () => {
    for (const f of FRAMEWORKS) {
      const b = await bundle(f.label);
      expect(allChecksOk(b), f.label).toBe(true);
      expect(b.statements.balanceSheet.exceptions, f.label).toEqual([]);
      expect(amt(b, "cashFlow", "cf:net"), f.label).toEqual(["43000000", "65000000"]);
      expect(amt(b, "cashFlow", "cf:closing-cash"), f.label).toEqual(["108000000", "65000000"]);
      expect(amt(b, "fundFlow", "ff:wc:change"), f.label).toEqual(["79000000", "65000000"]);
      expect(amt(b, "profitAndLoss", "pl:profit"), f.label).toEqual(["73000000", "15000000"]);
    }
  });
});

describe("FIN-RPT-01 cash flow statement by standard", () => {
  it("FIN-RPT-01 AS 3, Ind AS 7, IAS 7 and FRS 102: interest received is investing, interest paid is financing", async () => {
    for (const fw of ["AS (ICAI)", "Ind AS", "IFRS", "UK GAAP"]) {
      const b = await bundle(fw);
      expect(amt(b, "cashFlow", "cf:operating"), fw).toEqual(["42000000", "15000000"]);
      expect(amt(b, "cashFlow", "cf:investing:investment-income"), fw).toEqual(["1000000", "0"]);
      expect(amt(b, "cashFlow", "cf:investing"), fw).toEqual(["1000000", "0"]);
      expect(amt(b, "cashFlow", "cf:financing:finance-costs"), fw).toEqual(["-3000000", "0"]);
      expect(amt(b, "cashFlow", "cf:financing"), fw).toEqual(["0", "50000000"]);
    }
  });

  it("FIN-RPT-01 ASC 230: interest paid and received stay in operating; dividends paid are financing", async () => {
    const b = await bundle("US GAAP");
    expect(b.statements.cashFlow.title).toMatch(/ASC 230/);
    expect(amt(b, "cashFlow", "cf:adj:finance-costs")).toBeUndefined();
    expect(amt(b, "cashFlow", "cf:operating")).toEqual(["40000000", "15000000"]);
    expect(amt(b, "cashFlow", "cf:investing")).toEqual(["0", "0"]);
    expect(amt(b, "cashFlow", "cf:financing")).toEqual(["3000000", "50000000"]);      // capital 1,00,000 − loan 50,000 − dividend 20,000
    expect(amt(b, "cashFlow", "cf:sup:interest-paid")).toEqual(["3000000", "0"]);     // ASC 230-10-50-2 disclosure
    expect(amt(b, "cashFlow", "cfd:operating")).toEqual(["40000000", "15000000"]);
  });

  it("FIN-RPT-01 income taxes: profit before tax is the starting point and taxes paid are a separate operating line", async () => {
    const taxed: LedgerFixture = {
      accounts: [...golden.accounts, { accountId: "TAX", name: "Income tax", nature: "expense", taxonomyTag: "PL.tax" },
        { accountId: "PROVTAX", name: "Provision for tax", nature: "liability", taxonomyTag: "BS.current_tax_liabilities" }],
      journals: [...golden.journals,
        { journalId: "t-1", date: "2027-03-31", lines: [{ accountId: "TAX", amount: "10000000" }, { accountId: "PROVTAX", amount: "-10000000" }] },
        { journalId: "t-2", date: "2027-03-31", lines: [{ accountId: "PROVTAX", amount: "6000000" }, { accountId: "BANK", amount: "-6000000" }] }],
    };
    for (const fw of ["AS (ICAI)", "Ind AS", "IFRS", "UK GAAP", "US GAAP"]) {
      const b = await bundle(fw, taxed);
      expect(allChecksOk(b), fw).toBe(true);
      expect(amt(b, "profitAndLoss", "pl:profit"), fw).toEqual(["63000000", "15000000"]);
      expect(amt(b, "cashFlow", "cf:pbt"), fw).toEqual(["73000000", "15000000"]);
      expect(amt(b, "cashFlow", "cf:tax"), fw).toEqual(["-10000000", "0"]);
      expect(amt(b, "cashFlow", "cf:net"), fw).toEqual(["37000000", "65000000"]);       // 4,30,000 less tax paid 60,000
      expect(amt(b, "cashFlow", "cf:sup:tax"), fw).toEqual(["10000000", "0"]);
    }
    // Ind AS: the unpaid tax sits in current tax liabilities (working capital).
    expect(amt(await bundle("Ind AS", taxed), "cashFlow", "cf:wc:CL.TAX")).toEqual(["4000000", "0"]);
  });
});

describe("FIN-RPT-01 fund flow statement", () => {
  it("FIN-RPT-01 schedule of changes in working capital and sources and applications of funds tie on the golden book", async () => {
    const b = await bundle("AS (ICAI)");
    const ff = (k: string) => amt(b, "fundFlow", k);
    // Working capital: current assets − current liabilities.
    expect(ff("ff:wc:opening")).toEqual(["65000000", "0"]);
    expect(ff("ff:wc:closing")).toEqual(["144000000", "65000000"]);
    expect(ff("ff:wc:CA.TRADE_RECEIVABLES")).toEqual(["59000000", "0"]);
    expect(ff("ff:wc:CL.TRADE_PAYABLES")).toEqual(["-15000000", "0"]);
    expect(ff("ff:wc:CL.OTHER")).toEqual(["-18000000", "0"]);
    expect(ff("ff:wc:change")).toEqual(["79000000", "65000000"]);
    // Sources: funds from operations (profit + depreciation) and new capital.
    expect(ff("ff:profit")).toEqual(["73000000", "15000000"]);
    expect(ff("ff:nonfund-adj")).toEqual(["3000000", "0"]);
    expect(ff("ff:ffo")).toEqual(["76000000", "15000000"]);
    expect(ff("ff:src:EQ.SHARE_CAPITAL")).toEqual(["10000000", "50000000"]);
    expect(ff("ff:sources")).toEqual(["86000000", "65000000"]);
    // Applications: loan repaid and dividend paid. The equipment bought with the loan is a non-fund transaction.
    expect(ff("ff:app:NCL.BORROWINGS")).toEqual(["5000000", "0"]);
    expect(ff("ff:app:EQ.RESERVES")).toEqual(["2000000", "0"]);
    expect(ff("ff:app:NCA.PPE")).toBeUndefined();
    expect(ff("ff:applications")).toEqual(["7000000", "0"]);
    expect(ff("ff:net")).toEqual(["79000000", "65000000"]);
    expect(ff("ff:check")).toEqual(["0", "0"]);
    expect(ff("ff:nonfund:g-03")).toEqual(["30000000", null]);
    expect(b.statements.fundFlow.checks.every((c) => c.ok)).toBe(true);
    expect(b.statements.fundFlow.status).toBe("preliminary");
  });

  it("FIN-RPT-01 a sale of a fixed asset is a source; a loss in operations is an application", async () => {
    const f: LedgerFixture = {
      accounts: golden.accounts,
      journals: [
        { journalId: "a-1", date: "2026-04-01", lines: [{ accountId: "BANK", amount: "100000" }, { accountId: "CAPITAL", amount: "-100000" }] },
        { journalId: "a-2", date: "2026-04-02", lines: [{ accountId: "PPE", amount: "80000" }, { accountId: "BANK", amount: "-80000" }] },
        { journalId: "a-3", date: "2026-06-01", lines: [{ accountId: "RENT", amount: "30000" }, { accountId: "BANK", amount: "-30000" }] },
        { journalId: "a-4", date: "2026-09-01", lines: [{ accountId: "BANK", amount: "20000" }, { accountId: "PPE", amount: "-20000" }] },
      ],
    };
    const b = await bundle("IFRS", f);
    const ff = (k: string) => amt(b, "fundFlow", k)?.[0];
    expect(ff("ff:ffo")).toBe("0");
    expect(ff("ff:ffo-lost")).toBe("30000");
    expect(ff("ff:src:EQ.SHARE_CAPITAL")).toBe("100000");
    expect(ff("ff:src:NCA.PPE")).toBe("20000");                 // the sale and the purchase are each shown in full
    expect(ff("ff:app:NCA.PPE")).toBe("80000");
    expect(ff("ff:sources")).toBe("120000");
    expect(ff("ff:applications")).toBe("110000");
    expect(ff("ff:net")).toBe("10000");
    expect(ff("ff:wc:change")).toBe("10000");
    expect(b.statements.fundFlow.checks.every((c) => c.ok)).toBe(true);
  });

  it("FIN-RPT-01 without a mapping the fund flow statement is unavailable, never zeros", async () => {
    const b = await bundle("Something else");
    expect(b.statements.fundFlow.status).toBe("unavailable");
    expect(b.statements.fundFlow.rows.every((r) => r.amounts.every((a) => a === null))).toBe(true);
  });
});
