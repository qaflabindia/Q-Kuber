/** A supplied example is scoped to its input. This service has no Cell, tool,
 * model, history or catalogue access. Do not reinterpret unrecognised data as an instruction. */
import { parseAmount, formatINR } from "@kuber/contracts";
import { preview as ledger, previewPayables } from "./ap-ar-r2r.ts";
import { preview as treasury } from "./treasury-tax-fpa.ts";
import { preview as assets } from "./assets-payroll.ts";
import { preview as controls } from "./audit-data.ts";

const heading = /^read[- ]only preview for April 2026 in INR\.\s*Use only the supplied example\.\s*Do not post, send or change anything\.\s*/i;
/** A single bank-only movement. Require explicit currency, direction and three
 * amounts in source order. Extra adjustments must use the itemised worksheet. */
function reconcile(text: string): string | null {
  const rows = [...text.matchAll(/(?:\binr\s*|₹\s*)(\d+(?:\.\d{1,2})?)(?!\w|[.,]\d)/gi)];
  if (rows.length !== 3 || rows.some(m=>m[1]!.length>18)) return null;
  const [a,b,c] = rows as [RegExpMatchArray, RegExpMatchArray, RegExpMatchArray];
  const left = text.slice(0,a.index), between = text.slice(a.index!+a[0].length,b.index);
  const movement = text.slice(b.index!+b[0].length);
  const bank = /\bstatement(?: closing)?(?: balance)?\s*$/i.test(left) && /^\s*(?:with|less|minus)\s+ledger(?: balance)?\s*$/i.test(between);
  const arithmetic = /\bdifference between\s*$/i.test(left) && /^\s*and\s*$/i.test(between);
  if (!bank && !arithmetic) return null;
  const directions = [...movement.matchAll(/\b(deposit|withdrawal|inflow|outflow)\b/gi)];
  if (directions.length !== 1 || !/\b(?:bank-only|already on the statement but missing in the ledger|explained by)\b/i.test(movement)) return null;
  // Do not turn unlabelled amounts or negated explanations into a cleared balance.
  if (/\d|\b(?:not|unverified|uncertain|except|excluding|reversed|pending)\b/i.test(movement.replace(c[0],""))) return null;
  const difference = parseAmount(a[1]!) - parseAmount(b[1]!);
  const adjustment = parseAmount(c[1]!) * (/^(deposit|inflow)$/i.test(directions[0]![0]) ? 1n : -1n);
  const residual = difference - adjustment;
  return (bank ? "Statement less ledger " : "First less second ") + formatINR(difference) +
    ". Signed movement " + formatINR(adjustment) + ". Unexplained residual " + formatINR(residual) +
    (residual === 0n ? ". Explained, subject to source verification." : ". Investigate before clearing.");
}
export function financePreview(text: string): string | null {
  const data = text.trim().replace(heading, "");
  if(!data || data.length > 4000) return null;
  if (data === text.trim() && /^read[- ]only preview\b/i.test(data)) {
    if (!/^read[- ]only preview(?: for [a-z]+ \d{4})? in INR[.!?]\s/i.test(data)) return null;
    return previewPayables(data);
  }
  return reconcile(data) ?? ledger(data) ?? treasury(data) ?? assets(data) ?? controls(data);
}
