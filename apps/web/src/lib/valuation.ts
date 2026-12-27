/** Valuation & Risk screen helpers (AVM-001): browser-safe, no server imports. */

const UNITS: Record<string, string> = { currency: "currency_units", currency_units: "currency_units", amount: "currency_units", ratio: "ratio", rate: "ratio", count: "count", days: "days" };

/**
 * One assumption per line: key | value | unit | evidence class | rationale | source number (optional).
 * Units: currency, ratio, count or days. Evidence: D1 (derived from cited data), A1 (judgement) or S1 (illustrative).
 * Lines starting with # are comments. The core validates every key and value against the model.
 */
export function parseAssumptions(text: string, currency: string, sourceIds: string[]) {
  const problems: string[] = [];
  const assumptions = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((line, n) => {
    const [key = "", value = "", unit = "", evidenceClass = "", rationale = "", source = ""] = line.split("|").map((x) => x.trim());
    const u = UNITS[unit.toLowerCase()];
    if (!u) problems.push(`Line ${n + 1}: unit must be currency, ratio, count or days.`);
    const index = source ? Number(source.replace(/^#/, "")) : 0;
    if (source && !(Number.isInteger(index) && index >= 1 && index <= sourceIds.length)) problems.push(`Line ${n + 1}: source ${source} is not in the list.`);
    return { key, value, unit: u ?? unit, currency: u === "currency_units" ? currency : null, evidenceClass: evidenceClass.toUpperCase(),
      sourceId: index >= 1 && index <= sourceIds.length ? sourceIds[index - 1]! : null, rationale };
  });
  if (!assumptions.length) problems.push("Enter at least one assumption.");
  return { assumptions, problems };
}

/** Starting templates; every value is a placeholder the preparer replaces with supported figures. */
export const TEMPLATES: Record<"dcf" | "comparables" | "simulation", string> = {
  dcf: [
    "# key | value | unit | evidence (D1/A1/S1) | rationale | source # (optional)",
    "fcff.1 | 1000 | currency | A1 | Year 1 free cash flow to the firm from the business plan | 1",
    "fcff.2 | 1100 | currency | A1 | Year 2 free cash flow from the business plan | 1",
    "fcff.3 | 1200 | currency | A1 | Year 3 free cash flow from the business plan | 1",
    "discount_rate | 0.12 | ratio | A1 | WACC build-up: risk-free rate, equity risk premium, beta, size premium",
    "terminal_growth | 0.04 | ratio | A1 | Long-run nominal growth, below expected GDP growth",
    "net_debt | 500 | currency | A1 | Borrowings less cash at the valuation date | 1",
  ].join("\n"),
  comparables: [
    "# key | value | unit | evidence (D1/A1/S1) | rationale | source # (optional)",
    "subject_metric | 800 | currency | A1 | Last twelve months EBITDA | 1",
    "peer.alpha | 9.5 | ratio | D1 | EV/EBITDA from market data at the valuation date | 1",
    "peer.beta | 11.2 | ratio | D1 | EV/EBITDA from market data at the valuation date | 1",
    "peer.gamma | 10.4 | ratio | D1 | EV/EBITDA from market data at the valuation date | 1",
    "net_debt | 500 | currency | A1 | Borrowings less cash at the valuation date | 1",
    "dlom | 0.15 | ratio | A1 | Discount for lack of marketability: restricted period and volatility",
  ].join("\n"),
  simulation: [
    "# key | value | unit | evidence (D1/A1/S1) | rationale | source # (optional)",
    "fcff.1 | 1000 | currency | A1 | Year 1 free cash flow from the business plan | 1",
    "fcff.2 | 1100 | currency | A1 | Year 2 free cash flow from the business plan | 1",
    "fcff.3 | 1200 | currency | A1 | Year 3 free cash flow from the business plan | 1",
    "discount_rate | 0.12 | ratio | A1 | WACC build-up",
    "terminal_growth | 0.04 | ratio | A1 | Long-run nominal growth",
    "net_debt | 500 | currency | A1 | Borrowings less cash | 1",
    "iterations | 5000 | count | A1 | Simulation draws",
    "discount_rate_sd | 0.01 | ratio | A1 | Uncertainty in the discount rate",
    "terminal_growth_sd | 0.005 | ratio | A1 | Uncertainty in long-run growth",
    "fcff_sd | 0.15 | ratio | A1 | Uncertainty in the cash flow level",
  ].join("\n"),
};

export const STATE_LABEL: Record<string, string> = {
  PREPARED: "Inputs frozen", EXECUTED: "Awaiting review", CHALLENGED: "Challenged", ACCEPTED: "Awaiting approval", APPROVED: "Approved", SUPERSEDED: "Superseded",
};

/** "1234567.80" → "1,234,567.80" in Indian grouping for INR, Western grouping otherwise. */
export function money(value: string | null, currency: string): string {
  if (value === null) return "—";
  const [whole = "0", frac = "00"] = value.replace("-", "").split(".");
  const grouped = currency === "INR"
    ? whole.length > 3 ? `${whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${whole.slice(-3)}` : whole
    : whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${value.startsWith("-") ? "−" : ""}${currency} ${grouped}.${frac}`;
}
export const percent = (ratio: string) => `${(Number(ratio) * 100).toFixed(2)}%`;
