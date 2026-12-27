/**
 * Offline checks on supplied worksheet rows. No book access, approvals or persistence.
 * A heading declares the columns and their order. Reject incomplete input rather than
 * silently dropping a row or assuming that an absent amount is zero.
 */
import { divRound, formatINR, parseAmount, sum } from "@kuber/contracts";

function requireData(condition: unknown): asserts condition {
  if (!condition) throw new RangeError("Invalid worksheet");
}
const money = (value: string): bigint => {
  requireData(/^\d{1,18}(?:\.\d{1,2})?$/.test(value));
  return parseAmount(value);
};
const show = (amount: bigint) => formatINR(amount).replaceAll(",", "").replace(/\.00$/, "");
const compare = (amount: bigint) => amount === 0n ? "matches" :
  amount > 0n ? show(amount) + " higher" : show(-amount) + " lower";
const distinct = (values: string[]) => new Set(values).size === values.length;
const list = (values: string[]) => values.join(", ") || "none";
type Rows = (columns: string) => string[][];

function additions(rows: Rows) {
  const register = rows("Register (tag serial cost)");
  const receipts = rows("Receipt (id tag serial city cost)");
  const tags = new Set(register.map(r => r[0]!));
  const serials = new Set(register.map(r => r[1]!));
  requireData(tags.size === register.length && serials.size === register.length && distinct(receipts.map(r => r[0]!)));
  let gross = sum(register.map(r => money(r[2]!)));
  const lines = receipts.map(([id, tag, serial, city, cost]) => {
    const amount = money(cost!);
    if (serials.has(serial!) || tags.has(tag!)) return "Hold " + id + " for duplicate serial or tag verification: " + serial + ", " + tag;
    tags.add(tag!);
    serials.add(serial!);
    gross += amount;
    return "Draft " + id + ": " + [tag, serial, city, show(amount)].join(", ");
  });
  return lines.join(". ") + ". Closing preview: " + tags.size + " asset(s), gross " + show(gross);
}

function verifyTags(rows: Rows) {
  const register = rows("Register (asset tag)");
  const scans = rows("Scans (tag)").map(r => r[0]!);
  requireData(distinct(register.map(r => r[0]!)));
  const tags = register.map(r => r[1]!);
  const duplicate = (items: string[]) => [...new Set(items.filter((v, i) => items.indexOf(v) !== i))];
  const ambiguous = duplicate(tags);
  const verified = tags.filter(t => !ambiguous.includes(t) && scans.includes(t));
  return "Verified " + verified.length + " of " + register.length + ": " + list(verified) +
    ". Missing: " + list([...new Set(tags.filter(t => !scans.includes(t)))]) +
    ". Unregistered: " + list([...new Set(scans.filter(t => !tags.includes(t)))]) +
    ". Repeated scans: " + list(duplicate(scans)) +
    (ambiguous.length ? ". Hold duplicate register tags for serial checks and rescan: " + list(ambiguous) : "");
}

function claims(rows: Rows) {
  const [[claim, amount] = []] = rows("Claim (id amount)");
  const receipts = rows("Receipts (id amount)");
  const history = rows("Paid (id)").map(r => r[0]!);
  const total = money(amount!);
  const receiptSum = sum(receipts.map(r => money(r[1]!)));
  if (history.includes("unknown")) return "Hold " + claim + " " + show(total) + " pending paid history. Duplicate check incomplete.";
  const ids = receipts.map(r => r[0]!);
  const duplicate = (id: string) => history.includes(id) || ids.indexOf(id) !== ids.lastIndexOf(id);
  const repeated = receipts.filter(r => duplicate(r[0]!));
  const unsupported = total - receiptSum;
  if (unsupported < 0n) return "Hold " + claim + ". Receipts exceed claim by " + show(-unsupported);
  const dup = sum(repeated.map(r => money(r[1]!)));
  return claim + ": supported " + show(receiptSum - dup) + " (" + list(ids.filter(id => !duplicate(id))) +
    "), duplicate " + show(dup) + " (" + list(repeated.map(r => r[0]!)) + "), unsupported " +
    show(unsupported) + ". Hold " + show(unsupported + dup);
}

function mealCaps(rows: Rows) {
  const cap = money(rows("Daily cap (amount)")[0]![0]!);
  const days = new Map<string, bigint>();
  for (const [day, amount] of rows("Meals (day amount)")) {
    requireData(/^[0-9]{1,2}$/.test(day!) && Number(day) >= 1 && Number(day) <= 30);
    const date = String(Number(day));
    days.set(date, (days.get(date) ?? 0n) + money(amount!));
  }
  let eligible = 0n, excess = 0n;
  const lines = [...days].map(([day, spend]) => {
    const allowed = spend < cap ? spend : cap;
    eligible += allowed;
    excess += spend - allowed;
    return day + " April: spent " + show(spend) + ", eligible " + show(allowed) + ", excess " + show(spend - allowed);
  });
  return lines.join(". ") + ". Total eligible " + show(eligible) + ". Hold " + show(excess) + " for waiver or correction.";
}

function reimburse(rows: Rows) {
  const claims = rows("Claims (id status amount paid uncertain)");
  requireData(distinct(claims.map(r => r[0]!)));
  let proposed = 0n;
  const lines = claims.map(([id, status, gross, paid, uncertain]) => {
    const open = money(gross!) - money(paid!);
    const pending = money(uncertain!);
    requireData(status === "approved" || status === "pending");
    if (pending) return "Hold " + id + " until bank confirms " + show(pending) + ". Do not retry";
    if (open < 0n) return "Hold " + id + " for overpayment review";
    if (!open) return "Exclude " + id + " already paid";
    if (status !== "approved") return "Exclude " + id + " pending approval";
    proposed += open;
    return "Include " + id + " " + show(open);
  });
  return lines.join(". ") + ". Proposed total " + show(proposed) + ". Independent release required.";
}

function liabilities(rows: Rows) {
  const moves = rows("Payables (employee opening additions settled)");
  const control = money(rows("Ledger (credit)")[0]![0]!);
  requireData(distinct(moves.map(r => r[0]!)));
  let total = 0n;
  const lines = moves.map(([employee, opening, added, settled]) => {
    const balance = money(opening!) + money(added!) - money(settled!);
    total += balance;
    return employee + (balance < 0n ? " debit " + show(-balance) + " — hold for settlement evidence, no netting" : " credit " + show(balance));
  });
  return lines.join(". ") + ". Combined " + show(total) + ". Ledger " + show(control) + " " + compare(control - total);
}

export function preview(text: string): string | null {
  const [intent, ...fields] = text.trim().split(/\s*\|\s*/);
  const rows = (columns: string): string[][] => {
    const field = fields.shift(), prefix = columns + ": ";
    requireData(field?.startsWith(prefix));
    const width = columns.split("(")[1]!.split(" ").length;
    const values = field!.slice(prefix.length).split(";").map(line => line.trim().split(/\s+/));
    requireData(values.every(row => row.length === width && row.every(v => /^[A-Za-z0-9._-]{1,48}$/.test(v))));
    return values;
  };
  const single = (columns: string) => {
    const values = rows(columns);
    requireData(values.length === 1);
    return values[0]!;
  };
  function calculate(): string | null {
    switch (intent) {
      case "Preview asset additions": return additions(rows);
      case "Verify physical asset tags": return verifyTags(rows);
      case "Verify expense claim against paid receipts": return claims(columns =>
        columns.startsWith("Claim (") ? [single(columns)] : rows(columns));
      case "Apply daily meal limits without carryover": return mealCaps(columns =>
        columns.startsWith("Daily") ? [single(columns)] : rows(columns));
      case "Prepare a reimbursement proposal": return reimburse(rows);
      case "Reconcile employee liabilities without netting": return liabilities(columns =>
        columns.startsWith("Ledger") ? [single(columns)] : rows(columns));
      case "Capitalise equipment and installation only on certification": {
        const [id, asset, cost, install, training, certificate, date] = single("Invoice (id asset equipment installation training certificate readyDate)");
        const capital = money(cost!) + money(install!), expense = money(training!);
        const note = id + " total " + show(capital + expense) + ". Proposed " + asset + " cost " + show(capital) + ", expense " + show(expense);
        if (certificate === "missing" || date === "missing") return note + ". Hold for commissioning certificate and ready date.";
        requireData(/^2026-04-(?:0[1-9]|[12]\d|30)$/.test(date!));
        return note + ". Ready " + date + " per " + certificate;
      }
      case "Calculate straight-line depreciation over remaining life": {
        const [id, costText, residualText, openingText, months] = single("Asset (id cost residual depreciation monthsLeft)");
        const cost = money(costText!), residual = money(residualText!), opening = money(openingText!);
        const room = cost - residual - opening;
        requireData(room >= 0n && /^[1-9]\d{0,3}$/.test(months!));
        const charge = divRound(room, BigInt(months!));
        return id + ": " + show(room) + " over " + months + " month(s), charge " + show(charge) +
          ", closing depreciation " + show(opening + charge) + ", carrying amount " + show(cost - opening - charge) +
          (charge === room ? ". At residual value." : "");
      }
      case "Reconcile capital work in progress": {
        const [project, opening, additions, transfers, ledger] = single("Project (id opening additions transfers ledger)");
        const available = money(opening!) + money(additions!), control = money(ledger!);
        if (transfers === "missing") return "Hold " + project + ". Implied transfer only " + show(available - control) + ". Request approved transfer register.";
        const close = available - money(transfers!);
        return project + " closing " + show(close) + ". Ledger " + show(control) + " " + compare(control - close) +
          (close !== control ? ". Review transfer register and approvals." : "");
      }
      case "Draft an equipment disposal journal excluding fees and taxes": {
        const [asset, costText, depreciation, offer, approval, cash] = single("Disposal (asset cost depreciation proceeds approval cash)");
        const cost = money(costText!), accrued = money(depreciation!), proceeds = money(offer!);
        requireData(cost >= accrued && (cash === "received" || cash === "unpaid"));
        const carrying = cost - accrued, gain = proceeds - carrying;
        const result = gain < 0n ? "loss " + show(-gain) : "gain " + show(gain);
        const note = asset + " carrying value " + show(carrying);
        if (approval === "missing" || cash === "unpaid") return note + ". Potential " + result + ". Hold for approval and settlement evidence.";
        return note + " per " + approval + ". Debit cash " + show(proceeds) + ", accumulated depreciation " + show(accrued) +
          (gain < 0n ? ", disposal " + result : "") + ". Credit equipment " + show(cost) + (gain > 0n ? ", disposal " + result : "") +
          ". Each side totals " + show(cost + (gain > 0n ? gain : 0n));
      }
      case "Extract receipt fields and map the expense": {
        const [merchant, id, date, type, base, tax, paid] = single("Receipt (merchant id date type base tax total)");
        const rules = rows("Mapping (type code)");
        const matches = rules.filter(r => r[0] === type);
        const expected = money(base!) + money(tax!), printed = money(paid!);
        return [merchant, id, date, "base " + show(money(base!)), "tax " + show(money(tax!)), "printed " + show(printed),
          matches.length === 1 ? matches[0]![1] : "Hold for category review"].join(", ") +
          (printed === expected ? ". Total matches." : ". Calculated " + show(expected) + ". Printed total " + compare(printed - expected) + ". Hold for corrected receipt.");
      }
      case "Settle travel advance": {
        const [trip, employee, advance, expenses, returned] = single("Trip (id employee advance approved returned)");
        const balance = money(advance!) - money(expenses!) - money(returned!);
        return trip + ": " + (balance > 0n ? employee + " owes employer " + show(balance) + ". Keep open." :
          balance < 0n ? "Employer owes " + employee + " " + show(-balance) + ". Request reimbursement approval." : "Fully settled.");
      }
      case "Reconcile payroll with ledger": {
        const [batch, gross, deductions] = single("Register (batch gross deductions)");
        const [salary, withheld, payable] = single("Ledger (salary deductions payable)");
        const net = money(gross!) - money(deductions!);
        const difference = money(salary!) - money(payable!);
        const note = batch + " register net " + show(net) + ". Salary " + compare(money(salary!) - money(gross!));
        if (withheld === "missing") return note + ". Unexplained debit less known credits " + show(difference) + ". Hold for the full journal.";
        return note + ". Deductions " + show(money(withheld!)) + " " + compare(money(withheld!) - money(deductions!)) +
          ". Payable " + show(money(payable!)) + " " + compare(money(payable!) - net) +
          (difference === money(withheld!) ? ". Journal balances." : ". Journal imbalance " + show(difference - money(withheld!)));
      }
      default: return null;
    }
  }
  try {
    const result = calculate();
    if (result === null) return null;
    requireData(fields.length === 0);
    return result;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return "Review required. Check supplied columns, amounts and identifiers before retrying.";
  }
}
