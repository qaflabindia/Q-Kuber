/**
 * Rate files and feeds (FIN-FX-03). Two formats are read:
 *   ECB      the European Central Bank's euro reference rates (eurofxref-daily.xml, -hist-90d.xml, -hist.xml):
 *            <Cube time="2026-10-30"><Cube currency="USD" rate="1.0832"/>…: units of the currency per one euro, spot
 *   CSV      date,base,quote,rate[,type]: one rate per row, a header row first (any column order); type defaults to spot
 * A rate is validated as it is read (date, ISO codes, positive with up to 10 decimals); a bad row is reported, not guessed.
 */
import { RATE_PATTERN, isIsoDate } from "@kuber/contracts";
import type { RateType } from "./rates.ts";

export interface RateInput { date: string; base: string; quote: string; rate: string; type: RateType }
export interface Parsed { rates: RateInput[]; problems: string[] }

const CCY = /^[A-Z]{3}$/;
const tidyRate = (r: string) => { const t = r.trim(); return t.includes(".") ? t.replace(/0+$/, "").replace(/\.$/, "") : t; };
function check(r: RateInput, where: string, problems: string[]) {
  if (!isIsoDate(r.date)) { problems.push(`${where}: bad date ${r.date}`); return false; }
  if (!CCY.test(r.base) || !CCY.test(r.quote) || r.base === r.quote) { problems.push(`${where}: bad currency pair ${r.base}/${r.quote}`); return false; }
  if (!RATE_PATTERN.test(r.rate) || /^0+(\.0+)?$/.test(r.rate)) { problems.push(`${where}: bad rate ${r.rate}`); return false; }
  return true;
}

export const ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";

export function parseEcb(xml: string): Parsed {
  const rates: RateInput[] = [], problems: string[] = [];
  const days = xml.split(/<Cube\s+time=/).slice(1);
  if (!days.length) problems.push("no <Cube time=…> element: not an ECB reference rate file");
  for (const day of days) {
    const date = /^["']([^"']+)["']/.exec(day)?.[1] ?? "";
    for (const m of day.matchAll(/<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["']([0-9.]+)["']\s*\/>/g)) {
      const r: RateInput = { date, base: "EUR", quote: m[1]!, rate: tidyRate(m[2]!), type: "spot" };
      if (check(r, `ECB ${date} ${m[1]}`, problems)) rates.push(r);
    }
  }
  return { rates, problems };
}

export function parseCsv(text: string): Parsed {
  const rates: RateInput[] = [], problems: string[] = [];
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = (rows.shift() ?? "").toLowerCase().split(",").map((h) => h.trim());
  const col = (n: string) => head.indexOf(n);
  if (["date", "base", "quote", "rate"].some((n) => col(n) < 0)) return { rates, problems: ["the header needs date, base, quote and rate columns (type is optional)"] };
  rows.forEach((line, i) => {
    const c = line.split(",").map((x) => x.trim());
    const type = (col("type") >= 0 ? c[col("type")] || "spot" : "spot").toLowerCase();
    if (type !== "spot" && type !== "average" && type !== "closing") { problems.push(`row ${i + 2}: type is spot, average or closing, not ${type}`); return; }
    const r: RateInput = { date: c[col("date")] ?? "", base: (c[col("base")] ?? "").toUpperCase(), quote: (c[col("quote")] ?? "").toUpperCase(), rate: tidyRate(c[col("rate")] ?? ""), type };
    if (check(r, `row ${i + 2}`, problems)) rates.push(r);
  });
  return { rates, problems };
}
