/**
 * Read-only exercises for human-entered worksheet data. No book or provider is opened.
 * Each instruction has an explicit labelled schema. Reject ambiguous or unused fields.
 * Money uses the same integer minor units and rate conversions as the ledger.
 */
import { divRound, formatForeign, parseAmount, parseForeign, toBookMinor } from "@kuber/contracts";

function requireData(condition: unknown): asserts condition {
  if (!condition) throw new RangeError("Invalid worksheet");
}
function money(s: string, signed = false) {
  requireData((signed ? /^-?\d{1,16}(?:\.\d{1,2})?$/ : /^\d{1,16}(?:\.\d{1,2})?$/).test(s));
  return parseAmount(s);
}
function count(s: string) {
  requireData(/^\d{1,8}$/.test(s));
  return Number(s);
}
function day(s: string) {
  const n = count(s);
  requireData(n >= 1 && n <= 30);
  return n;
}
const fmt = (n: bigint) => (n < 0n ? "-" : "") + (n < 0n ? -n : n).toString().padStart(3, "0").replace(/(..)$/, ".$1").replace(/\.00$/, "");
const pct = (part: bigint, base: bigint) => base === 0n ? "undefined" : fmt(divRound(part * 10000n, base)) + "%";
const effect = (n: bigint) => n > 0n ? "adverse" : n < 0n ? "favourable" : "on budget";
const total = (amounts: bigint[]) => amounts.reduce((a, b) => a + b, 0n);
const list = (ids: string[]) => ids.join(", ") || "none";
function unique(ids: string[]) { requireData(new Set(ids).size === ids.length); }

type Rows = { 2: [string, string], 3: [string, string, string], 4: [string, string, string, string], 5: [string, string, string, string, string]; };
class Fields {
  private values = new Map<string, string>();
  constructor(source: string) {
    for (const part of source.split(";")) {
      const [key, value, extra] = part.split(":").map(x => x.trim());
      requireData(key && value && extra === undefined && !this.values.has(key));
      this.values.set(key, value);
    }
  }
  private take(key: string) {
    const value = this.values.get(key);
    requireData(value);
    this.values.delete(key);
    return value;
  }
  words(key: string) {
    const words = this.take(key).split(/\s+/);
    requireData(words.every(s => /^[\w./-]{1,40}$/.test(s)));
    return words;
  }
  value(key: string) {
    const words = this.words(key);
    requireData(words.length === 1);
    return words[0]!;
  }
  amount(key: string) { return money(this.value(key)); }
  rows<N extends keyof Rows>(key: string, n: N): Rows[N][] {
    return this.take(key).split(",").map(row => {
      const fields = row.trim().split(/\s+/);
      requireData(fields.length === n && fields.every(s => /^[\w./-]{1,40}$/.test(s)));
      return fields as Rows[N];
    });
  }
  row<N extends keyof Rows>(key: string, n: N) {
    const rows = this.rows(key, n);
    requireData(rows.length === 1);
    return rows[0]!;
  }
  done() { requireData(this.values.size === 0); }
}

const instructions = new Map<string, (f: Fields) => string>([
  ["Find the final bank statement", f => {
    const account = f.value("Account"), month = f.value("Month");
    const found = f.rows("Index (id account month state)", 4).filter(([, a, m, s]) => a === account && m === month && s === "final");
    return found.length === 1 ? `${found[0]![0]} for ${account}` : `${account} pending. Request one final statement for ${month}.`;
  }],
  ["Reconcile bank and ledger by reference and signed amount", f => {
    const account = f.value("Account"), start = money(f.value("Opening"), true);
    const entries = (key: string) => f.rows(key, 2).map(([id, a]) => ({ id, amount: money(a, true) }));
    const bank = entries("Bank"), ledger = entries("Ledger"), open = [...ledger], unmatched: string[] = [];
    const duplicate = new Set<string>();
    for (const rows of [bank, ledger]) {
      const seen = new Set<string>();
      for (const { id } of rows) { if (seen.has(id)) duplicate.add(id); seen.add(id); }
    }
    let common: bigint = start;
    for (const { id, amount } of bank) {
      const i = open.findIndex(e => e.id === id && e.amount === amount);
      if (i < 0) unmatched.push(id);
      else { open.splice(i, 1); common += amount; }
    }
    const b = start + total(bank.map(e => e.amount)), l = start + total(ledger.map(e => e.amount));
    const summary = `${account}. Statement ${fmt(b)}, ledger ${fmt(l)}. Bank-only ${list(unmatched)}. Ledger-only ${list(open.map(e => e.id))}.`;
    if (duplicate.size) return `${summary} Hold duplicate references ${list([...duplicate])}. Residual ${fmt(b - l)}. Verify transaction IDs.`;
    if (open.some(e => unmatched.includes(e.id))) return `${summary} Amount mismatch. Review before clearing.`;
    return `${summary} Adjusted balance ${fmt(b + l - common)} assuming both sets of unmatched entries are valid.`;
  }],
  ["Report available cash using same-day balances", f => {
    const cutoff = day(f.value("April day")), rows = f.rows("Accounts (id day balance restricted)", 4);
    unique(rows.map(r => r[0]));
    let gross = 0n, restricted = 0n;
    const stale: string[] = [];
    for (const [id, d, b, r] of rows) {
      if (day(d) !== cutoff) stale.push(id);
      else { gross += money(b, true); restricted += money(r); }
    }
    return stale.length ? `Confirmed balances ${fmt(gross)}. Missing or stale balances for ${list(stale)}. Combined total pending.`
      : `Gross ${fmt(gross)}, restricted ${fmt(restricted)}, available ${fmt(gross - restricted)}.`;
  }],
  ["Forecast cash for confirmed dates only", f => {
    const [a, b] = f.row("April days inclusive", 2), start = day(a), end = day(b), opening = money(f.value("Opening"), true);
    requireData(start <= end);
    const rows = f.rows("Flows (id day signed amount)", 3), included: string[] = [], excluded: string[] = [];
    unique(rows.map(r => r[0]));
    let movement = 0n;
    for (const [id, d, m] of rows) {
      const amount = money(m, true);
      if (d === "unknown") excluded.push(id + " needs a date");
      else if (day(d) < start || day(d) > end) excluded.push(id);
      else { movement += amount; included.push(id); }
    }
    return `Included ${list(included)}. Net ${fmt(movement)}. Closing ${fmt(opening + movement)}. Excluded ${list(excluded)}.`;
  }],
  ["Preview approved payments to verified beneficiaries", f => {
    const batch = f.value("Batch"), rows = f.rows("Payments (id amount approval beneficiary)", 4);
    const selected: string[] = [], excluded: string[] = [], seen = new Set<string>();
    let sum = 0n;
    for (const [id, a, state, beneficiary] of rows) {
      if (seen.has(id)) return `${batch} on hold. Duplicate instruction ${id}. Confirm the authoritative instruction.`;
      seen.add(id);
      const amount = money(a);
      if (state === "approved" && beneficiary === "verified" && amount > 0n) { selected.push(id + " " + fmt(amount)); sum += amount; }
      else excluded.push(id + " " + state + " " + beneficiary);
    }
    return `${batch} preview. ${selected.length} rows: ${list(selected)}. Control total ${fmt(sum)}. Excluded ${list(excluded)}.`;
  }],
  ["Translate net FX exposure to INR", f => {
    const rows = f.rows("Positions (currency receivable payable rate)", 4);
    unique(rows.map(r => r[0]));
    let net = 0n, incomplete = false;
    const lines = rows.map(([currency, ar, ap, rate]) => {
      requireData(/^[A-Z]{3}$/.test(currency) && !ar.startsWith("-") && !ap.startsWith("-"));
      const balance = parseForeign(ar, currency) - parseForeign(ap, currency);
      const text = formatForeign(balance, currency).replaceAll(",", "").replace(/\.00$/, "");
      if (rate === "unknown") { incomplete = true; return text + " needs a rate"; }
      const translated = toBookMinor(balance, currency, rate);
      net += translated;
      return text + " = INR " + fmt(translated);
    });
    return lines.join(". ") + (incomplete ? ". Combined exposure pending." : ". Net INR " + fmt(net) + ".");
  }],
  ["Calculate a loan instalment with interest on opening principal", f => {
    const loan = f.value("Loan"), opening = f.amount("Opening"), rate = f.amount("Monthly percent"), due = f.amount("Principal due");
    if (due > opening) return `${loan} on hold. Principal exceeds balance by ${fmt(due - opening)}. Review terms.`;
    const interest = divRound(opening * rate, 10000n);
    return `${loan}. Interest ${fmt(interest)}, instalment ${fmt(interest + due)}, closing principal ${fmt(opening - due)}.`;
  }],
  ["Check the bank fee against the April tariff", f => {
    const id = f.value("Fee"), expected = BigInt(count(f.value("Transfers"))) * f.amount("Per transfer"), charged = f.amount("Charged");
    return f.value("Tariff month") !== "April" ? `${id} unverified. Request April tariff.` :
      `${id}. Expected ${fmt(expected)}. ${charged >= expected ? "Overcharge " + fmt(charged - expected) : "Undercharge " + fmt(expected - charged)}.`;
  }],
  ["Reconcile sample GST credits using stated eligibility", f => {
    const claim = f.amount("Claim"), rows = f.rows("Credits (invoice amount status)", 3);
    unique(rows.map(r => r[0]));
    let eligible = 0n, blocked = 0n;
    const hold: string[] = [], blockedIds: string[] = [];
    for (const [id, a, status] of rows) {
      const tax = money(a);
      if (status === "eligible") eligible += tax;
      else if (status === "blocked") { blocked += tax; blockedIds.push(id); }
      else hold.push(id + " " + fmt(tax));
    }
    return `Eligible ${fmt(eligible)}. Blocked ${fmt(blocked)} (${list(blockedIds)}). ` +
      (hold.length ? "Eligibility on hold for " + list(hold) + "." :
        claim >= eligible ? "Claim excess " + fmt(claim - eligible) + "." : "Unclaimed " + fmt(eligible - claim) + ".");
  }],
  ["Match synthetic GSTR-2B against purchases by supplier and invoice", f => {
    const index = (key: string) => {
      const rows = f.rows(key, 2);
      unique(rows.map(r => r[0]));
      return new Map(rows.map(([id, tax]) => { requireData(/^[\w-]+\/[\w-]+$/.test(id)); return [id, money(tax)] as const; }));
    };
    const statement = index("GSTR-2B (supplier/invoice tax)"), purchases = index("Purchases");
    const lines = [...new Set([...statement.keys(), ...purchases.keys()])].map(id => {
      const a = statement.get(id), b = purchases.get(id);
      if (a === undefined || b === undefined) return id + " unmatched in " + (a === undefined ? "GSTR-2B" : "purchases");
      return id + (a === b ? " matches" : " statement less register " + fmt(a - b));
    });
    return lines.join(". ") + ". Net difference " + fmt(total([...statement.values()]) - total([...purchases.values()])) + ".";
  }],
  ["Check sample TDS on fees only", f => {
    const id = f.value("Invoice"), fees = f.amount("Fees"), rate = f.value("Test percent"), recorded = f.amount("Withheld");
    f.amount("Excluded tax");
    if (rate === "unknown") return `${id} pending. Request the sample rate.`;
    const expected = divRound(fees * money(rate), 10000n);
    return `${id}. Expected ${fmt(expected)}. ${expected >= recorded ? "Shortfall " + fmt(expected - recorded) : "Excess " + fmt(recorded - expected)}.`;
  }],
  ["Draft a sample return net of approved reductions and credit", f => {
    const id = f.value("Return"), output = f.amount("Output tax"), [a, state] = f.row("Reduction", 2), credit = f.amount("Approved credit");
    const reduction = money(a), adjusted = output - (state === "approved" ? reduction : 0n);
    return `${id} draft. Adjusted output ${fmt(adjusted)}. Net ${fmt(adjusted - credit)}.` +
      (state === "approved" ? "" : " Reduction " + fmt(reduction) + " pending approval.");
  }],
  ["Validate sample e-invoice ID, value and mandatory vehicle", f => {
    const [invoice, x] = f.row("Invoice (id value)", 2), [bill, ref, y, vehicle] = f.row("Waybill (id invoice value vehicle)", 4);
    const diff = money(y) - money(x), missing = ["missing", "unknown", "none", "-"].includes(vehicle.toLowerCase());
    return `${invoice} and ${bill}. ID ${invoice === ref ? "matches" : "mismatch"}. Value difference ${fmt(diff)}. ` +
      (missing ? "Missing vehicle. " : "Vehicle supplied. ") + (invoice === ref && !diff && !missing ? "Checks pass." : "On hold for correction.");
  }],
  ["Track sample compliance deadlines with receipt required for closure", f => {
    const today = day(f.value("April day")), rows = f.rows("Obligations (id due-day status receipt)", 4);
    unique(rows.map(r => r[0]));
    return rows.map(([id, d, state, receipt]) => {
      const late = today - day(d);
      if (state === "complete" && !["none", "unknown", "missing", "-"].includes(receipt.toLowerCase())) return id + " closed";
      return id + (state === "complete" ? " missing receipt" : "") + (late > 0 ? " overdue by " + late + " days" : late === 0 ? " due today" : " upcoming");
    }).join(". ") + ".";
  }],
  ["Collect sample tax notice evidence for the specified company and month", f => {
    const notice = f.value("Notice"), company = f.value("Company"), month = f.value("Month"), needed = f.words("Required");
    const rows = f.rows("Index (id company month type)", 4), included: string[] = [], excluded: string[] = [], found = new Set<string>();
    unique(rows.map(r => r[0]));
    if (["unknown", "missing", "none", "-"].includes(company.toLowerCase())) return notice + " needs company confirmation. Attach none.";
    for (const [id, c, m, type] of rows) {
      if (c === company && m === month && needed.includes(type)) { included.push(id); found.add(type); }
      else excluded.push(id);
    }
    return `${notice}. Usable ${list(included)}. Exclude ${list(excluded)}. Missing ${list(needed.filter(t => !found.has(t)))}.`;
  }],
  ["Collect the latest approved budget per department", f => {
    const departments = f.words("Departments"), rows = f.rows("Submissions (department id version amount state)", 5);
    unique(departments);
    unique(rows.map(r => r[1]));
    let sum = 0n;
    const result = departments.map(d => {
      const submissions = rows.filter(([dept, , , , state]) => dept === d && state === "approved");
      if (!submissions.length) return d + " missing approved submission";
      const latest = Math.max(...submissions.map(r => count(r[2]))), options = submissions.filter(r => count(r[2]) === latest);
      if (options.length > 1) return d + " version conflict on hold";
      const row = options[0]!;
      sum += money(row[3]);
      return d + " " + row[1];
    });
    return result.join(". ") + ". Accepted total " + fmt(sum) + ".";
  }],
  ["Compare expense actual minus budget", f => {
    const id = f.value("Centre"), actual = f.amount("Actual"), budget = f.amount("Budget"), diff = actual - budget;
    return `${id} variance ${fmt(diff)}, ${pct(diff, budget)}, ${effect(diff)}.` + (budget === 0n ? " Confirm zero budget." : "");
  }],
  ["Flag expense variances strictly above the absolute threshold", f => {
    const limit = f.amount("Threshold"), rows = f.rows("Lines (department actual budget)", 3);
    unique(rows.map(r => r[0]));
    const result: string[] = [];
    for (const [d, a, b] of rows) {
      const actual = money(a);
      if (b === "unknown") { result.push(d + " needs budget"); continue; }
      const diff = actual - money(b);
      if (diff > limit || diff < -limit) result.push(d + " " + fmt(diff) + " " + effect(diff));
      else result.push(d + " within threshold");
    }
    return result.join(". ") + ".";
  }],
  ["Forecast May and June revenue with monthly compounding", f => {
    const id = f.value("Template"), base = f.value("April revenue"), factor = 10000n + money(f.value("Growth percent"), true);
    requireData(factor >= 0n);
    if (base === "unknown") return `${id} pending. Request April revenue.`;
    const may = divRound(money(base) * factor, 10000n), june = divRound(may * factor, 10000n);
    return `${id}. May ${fmt(may)}, June ${fmt(june)}, combined ${fmt(may + june)}.`;
  }],
  ["Prepare a draft MIS showing operating and pre-tax profit", f => {
    const id = f.value("Pack"), net = f.amount("Revenue") - f.amount("Expenses"), interest = f.amount("Interest"), treatment = f.value("Interest treatment");
    if (!["separate", "included"].includes(treatment)) return id + " pending. Confirm interest treatment.";
    const operating = net + (treatment === "included" ? interest : 0n);
    return `${id}. Operating profit ${fmt(operating)}, interest ${fmt(interest)}, pre-tax profit ${fmt(operating - interest)}.`;
  }],
  ["Calculate gross profit and margin on net sales", f => {
    const id = f.value("Metric"), sales = f.amount("Net sales"), profit = sales - f.amount("Direct cost");
    return `${id}. Gross profit ${fmt(profit)}, gross margin ${pct(profit, sales)}.`;
  }],
  ["Consolidate expenses removing only confirmed internal recharges", f => {
    const departments = f.rows("Departments", 2), rows = f.rows("Recharges (id payer provider amount status)", 5);
    const names = departments.map(r => r[0]);
    unique(names);
    unique(rows.map(r => r[0]));
    const gross = total(departments.map(r => money(r[1]))), held: string[] = [], removed: string[] = [];
    let elimination = 0n;
    for (const [id, payer, provider, a, status] of rows) {
      if (payer === provider || !names.includes(payer) || !names.includes(provider) || status !== "confirmed") held.push(id);
      else { elimination += money(a); removed.push(id); }
    }
    requireData(elimination <= gross);
    return `Gross ${fmt(gross)}. Eliminate ${fmt(elimination)} (${list(removed)}). ` +
      (held.length ? "Consolidation pending confirmation of " + list(held) + "." : "Consolidated " + fmt(gross - elimination) + ".");
  }],
  ["Draft two management slide headlines for revenue growth and operating margin using approved data", f => {
    const [march, m, mState] = f.row("March revenue (pack amount state)", 3), [april, a, aState] = f.row("April revenue", 3), [profit, p, pState] = f.row("April operating profit", 3);
    if (aState !== "approved" || a === "unknown") return "Revenue growth and operating margin pending approved April revenue.";
    const sales = money(a);
    let growth = "pending approved March figures";
    if (mState === "approved" && m !== "unknown") {
      const prior = money(m);
      growth = fmt(sales - prior) + " (" + pct(sales - prior, prior) + ") versus " + march;
    }
    const margin = pState === "approved" && p !== "unknown" ? pct(money(p, true), sales) + " (" + profit + ")" : "pending approved profit";
    return `1. April revenue ${fmt(sales)} (${april}), growth ${growth}.\n2. April operating margin ${margin}.`;
  }],
]);

export function preview(text: string): string | null {
  const separator = text.indexOf(". ");
  if (separator < 0) return null;
  const handle = instructions.get(text.slice(0, separator).trim());
  if (!handle) return null;
  try {
    requireData(text.length <= 4000);
    const fields = new Fields(text.slice(separator + 2));
    const answer = handle(fields);
    fields.done();
    return answer;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return "Review required. Check the field labels, unique references, dates and amounts against the Help example.";
  }
}
