import { BILL_DIM, DOC_DIM, DUE_DIM } from "@kuber/gl";
import { stableId, type Line } from "@kuber/contracts";

export const quarter = { from: "2026-07-01", to: "2026-09-30" };
export const parentParties = [
  { id: "old-saffron", name: "Saffron Process Controls LLP", kind: "customer" },
  { id: "old-karst", name: "Karst Water Systems Pvt Ltd", kind: "customer" },
  { id: "old-meridian", name: "Meridian Industrial Drives Ltd", kind: "customer" },
  { id: "old-banyan", name: "Banyan Precision Castings LLP", kind: "vendor" },
  { id: "old-harbour", name: "Harbour Instrument Components Pvt Ltd", kind: "vendor" },
] as const;

export interface Posting { id: string; date: string; narration: string; voucherType: string; lines: Line[] }
export const line = (accountId: string, amount: bigint, partyId?: string, dimensions: Record<string, string> = {}): Line => ({
  accountId, amount: amount.toString(), dimensions, ...(partyId ? { partyId } : {}),
});
export const addDays = (day: string, count: number) => new Date(Date.parse(day) + count * 86_400_000).toISOString().slice(0, 10);
export const paise = (rupees: number) => BigInt(Math.round(rupees * 100));

export function months(from: string, to: string) {
  const result = [];
  for (let start = from; start <= to;) {
    const year = Number(start.slice(0, 4)), month = Number(start.slice(5, 7));
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    result.push({ start, end: end > to ? to : end, year, month });
    start = addDays(end, 1);
  }
  return result;
}

export function scenario(tenant: string, subsidiary: boolean, from: string, to: string) {
  const entries: Posting[] = [];
  function post(date: string, ref: string, narration: string, voucherType: string, lines: Line[]) {
    const id = stableId("aster-history-post", `${tenant}/${ref}`);
    const bank = lines.some((row) => row.accountId === "BANK");
    const fullNarration = `${narration} [Aster demo ${ref}]${bank ? ` UTR ${date.replaceAll("-", "")}${String(entries.length + 1).padStart(4, "0")}` : ""}`;
    entries.push({ id, date, narration: fullNarration, voucherType, lines });
    return id;
  }

  const history = months(from, to);
  const trading = history.filter((p) => p.end < quarter.from);
  let loan = paise(2_400_000);
  if (!subsidiary && trading.length) post(from, "FOUNDING-01", "Founder working-capital advance", "opening", [line("BANK", loan), line("HISTLOAN", -loan)]);
  const current = history.filter((p) => p.start > quarter.to);
  for (const [index, p] of [...(subsidiary ? [] : trading), ...current].entries()) {
    const key = p.start.slice(0, 7).replace("-", "");
    const on = (day: number) => `${p.start.slice(0, 7)}-${String(Math.min(day, Number(p.end.slice(8)))).padStart(2, "0")}`;
    const currentMonth = p.start > quarter.to;
    const ref = (prefix: string) => `${prefix}-${key}`;
    if (subsidiary) {
      const service = paise(512_450), wage = paise(238_750), support = paise(53_850);
      post(on(12), ref("MAINT"), "Regional maintenance and calibration receipts", "receipt", [line("BANK", service), line("SERVICE", -service)]);
      post(on(26), ref("FIELD-PAY"), "Field engineers and dispatch payroll", "payment", [line("WAGES", wage), line("BANK", -wage)]);
      post(p.end, ref("IC-IN"), "Engineering systems support from Aster Process Systems", "purchase", [
        line("SERVICEEXP", support), line("CREDITORS", -support, "ic-parent", { ic_ref: ref("GROUP"), [DOC_DIM]: ref("GROUP") }),
      ]);
      continue;
    }

    const scale = currentMonth ? 2.04 : 0.91 + index * 0.0094;
    const season = p.month >= 9 && p.month <= 11 ? 1.13 : p.month < 4 ? 1.07 : 0.96;
    const slowdown = p.year === 2020 && p.month >= 4 ? 0.71 : p.year === 2021 && p.month <= 6 ? 0.83 : 1;
    const revenue = paise((436_500 + ((index * 49157) % 105_600)) * scale * season * slowdown);
    const purchases = paise((178_900 + ((index * 9973) % 51_200)) * scale * (slowdown < 1 ? 0.87 : 1));
    const payroll = paise((120_100 + ((index * 451) % 22_000)) * scale);
    const rent = paise((28_300 + ((index * 647) % 7_000)) * scale);
    const customer = currentMonth ? ["rivergate", "copperleaf", "bluepeak"][p.month % 3]! : parentParties[index % 3]!.id;
    const supplier = currentMonth ? "vectra" : parentParties[3 + index % 2]!.id;
    const invoice = post(on(5), ref("INV"), "Industrial controls and field instrumentation invoiced", "sales", [
      line("DEBTORS", revenue, customer, { [DOC_DIM]: ref("INV"), [DUE_DIM]: addDays(on(5), 30) }), line("PRODUCT", -revenue),
    ]);
    const bill = post(on(11), ref("BILL"), "Direct materials and outsourced fabrication consumed", "purchase", [
      line("HISTCOST", purchases), line("CREDITORS", -purchases, supplier, { [DOC_DIM]: ref("BILL"), [DUE_DIM]: addDays(on(11), 30) }),
    ]);
    const received = revenue * BigInt(currentMonth ? 78 : 87 + index % 12) / 100n;
    const paid = purchases * BigInt(currentMonth ? 62 : 73 + index % 23) / 100n;
    post(on(22), ref("REC"), "Customer part settlement by bank transfer", "receipt", [
      line("BANK", received), line("DEBTORS", -received, customer, { [BILL_DIM]: invoice }),
    ]);
    post(on(24), ref("PAY"), "Supplier part settlement by bank transfer", "payment", [
      line("CREDITORS", paid, supplier, { [BILL_DIM]: bill }), line("BANK", -paid),
    ]);
    post(on(26), ref("OPS"), "Factory payroll and warehouse lease paid", "payment", [
      line("WAGES", payroll), line("RENT", rent), line("BANK", -payroll - rent),
    ]);
    if (currentMonth) {
      const support = paise(53_850);
      post(p.end, ref("IC-OUT"), "Engineering systems support billed to Aster Field Services", "sales", [
        line("DEBTORS", support, "ic-field", { ic_ref: ref("GROUP"), [DOC_DIM]: ref("GROUP") }), line("RECHARGE", -support),
      ]);
      continue;
    }
    const principal = index === trading.length - 1 ? loan : loan < paise(17_500) ? loan : paise(17_500);
    const interest = loan * 71n / 10_000n;
    if (principal || interest) post(p.end, ref("LOAN"), "Founder advance instalment and finance charge", "payment", [
      ...(principal ? [line("HISTLOAN", principal)] : []), ...(interest ? [line("HISTINT", interest)] : []), line("BANK", -principal - interest),
    ]);
    loan -= principal;
    const following = trading[index + 1];
    const completeOn = following ? addDays(following.start, 6) : p.end;
    post(completeOn, ref("REC-BAL"), "Customer balance settled after invoice review", "receipt", [
      line("BANK", revenue - received), line("DEBTORS", received - revenue, customer, { [BILL_DIM]: invoice }),
    ]);
    post(completeOn, ref("PAY-BAL"), "Supplier balance paid after quality clearance", "payment", [
      line("CREDITORS", purchases - paid, supplier, { [BILL_DIM]: bill }), line("BANK", paid - purchases),
    ]);
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}
