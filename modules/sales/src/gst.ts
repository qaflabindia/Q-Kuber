/**
 * GST on outward supplies, pure (CGST Act 2017, IGST Act 2017, CGST Rules 2017 r.46 and r.53).
 *
 *   Place of supply   for goods, where delivery ends (IGST Act s.10); a registered customer's state is the first two digits
 *                     of its GSTIN unless goods are delivered elsewhere; an export is "96" (outside India).
 *   Tax               within one state, CGST and SGST at half the rate each; between states, an export with payment, or a
 *                     supply to an SEZ, IGST at the full rate (IGST Act s.7(5), s.16); an export or SEZ supply under a
 *                     letter of undertaking is zero rated with no tax.
 *   Numbers           consecutive within a financial year (1 April to 31 March), unique, at most 16 characters (r.46(b)).
 */
export type SupplyType = "domestic" | "export_lut" | "export_igst" | "sez_lut" | "sez_igst";
export const SUPPLY_TYPES: readonly SupplyType[] = ["domestic", "export_lut", "export_igst", "sez_lut", "sez_igst"];
/** Rates notified for goods and services, in basis points (0.1%, 0.25%, 1%, 1.5%, 3%, 5%, 6%, 12%, 18%, 28%, 40%). */
export const GST_RATES_BP: readonly number[] = [0, 10, 25, 100, 150, 300, 500, 600, 1200, 1800, 2800, 4000];
export const OUTSIDE_INDIA = "96";

export const STATE_CODES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana", "07": "Delhi", "08": "Rajasthan",
  "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland", "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya",
  "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory", "96": "Outside India",
};

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
/** A GSTIN of the right shape, a known state and the published mod-36 check digit. */
export function gstinValid(gstin: string): boolean {
  if (!GSTIN_SHAPE.test(gstin) || !STATE_CODES[gstin.slice(0, 2)] || gstin.startsWith("96")) return false;
  let factor = 2, total = 0;
  for (let i = 0; i < 14; i++) {
    const d = GSTIN_CHARS.indexOf(gstin[i]!) * factor;
    total += Math.floor(d / 36) + (d % 36);
    factor = factor === 2 ? 1 : 2;
  }
  return GSTIN_CHARS[(36 - (total % 36)) % 36] === gstin[14];
}

/** HSN for goods (4, 6 or 8 digits) or SAC for services (6 digits from 99), at least `minDigits` long (r.46, notification 78/2020). */
export const hsnValid = (code: string, minDigits: 4 | 6) => /^(\d{4}|\d{6}|\d{8})$/.test(code) && code.length >= minDigits;
export const isService = (code: string) => code.startsWith("99");

/** "18" or "0.25" (percent) as basis points, or null when it is not a notified rate. */
export function rateBp(percent: string | number): number | null {
  const m = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(String(percent).trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return GST_RATES_BP.includes(bp) ? bp : null;
}

const half = (n: bigint, d: bigint) => (n >= 0n ? (n + d / 2n) / d : -((-n + d / 2n) / d));
/** Tax on a taxable value: CGST and SGST at half the rate each within a state, IGST otherwise; nil when zero rated. */
export function taxOn(taxable: bigint, bp: number, inter: boolean, zeroRated: boolean) {
  if (zeroRated || bp === 0) return { cgst: 0n, sgst: 0n, igst: 0n };
  if (inter) return { cgst: 0n, sgst: 0n, igst: half(taxable * BigInt(bp), 10_000n) };
  const each = half(taxable * BigInt(bp), 20_000n);
  return { cgst: each, sgst: each, igst: 0n };
}

/** Place of supply and how it is taxed. */
export function supplyOf(sellerState: string, supplyType: SupplyType, placeOfSupply: string) {
  const zeroRated = supplyType === "export_lut" || supplyType === "sez_lut";
  const inter = supplyType !== "domestic" || placeOfSupply !== sellerState;
  return { inter, zeroRated };
}

/** Indian financial year of a date: 2026-10-20 -> { label: "26-27", from: "2026-04-01", to: "2027-03-31" }. */
export function fyOf(iso: string) {
  const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)), s = m >= 4 ? y : y - 1;
  return { label: `${String(s % 100).padStart(2, "0")}-${String((s + 1) % 100).padStart(2, "0")}`, from: `${s}-04-01`, to: `${s + 1}-03-31`, start: s };
}
/** A document number: PREFIX/26-27/0001 (at most 16 characters). */
export const docNumber = (prefix: string, iso: string, seq: number) => `${prefix}/${fyOf(iso).label}/${String(seq).padStart(4, "0")}`;
/** The last day a credit note for a supply of `iso` may be issued: 30 November after the financial year ends (CGST Act s.34(2)). */
export const creditNoteDeadline = (iso: string) => `${fyOf(iso).start + 1}-11-30`;
/** B2C invoices between states above ₹1,00,000 are reported invoice by invoice (GSTR-1 table 5, from 1 August 2024). */
export const B2CL_LIMIT = 10_000_000n;
