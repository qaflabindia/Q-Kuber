/**
 * Rupee amounts typed by a person, as the whole paise the core takes. Exact: digits only, no
 * floating point. Indian grouping (2,00,000), spaces and a ₹ sign are allowed; at most two decimals.
 */
export function rupeesToPaise(raw: string): string | null {
  const v = raw.replace(/[,\s₹]/g, "");
  const m = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(v);
  if (!m) return null;
  return (BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0") || "0")).toString();
}
