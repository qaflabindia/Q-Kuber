import { describe, expect, it } from "vitest";
import { MemoryLedgerData, computeStatements, loadMappings } from "@kuber/reporting";

async function report(purchase: "compound" | "cash" | "split", comparative = false) {
  const data = new MemoryLedgerData({ accounts: [
    { accountId: "BANK", name: "Bank", nature: "asset", taxonomyTag: "BS.cash" },
    { accountId: "PPE", name: "Equipment", nature: "asset", taxonomyTag: "BS.ppe" },
    { accountId: "LOAN", name: "Loan", nature: "liability", taxonomyTag: "BS.long_term_borrowings" },
    { accountId: "EQ", name: "Capital", nature: "equity", taxonomyTag: "BS.capital" },
  ], journals: [
    { journalId: "opening", date: "2026-03-31", lines: [{ accountId: "BANK", amount: "10000" }, { accountId: "EQ", amount: "-10000" }] },
    { journalId: "purchase", date: "2026-04-01", lines: [{ accountId: "PPE", amount: purchase === "split" ? "5000" : "10000" }, { accountId: "BANK", amount: purchase === "cash" ? "-10000" : "-5000" }, ...(purchase === "compound" ? [{ accountId: "LOAN", amount: "-5000" }] : [])] },
    ...(purchase === "split" ? [{ journalId: "noncash-purchase", date: "2026-04-01", lines: [{ accountId: "PPE", amount: "5000" }, { accountId: "LOAN", amount: "-5000" }] }] : []),
  ] });
  return computeStatements(data, { tenantId: "t", bookId: "b", book: { framework: "AS", basis: "statutory", fiscalYearStartMonth: 4 }, mapping: loadMappings()[0]!, periods: [{ from: "2026-04-01", to: "2026-04-30" }, ...(comparative ? [{ from: "2026-03-01", to: "2026-03-31" }] : [])], certifications: [null, null] });
}

describe("cash-flow attribution", () => {
  it("withholds both methods for a partly loan-financed equipment purchase", async () => {
    const r = await report("compound", true);
    expect(r.statements.cashFlow.status).toBe("unavailable");
    expect(r.statements.cashFlow.reasons.join(" ")).toMatch(/purchase.*cash.*attribution/i);
    expect(r.statements.cashFlow.rows.every(row => row.amounts[0] === null)).toBe(true);
    expect(r.statements.cashFlow.columns[1]!.status).not.toBe("unavailable");
    expect(r.statements.cashFlow.checks.some(check => check.column === "current")).toBe(false);
    expect(r.statements.notes.rows.some(row => row.key === "note:noncash-none")).toBe(false);
    expect(r.statements.notes.rows.some(row => row.text?.includes("purchase") && row.text.includes("unresolved"))).toBe(true);
    expect(r.statements.balanceSheet.status).not.toBe("unavailable");
  });
  it("retains an unambiguous cash-only equipment payment", async () => {
    const r = await report("cash");
    expect(r.statements.cashFlow.status).not.toBe("unavailable");
    expect(r.statements.cashFlow.rows.find(row => row.key === "cf:investing")!.amounts[0]).toBe("-10000");
    expect(r.statements.cashFlow.rows.find(row => row.key === "cfd:investing")!.amounts[0]).toBe("-10000");
  });
  it("reports only the cash leg when equipment funding is split into attributable journals", async () => {
    const r = await report("split");
    const cf = r.statements.cashFlow;
    expect(cf.status).not.toBe("unavailable");
    for (const key of ["cf:investing", "cfd:investing", "cf:net"]) {
      expect(cf.rows.find(row => row.key === key)!.amounts[0]).toBe("-5000");
    }
    for (const key of ["cf:financing", "cfd:financing"]) {
      expect(cf.rows.find(row => row.key === key)!.amounts[0]).toBe("0");
    }
    expect(cf.checks.every(check => check.ok)).toBe(true);
    expect(r.statements.notes.rows.find(row => row.key === "note:noncash:noncash-purchase")!.amounts[0]).toBe("5000");
    expect(r.statements.notes.rows.some(row => row.key === "note:noncash-none" || row.key === "note:noncash-unresolved")).toBe(false);
  });
});
