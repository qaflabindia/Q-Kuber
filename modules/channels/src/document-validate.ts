/**
 * Document understanding, step "Validate" (design 13.10): deterministic checks on an extraction,
 * never the model. Same `{ label, ok, blocking, detail? }` shape `voucherChecks` uses in
 * modules/ops, so a document's validation renders the same way a voucher's checks do.
 */
import { paise, sum, type DocumentValidation, type ExtractedDocument } from "@kuber/contracts";

export type DocCheck = DocumentValidation;

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The published GSTIN check-digit algorithm (mod-36 over the first 14 characters). */
export function gstinCheckDigitValid(gstin: string): boolean {
  if (!GSTIN_SHAPE.test(gstin)) return false;
  let factor = 2, total = 0;
  for (let i = 0; i < 14; i++) {
    const code = GSTIN_CHARS.indexOf(gstin[i]!);
    if (code < 0) return false;
    const d = code * factor;
    total += Math.floor(d / 36) + (d % 36);
    factor = factor === 2 ? 1 : 2;
  }
  const expected = GSTIN_CHARS[(36 - (total % 36)) % 36];
  return expected === gstin[14];
}

/** Every deterministic check for one extracted document; `Σ lines` and tax arithmetic allow ±1 paisa per line for rounding. */
export function validateExtraction(x: ExtractedDocument, openPeriod: { from: string; to: string } | null): DocCheck[] {
  const checks: DocCheck[] = [];
  const issues = {
    unclear_entry: "A bill entry could not be read reliably",
    incomplete_bill: "Part of the bill is missing",
    multiple_bills: "The source contains multiple bills",
    unsupported_currency: "The bill requires a currency conversion",
  };
  for (const issue of new Set(x.readingIssues)) checks.push({ label: issues[issue], ok: false, blocking: true });

  if (x.vendor?.gstin) {
    checks.push({ label: "Vendor GSTIN is well-formed", ok: gstinCheckDigitValid(x.vendor.gstin), blocking: false,
      detail: gstinCheckDigitValid(x.vendor.gstin) ? undefined : `${x.vendor.gstin} fails the GSTIN check digit` });
  }

  if (x.taxableValue !== undefined) {
    const linesTotal = sum(x.lines.map((l) => paise(l.amount)));
    const taxable = paise(x.taxableValue);
    const diff = linesTotal - taxable;
    checks.push({ label: "Line amounts add up to the taxable value", ok: diff >= -1n && diff <= 1n, blocking: true,
      detail: diff === 0n ? undefined : `lines total ${linesTotal}, taxable value ${taxable}, difference ${diff} paise` });
  }

  if (x.taxableValue !== undefined) {
    const taxable = paise(x.taxableValue);
    if (x.igst !== undefined) {
      checks.push(...taxLineChecks("IGST", taxable, paise(x.igst), x.lines));
    } else if (x.cgst !== undefined || x.sgst !== undefined) {
      checks.push(...taxLineChecks("CGST", taxable, paise(x.cgst ?? "0"), x.lines, 2));
      checks.push(...taxLineChecks("SGST", taxable, paise(x.sgst ?? "0"), x.lines, 2));
    }
  }

  const total = paise(x.total);
  const taxableTotal = x.taxableValue !== undefined ? paise(x.taxableValue) : sum(x.lines.map((l) => paise(l.amount)));
  const taxTotal = paise(x.igst ?? "0") + paise(x.cgst ?? "0") + paise(x.sgst ?? "0");
  const totalDiff = total - (taxableTotal + taxTotal);
  checks.push({ label: "Taxable value plus tax equals the document total", ok: totalDiff >= -1n && totalDiff <= 1n, blocking: true,
    detail: totalDiff === 0n ? undefined : `taxable + tax = ${taxableTotal + taxTotal}, total shown ${total}, difference ${totalDiff} paise` });

  if (x.docDate) {
    const inPeriod = !openPeriod || (x.docDate >= openPeriod.from && x.docDate <= openPeriod.to);
    checks.push({ label: "Document date falls in an open period", ok: inPeriod, blocking: true,
      detail: inPeriod ? undefined : `${x.docDate} is outside the open period${openPeriod ? ` (${openPeriod.from} to ${openPeriod.to})` : ""}` });
  } else {
    checks.push({ label: "Document date could be read", ok: false, blocking: true, detail: "no date was extracted" });
  }

  if (!x.lines.length) checks.push({ label: "At least one line item was read", ok: false, blocking: true });

  return checks;
}

/** A single line's rate, applied to the whole taxable value, is a proxy check when a document has one rate; `divisor` splits CGST/SGST evenly. */
function taxLineChecks(label: string, taxable: bigint, amount: bigint, lines: ExtractedDocument["lines"], divisor = 1): DocCheck[] {
  const rate = lines.find((l) => l.taxRate !== undefined)?.taxRate;
  if (rate === undefined) return [{ label: `${label} matches the rate on the lines`, ok: true, blocking: false, detail: "no per-line rate extracted to check against" }];
  const expected = (taxable * BigInt(Math.round(rate * 100)) / 10000n) / BigInt(divisor);
  const diff = amount - expected;
  return [{ label: `${label} matches ${rate}% of the taxable value`, ok: diff >= -1n && diff <= 1n, blocking: false,
    detail: diff === 0n ? undefined : `expected ~${expected}, extracted ${amount}` }];
}

/** Same vendor GSTIN and document number already posted this financial year: block, don't silently re-post (design 13.10). */
export function duplicateDocumentCheck(existing: boolean): DocCheck {
  return { label: "Not a duplicate of an already-posted document", ok: !existing, blocking: true,
    detail: existing ? "a document from this vendor with the same number is already posted this financial year" : undefined };
}

/** How sure Q-Kuber is of the extraction overall: the mean of every field confidence the model gave, penalised when it could not read the vendor at all. */
export function overallConfidence(x: ExtractedDocument): number {
  const scores = Object.values(x.fieldConfidence);
  const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0.3;
  const penalty = x.vendor ? 0 : 0.3;
  return Math.max(0, Math.min(1, mean - penalty));
}

/** Every check shown in review for one document: the deterministic validations, plus whether it could be turned into a draft at all. */
export function documentChecks(x: ExtractedDocument, draftableType: boolean, built: boolean, openPeriod: { from: string; to: string } | null): DocCheck[] {
  const checks = validateExtraction(x, openPeriod);
  if (!draftableType) checks.push({ label: "This document type can become a draft voucher", ok: false, blocking: true,
    detail: `${x.documentType} is extracted and kept, but not yet turned into a posting (see the plan's scope)` });
  else if (!built) checks.push({ label: "The book has the accounts this bill needs", ok: false, blocking: true,
    detail: "Trade payables, or GST input credit when the bill shows tax, was not found in this book's chart of accounts" });
  return checks;
}
