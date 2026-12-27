/** Canonical financial-statement identities shared by API, web, reporting and operations. */
export const FINANCIAL_STATEMENT_CATALOG = [
  { key: "balanceSheet", route: "balance-sheet", label: "Position statement" },
  { key: "profitAndLoss", route: "profit-and-loss", label: "Activity statement" },
  { key: "cashFlow", route: "cash-flow", label: "Cash flow statement" },
  { key: "fundFlow", route: "fund-flow", label: "Fund flow statement" },
  { key: "equity", route: "equity", label: "Changes in equity / accumulated funds" },
  { key: "notes", route: "notes", label: "Notes" },
] as const;

export type FinancialStatementKey = (typeof FINANCIAL_STATEMENT_CATALOG)[number]["key"];
export type FinancialStatementRoute = (typeof FINANCIAL_STATEMENT_CATALOG)[number]["route"];
