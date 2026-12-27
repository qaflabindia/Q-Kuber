/**
 * Bank and UPI alert emails (the approved mailbox connector). An alert email carries one movement
 * in one sentence ("Rs.450.00 has been debited from your account **1234 to VPA plumber@okicici on
 * 10-11-26") surrounded by greetings, account numbers, reference numbers and footers. The chat rule
 * parser takes the first number it sees, which in an email is often an account number, so this finds
 * the sentence first and the amount by its currency marker, and only then hands a normalised line to
 * the same rules every other message capture uses.
 *
 * It returns nothing for anything that is not a completed movement: OTPs, failed or declined
 * payments, mandates and debits still to come, bills and amounts due, collect requests.
 */
export interface PaymentAlert {
  direction: "in" | "out";
  /** Rupees as written, without grouping (e.g. "25000.00"). */
  amount: string;
  /** A UPI id or name the money went to or came from, when the alert names one. */
  counterparty: string | null;
  /** The sentence the movement was read from (kept as the capture's narration). */
  sentence: string;
}

const SKIP = /\b(otp|one[- ]time password|verification code|failed|declined|unsuccessful|not been processed|could not be|will be debited|to be debited|scheduled|upcoming|is due|are due|due date|due on|minimum amount|total amount due|payment request|collect request|requested (?:money|₹|rs|inr)|mandate (?:created|registered|request))\b/i;
const AMOUNT = /(?:₹|\brs\.?|\binr)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i;
const OUT = /\b(debited|spent|paid|sent|withdrawn|transferred|purchase|txn of|transaction of)\b/i;
const IN = /\b(credited|received|deposited|refunded|refund of)\b/i;
const VPA = /\b([a-z0-9][a-z0-9._-]{1,63}@[a-z][a-z0-9]{1,31})\b/i;

/** Plain text: tags dropped, entities for the common characters decoded, whitespace collapsed. */
export function alertText(raw: string): string {
  return raw.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&#8377;|&#x20b9;/gi, "₹").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/​/g, "").replace(/[ \t\r\f\v]+/g, " ").replace(/\n\s*/g, "\n").trim();
}

function sentences(text: string): string[] {
  // Split on full stops that end a sentence (not "Rs.450" or "A/c no. 1234"), line breaks and semicolons.
  return text.split(/\n|;|(?<!\b(?:rs|no|a\/c|ac|inr|ref|txn|upi|info|dt|vpa))\.(?=\s+[A-Z])/i).map((s) => s.trim()).filter(Boolean);
}

export function extractPaymentAlert(subject: string, body: string): PaymentAlert | null {
  const text = alertText(body);
  if (SKIP.test(subject) || SKIP.test(text.slice(0, 2000))) return null;
  for (const s of [...sentences(text), subject.trim()]) {
    const a = AMOUNT.exec(s);
    if (!a) continue;
    const out = OUT.test(s), inn = IN.test(s);
    if (!out && !inn) continue;
    // "debited from your account and credited to X" is money out; a credit alone is money in.
    const direction = out && /\bdebited\b/i.test(s) ? "out" : inn && !/\b(paid|sent|spent|withdrawn)\b/i.test(s) ? "in" : "out";
    const amount = a[1]!.replace(/,/g, "");
    if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount) || Number(amount) <= 0) continue;
    const vpa = VPA.exec(s.replace(/\S+@(?:gmail|yahoo|outlook|hotmail)\.\S+/gi, " "))?.[1]?.toLowerCase() ?? null;
    const name = /\b(?:to|towards|at|from|by)\s+(?:vpa\s+|merchant\s+|beneficiary\s+)?([A-Za-z][A-Za-z0-9 .&'-]{1,40}?)(?=\s+(?:on|ref|via|using|upi|for|with|avl|available|a\/c|account|if|is|has)\b|[.,;(]|$)/i.exec(s)?.[1]?.trim() ?? null;
    const counterparty = vpa ?? (name && !/^(your|the|a\/c|account|ac|card|bank)\b/i.test(name) ? name : null);
    return { direction, amount, counterparty, sentence: s.slice(0, 500) };
  }
  return null;
}
