/**
 * Read-only calculations on explicitly supplied worksheet fields. This module
 * has no ledger, provider, tool or approval access. It neither posts nor
 * authorises a proposal. Amounts are integer paise, dates use UTC calendar days.
 */
import { isIsoDate } from "@kuber/contracts";

class InputError extends Error {}
function requireInput(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new InputError(reason);
}
function integer(s: string): bigint {
  requireInput(/^\d{1,14}$/.test(s), "Use a non-negative whole number.");
  return BigInt(s);
}
function amount(s: string): bigint {
  requireInput(/^\d{1,14}(?:\.\d{1,2})?$/.test(s), "Use a non-negative amount with at most two decimals.");
  const [units, cents = ""] = s.split(".");
  return BigInt(units!) * 100n + BigInt(cents.padEnd(2,"0"));
}
function money(n: bigint): string {
  if (n < 0n) return "-" + money(-n);
  return String(n / 100n) + (n % 100n ? "." + String(n % 100n).padStart(2,"0") : "");
}
function percent(base: bigint, rate: string): bigint {
  const bp = amount(rate);
  requireInput(bp <= 10000n, "Percentage exceeds 100.");
  return (base * bp + 5000n) / 10000n;
}
const sum = (ns: bigint[]) => ns.reduce((a,b) => a+b, 0n);
const min = (a: bigint, b: bigint) => a < b ? a : b;
const abs = (a: bigint) => a < 0n ? -a : a;
function day(s: string) {
  requireInput(isIsoDate(s), "Check the supplied calendar date.");
  return Date.parse(s) / 86400000;
}
function month(s: string) {
  day(s + "-01");
  return Number(s.slice(0,4)) * 12 + Number(s.slice(5)) - 1;
}
function label(m: number) {
  return Math.floor(m / 12) + "-" + String(1 + m % 12).padStart(2,"0");
}
function unique(ids: string[]) {
  requireInput(new Set(ids).size === ids.length, "Resolve duplicate source identifiers.");
}
function row(s: string, width: number) {
  const cells = s.trim().split(/\s+/);
  requireInput(cells.length === width && cells.every(t => /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(t)),
    "Check source references and column count.");
  return cells;
}
function entries(s: string, width: number) {
  const list = s.split(",").map(item => row(item,width));
  unique(list.map(r => r[0]!));
  return list;
}
const balance = (s: string) => sum(entries(s,2).map(r => amount(r[1]!)));
function validateState(value: string, states: string[]) {
  requireInput(states.includes(value), "Unknown state. Check the supplied status.");
}
type Fields = (key: string) => string;
type Operation = (get: Fields) => string;

const extract: Operation = get => {
  const header = row(get("Header page"),5), tax = row(get("Tax page"),3);
  day(header[3]!);
  if (header[2] !== tax[1]) return `Page mismatch: ${header[2]} vs ${tax[1]}. Keep separate and request the correct tax page.`;
  const net = amount(header[4]!), charge = amount(tax[2]!);
  return `${header[0]} + ${tax[0]}: ${header[1]} ${header[2]} dated ${header[3]}. Net ${money(net)}, tax ${money(charge)}, gross ${money(net+charge)}.`;
};
const matchOrder: Operation = get => {
  const order = row(get("Order"),3), bill = row(get("Bill"),3);
  if (get("Accepted") === "missing") return "Missing receipt. Hold the bill until accepted quantity is verified.";
  const receipt = row(get("Accepted"),2);
  const ordered = integer(order[1]!), accepted = integer(receipt[1]!), billed = integer(bill[1]!);
  const price = amount(bill[2]!);
  if (price !== amount(order[2]!)) return "Hold for unit price mismatch.";
  const matched = min(min(ordered, accepted), billed);
  const excess = billed - matched;
  return `${order[0]} / ${receipt[0]} / ${bill[0]}: ${matched} units matched for ${money(price * matched)}. ` +
    (excess || accepted !== ordered || billed !== ordered ? `Hold for review. ${excess} excess billed units worth ${money(price * excess)}.` : "All three agree.");
};
const duplicates: Operation = get => {
  const live = row(get("Active"),3);
  const key = (s: string) => s.toUpperCase().replace(/\d+/g, d => d.replace(/^0+(?=\d)/,"")).replace(/[^A-Z0-9]/g,"");
  requireInput(live[1] !== "missing","Supply the active invoice number.");
  const active = new Map([[live[0] + ":" + key(live[1]!),amount(live[2]!)]]);
  return entries(get("Imports"),4).map(r => {
    const source = r[0] + " / " + r[1];
    const value = amount(r[3]!);
    if (r[2] === "missing") return source + ": request invoice number, duplicate unconfirmed.";
    const code = r[1] + ":" + key(r[2]!);
    if (active.has(code)) return source + ": hold duplicate candidate " + code + (active.get(code) !== value ? ", amount differs." : ".");
    active.set(code,value);
    return source + ": no match for " + code + ".";
  }).join(" ");
};
const codeInvoice: Operation = get => {
  const codes = new Map(entries(get("Map"),3).map(r => [r[0],r[1] + " " + r[2]]));
  let total = 0n, unresolved = 0n;
  const lines = entries(get("Lines"),2).map(r => {
    const v = amount(r[1]!);
    if (codes.has(r[0])) total += v;
    else unresolved += v;
    return `${r[0]} ${money(v)} → ${codes.get(r[0]) ?? "unmapped, review"}.`;
  });
  return lines.join(" ") + ` Coded ${money(total)}. Unmapped ${money(unresolved)}.`;
};
const reconcileSupplier: Operation = get => {
  const ledger = balance(get("Bills")), credit = row(get("Statement-only credit"),2), v = amount(credit[1]!);
  return `Ledger ${money(ledger)}, statement ${money(ledger-v)}. Ledger higher by ${money(v)}. ` +
    (credit[0] === "unknown" ? "Request the missing reference." : `Verify ${credit[0]} before adjusting.`);
};
const proposal: Operation = get => {
  let cash = amount(get("Cash limit"));
  const bills = entries(get("Bills (id, due day, amount, state)"),4).map(r => {
    const due = Number(integer(r[1]!));
    requireInput(due > 0 && due <= 30, "Invalid April due day.");
    validateState(r[3]!,["approved","disputed","unverified"]);
    return { id:r[0], due, value:amount(r[2]!), status:r[3] };
  });
  const decisions = bills.sort((a,b) => a.due-b.due).map(b => {
    const status = b.status === "unverified" ? "hold for beneficiary verification and fresh approval"
      : b.status === "disputed" ? "exclude disputed" : b.value > cash ? "defer for insufficient cash" : "propose";
    if (status === "propose") cash -= b.value;
    return `${b.id} ${money(b.value)}: ${status}.`;
  });
  return decisions.join(" ") + ` Remaining ${money(cash)}. Treasury approval required before payment.`;
};
const supplierStatus: Operation = get => {
  const bill = row(get("Bill"),2), pending = row(get("Awaiting confirmation"),2);
  const bank = get("Bank-confirmed") === "none" ? null : row(get("Bank-confirmed"),3);
  if (bank) day(bank[2]!);
  validateState(pending[0]!,["approved","instructed"]);
  const settled = bank ? amount(bank[1]!) : 0n, open = amount(bill[1]!) - settled;
  requireInput(open >= amount(pending[1]!),"Review amounts exceeding the invoice.");
  return `Draft for ${bill[0]}: ${money(settled)} settled${bank ? " via " + bank[0] + " on " + bank[2] : ""}. ` +
    `Open ${money(open)}, of which ${pending[1]} is ${pending[0]} and unconfirmed.`;
};
const advance: Operation = get => {
  const a = row(get("Advance"),3), b = row(get("Bill"),3);
  const available = amount(a[2]!) - sum(get("Earlier applications").split(",").map(s => amount(s.trim())));
  requireInput(available >= 0n, "Applications exceed the advance.");
  const due = amount(b[2]!), eligible = a[1] === b[1];
  const use = eligible ? min(available,due) : 0n;
  return `${a[0]}: available ${money(available)}. ${eligible ? "" : "Different vendors. "}Apply at most ${money(use)}. ` +
    `Advance left ${money(available-use)}. ${b[0]} payable ${money(due-use)}.`;
};

const invoice: Operation = get => {
  const qty = integer(get("Accepted units")), gross = qty * amount(get("Unit price"));
  const base = gross - amount(get("Flat discount")), rate = get("Test tax on discounted amount (%)");
  requireInput(base >= 0n, "Discount exceeds subtotal.");
  const lines = `Unnumbered draft ${get("Customer")} / ${get("Order")}: ${qty} units, subtotal ${money(gross)}, base ${money(base)}. `;
  if (rate === "missing") return lines + "Request customer tax classification before calculating tax.";
  const tax = percent(base,rate);
  return lines + `Tax ${money(tax)}, total ${money(base+tax)}.`;
};
const allocate: Operation = get => {
  const receipt = row(get("Receipt"),3), items = entries(get("Invoices"),3);
  let cash = amount(receipt[2]!);
  if (items.some(i => i[1] !== receipt[1])) return `Confirm payer mismatch. Keep ${money(cash)} unapplied.`;
  const lines = items.map(i => {
    const due = amount(i[2]!), use = min(cash,due);
    cash -= use;
    return `${i[0]}: allocate ${money(use)}, open ${money(due-use)}.`;
  });
  return `${receipt[0]}: ${lines.join(" ")} Unapplied ${money(cash)}.`;
};
const resolveReceipt: Operation = get => {
  const r = row(get("Receipt"),2), value = amount(r[1]!);
  const items = get("Open invoices").split(",").map(i => row(i,3));
  unique(items.map(i => i[0]+" "+i[1]));
  const match = items.find(i => i[0]+" "+i[1] === get("Remittance") && amount(i[2]!) === value);
  const open = items.filter(i => i !== match).map(i => i[0]+" "+i[1]).join(", ");
  return (match ? `Match ${r[0]} to ${match[0]} ${match[1]} for ${money(value)}. Unapplied 0.` :
    `Request verified remittance. Keep ${money(value)} unapplied.`) + (open ? " Still open: "+open+"." : "");
};
const reconcileCustomer: Operation = get => {
  const credit = row(get("Ledger credit"),2), v = amount(credit[1]!);
  const ledger = amount(get("Opening"))+amount(get("Sales"))-amount(get("Receipts"))-v;
  const gap = amount(get("Customer balance"))-ledger;
  return `Ledger ${money(ledger)}. Customer minus ledger ${money(gap)}. ` +
    (gap === v && get("Customer confirms missing credit") === "yes" ? `Customer higher by the missing credit ${credit[0]}.` :
      gap === 0n ? "Balances agree." : "Unresolved. Request transaction detail.");
};
const ageing: Operation = get => {
  const cut = day(get("Cut-off"));
  const totals = new Map<string,bigint>();
  const lines = entries(get("Invoices"),3).map(r => {
    const age = r[1] === "missing" ? null : cut - day(r[1]!);
    const bucket = age === null ? "unresolved" : age <= 0 ? "current" : age <= 30 ? "1–30" : age <= 60 ? "31–60" : "over 60";
    totals.set(bucket,(totals.get(bucket) ?? 0n)+amount(r[2]!));
    return `${r[0]}: ${age === null ? "request due date" : Math.max(age,0) + " days"} (${bucket}).`;
  });
  return lines.join(" ") + " " + [...totals].map(([k,v]) => k+" "+money(v)).join(", ") + ". Total "+money(sum([...totals.values()]))+".";
};
const reminder: Operation = get => {
  const cut = day(get("Cut-off")), due: string[] = [], excluded: string[] = [];
  let total = 0n;
  for (const item of entries(get("Invoices"),4)) {
    const days = cut - day(item[1]!), v = amount(item[2]!);
    validateState(item[3]!,["disputed","open"]);
    if (item[3] === "disputed" || days <= 0 || !v) excluded.push(item[0]+" "+(item[3] === "disputed" ? "disputed" : "no overdue amount"));
    else { due.push(`${item[0]} for ${money(v)} (${days} days overdue)`); total += v; }
  }
  return (total ? `Unsent draft: Dear ${get("Customer")}, please arrange payment of ${money(total)}. Outstanding items: ${due.join(", ")}.` : "Suppress reminder.") +
    "\nInternal exclusions: " + (excluded.join(", ") || "none") + ".";
};
const creditNote: Operation = get => {
  const open = integer(get("Original units")) - integer(get("Already credited units"));
  const qty = integer(get("Accepted return units")), price = amount(get("Price")), rate = get("Test tax (%)");
  requireInput(open >= 0n,"Earlier credits exceed original quantity.");
  if (qty > open) return `Hold request. Only ${open} ${open === 1n ? "unit remains" : "units remain"} eligible. Review earlier credits.`;
  const base = qty*price, tax = percent(base,rate);
  const due = open*price + percent(open*price,rate) - base - tax;
  return `Draft credit for ${get("Invoice")}: base ${money(base)}, tax reversal ${money(tax)}, gross ${money(base+tax)}. Due ${money(due)}.`;
};
const deductions: Operation = get => {
  const inv = row(get("Invoice"),2), paid = row(get("Receipt"),2), d = row(get("Deduction"),3);
  const gap = amount(inv[1]!) - amount(paid[1]!);
  validateState(d[2]!,["verified","claimed"]);
  const deduction = amount(d[1]!);
  requireInput(deduction <= gap,"Review payment and deduction amounts.");
  const supported = d[2] === "verified" ? deduction : 0n;
  return `${inv[0]} / ${paid[0]}: shortfall ${money(gap)}, supported ${money(supported)}, unresolved ${money(gap-supported)}. `+
    (d[2] === "verified" ? "Evidence " : "Request evidence for ") + d[0] + ".";
};

const journal: Operation = get => {
  const d = row(get("Expense"),3), c = row(get("Paid by"),3);
  const gap = amount(d[2]!) - amount(c[2]!);
  if (gap) return `Hold for missing ${gap > 0 ? "credit" : "debit"} evidence of ${money(abs(gap))}.`;
  return `Draft ${get("Voucher")}: debit ${d.join(" ")}, credit ${c.join(" ")}. Imbalance 0.`;
};
const recurring: Operation = get => {
  const start = month(get("First month")), end = month(get("Through"));
  requireInput(end >= start && end-start < 36, "Use an ordered period of up to 36 months.");
  const complete = get("Complete") === "none" ? [] : get("Complete").split(",").map(s => month(s.trim()));
  unique(complete.map(String));
  const value = money(amount(get("Monthly amount"))), entries: string[] = [];
  for (let m = start; m <= end; m++) {
    if (complete.includes(m)) continue;
    const name = new Date(Date.UTC(2000,m%12)).toLocaleString("en",{month:"long",timeZone:"UTC"});
    entries.push(`${name} ${get("Schedule")}-${label(m)}: debit ${get("Debit")} ${value}, credit ${get("Credit")} ${value}.`);
  }
  return entries.join(" ") || `${get("Schedule")} complete through ${label(end)}. No further draft due.`;
};
const accrual: Operation = get => {
  const service = amount(get("Services incurred"))-amount(get("Recognised invoices"));
  requireInput(service >= 0n,"Invoices exceed incurred services.");
  const start = `Service accrual ${money(service)}. `;
  const rate = get("Policy rate (%)");
  if (rate === "missing") return start+"Request the approved warranty rate.";
  const target = percent(amount(get("Warranty exposure")),rate), change = target-amount(get("Existing provision"));
  return start+`Provision target ${money(target)}, adjustment ${money(change)}. Combined new expense ${money(service+change)}.`;
};
const amortisation: Operation = get => {
  const length = integer(get("Months")), cost = amount(get("Prepaid"));
  requireInput(length > 0n,"Supply a positive coverage term.");
  const index = BigInt(month(get("Through"))-month(get("First month"))+1);
  // Allocate the remainder to the final month, preserving the original cost.
  const released = (n: bigint) => n <= 0n ? 0n : n >= length ? cost : n * (cost/length);
  const ytd = released(index);
  return `${get("Policy")}: month expense ${money(ytd-released(index-1n))}, cumulative ${money(ytd)}, prepaid asset ${money(cost-ytd)}.`;
};
const control: Operation = get => {
  const sub = balance(get("Vendor credits")), gap = amount(get("Control"))-sub;
  const j = row(get("Journal"),3);
  validateState(j[2]!,["active","reversed"]);
  const untraced = gap - (j[2] === "active" ? amount(j[1]!) : 0n);
  return `Subledger ${money(sub)}. GL minus subledger ${money(gap)}. Review ${j[0]} (${j[2]}). Unexplained ${money(untraced)}.`;
};
const reciprocal: Operation = get => {
  const r = row(get("Receivable"),3), p = row(get("Payable"),3);
  if (r[1] !== p[1]) return `Request approved ${p[1]} to ${r[1]} translation rate and basis before matching.`;
  const a = amount(r[2]!), b = amount(p[2]!), gap = a-b;
  const shipment = get("Receivable-only shipment");
  const item = shipment === "none" ? null : row(shipment,2);
  return `Matched ${r[1]} ${money(min(a,b))}. ${r[0]} receivable less ${p[0]} payable ${money(gap)}. `+
    (item && amount(item[1]!) === gap ? `Review ${item[0]} for cut-off before elimination.` : gap ? "Hold unmatched difference." : "Amounts agree.");
};
const trial: Operation = get => {
  const dr = balance(get("Debits")), cr = balance(get("Credits"));
  return `Debits ${money(dr)}, credits ${money(cr)}. `+
    (dr === cr ? "Arithmetic agrees but does not prove completeness." : `Failed: excess ${dr > cr ? "debits" : "credits"} ${money(abs(dr-cr))}.`);
};
const suspense: Operation = get => {
  const credits = entries(get("Suspense credits"),2), total = sum(credits.map(r => amount(r[1]!)));
  const ref = row(get("Remittance (id, credit, customer, invoice, amount)"),5);
  const v = amount(ref[4]!);
  if (ref[1] === "missing" || !credits.some(c => c[0] === ref[1] && amount(c[1]!) === v))
    return `Request unique bank trace. Retain ${money(total)} in suspense.`;
  return `${ref[0]} draft: debit suspense ${ref[1]} ${money(v)} and credit receivables ${ref[2]} ${ref[3]} ${money(v)}. `+
    `Remaining credit ${money(total-v)}: ${credits.filter(c => c[0] !== ref[1]).map(c => c[0]).join(", ") || "none"}.`;
};
const checklist: Operation = get => {
  const items = entries(get("Ordered requirements"),3);
  for (const item of items) validateState(item[2]!,["complete","overdue","waiting"]);
  const tasks = items.filter(r => r[2] !== "complete").map(r => r[1]+": "+r[0]+" ("+r[2]+")");
  if (get("Controller approval") !== "granted") tasks.push("obtain controller approval evidence");
  return tasks.length ? "Hold close. Next: "+tasks.join(", then ")+". Complete: "+(items.filter(r => r[2] === "complete").map(r => r[0]).join(", ") || "none")+"."
    : "Supplied checklist complete. Confirm authority before locking.";
};
const consolidate: Operation = get => {
  const items = entries(get("Entities (name, revenue, expenses)"),3);
  const sale = amount(get("Internal sale")), cost = amount(get("Internal expense"));
  if (sale !== cost) return `Hold certification. Unmatched ${money(abs(sale-cost))}. Request reciprocal evidence.`;
  requireInput(items.length >= 2,"Supply both entities.");
  const rev = sum(items.map(i => amount(i[1]!))) - sale, exp = sum(items.map(i => amount(i[2]!))) - cost;
  requireInput(rev >= 0n && exp >= 0n,"Internal amounts exceed the supplied totals.");
  return `Eliminate ${money(sale)} on both sides. Revenue ${money(rev)}, expenses ${money(exp)}, profit ${money(rev-exp)}.`;
};

const payableWorksheets: [Operation, string[]][] = [
  [extract, ["Header page", "Tax page"]],
  [matchOrder, ["Order", "Accepted", "Bill"]],
  [duplicates, ["Active", "Imports"]],
  [codeInvoice, ["Map", "Lines"]],
];

const worksheets = new Map<string,[Operation,string[]]>([
  ["Reconcile a vendor statement to the same bills in the ledger", [reconcileSupplier, ["Bills","Statement-only credit"]]],
  ["Prepare a payment proposal by due date, approved full bills only, with Treasury review", [proposal, ["Cash limit","Bills (id, due day, amount, state)"]]],
  ["Draft a supplier payment status reply", [supplierStatus, ["Bill","Bank-confirmed","Awaiting confirmation"]]],
  ["Calculate the maximum same-vendor advance application", [advance, ["Advance","Earlier applications","Bill"]]],
  ["Draft a customer invoice without assigning an official number", [invoice, ["Customer","Order","Accepted units","Unit price","Flat discount","Test tax on discounted amount (%)"]]],
  ["Allocate the receipt to the listed invoices in remittance order for the same customer only", [allocate, ["Receipt","Invoices"]]],
  ["Resolve an unapplied receipt against one open invoice using verified remittance", [resolveReceipt, ["Receipt","Open invoices","Remittance"]]],
  ["Reconcile the customer balance and explain the difference", [reconcileCustomer, ["Opening","Sales","Receipts","Ledger credit","Customer balance","Customer confirms missing credit"]]],
  ["Age open invoices by due date in days using current, 1–30, 31–60 and over 60 buckets", [ageing, ["Cut-off","Invoices"]]],
  ["Draft an unsent reminder for overdue undisputed invoices and separate internal exclusions", [reminder, ["Customer","Cut-off","Invoices"]]],
  ["Calculate the draft return credit on an unpaid invoice", [creditNote, ["Invoice","Original units","Price","Test tax (%)","Already credited units","Accepted return units"]]],
  ["Split a short payment into documented deductions and unresolved amount", [deductions, ["Invoice","Receipt","Deduction"]]],
  ["Prepare a balanced journal from this voucher with no other accounts permitted", [journal, ["Voucher","Expense","Paid by"]]],
  ["List monthly draft journals still due and include schedule-period references", [recurring, ["Schedule","Monthly amount","Debit","Credit","First month","Through","Complete"]]],
  ["Calculate the service accrual and separate warranty provision adjustment", [accrual, ["Services incurred","Recognised invoices","Warranty exposure","Existing provision","Policy rate (%)"]]],
  ["Calculate equal monthly prepaid releases through the selected month", [amortisation, ["Policy","Prepaid","Months","First month","Through"]]],
  ["Reconcile the payable control credit against vendor credits and a GL-only credit", [control, ["Control","Vendor credits","Journal"]]],
  ["Match reciprocal balances before elimination using only the supplied currencies", [reciprocal, ["Receivable","Payable","Receivable-only shipment"]]],
  ["Validate the trial balance and state whether agreement proves completeness", [trial, ["Debits","Credits"]]],
  ["Propose suspense clearing using only a verified reference", [suspense, ["Suspense credits","Remittance (id, credit, customer, invoice, amount)"]]],
  ["Assess close readiness and identify the next owner in dependency order", [checklist, ["Ordered requirements","Controller approval"]]],
  ["Consolidate wholly owned entities after eliminating matched internal services only", [consolidate, ["Entities (name, revenue, expenses)","Internal sale","Internal expense"]]],
]);

function evaluateWorksheet(worksheet: [Operation, string[]], input: string): string {
  const [evaluate, keys] = worksheet;
  const namedKeys = new Map(keys.map(key => [key.toLowerCase(), key]));
  try {
    const fields = new Map<string,string>();
    for (const pair of input.trim().replace(/\.$/, "").split(/[;\n]+/)) {
      const [label, v, ...surplus] = pair.trim().split(/:\s*/);
      const k = namedKeys.get(label!.trim().toLowerCase());
      requireInput(k && v && !surplus.length && !fields.has(k),
        "Supply each named source field exactly once.");
      fields.set(k,v.trim());
    }
    requireInput(keys.length === fields.size, "Missing source field. Check the worksheet.");
    return evaluate(key => {
      const value = fields.get(key);
      requireInput(value, "Missing " + key + ".");
      return value;
    });
  } catch (e) {
    if (e instanceof InputError) return "Review required. " + e.message;
    throw e;
  }
}

/** The four payable calculations accept a worksheet after introductory prose.
 * Select the calculation by source fields and reject incomplete or mixed worksheets. */
export function previewPayables(text: string): string | null {
  const start = /(?:^|[.!?]\s+|\n\s*)(header page|order|active|map)\s*:/i.exec(text);
  if (!start) return null;
  const input = text.slice(start.index + start[0].lastIndexOf(start[1]!));
  const worksheet = payableWorksheets.find(([, keys]) => keys[0]!.toLowerCase() === start[1]!.toLowerCase())!;
  // Another routine can also have an Order or Map field. Leave it to its own handler
  // when the expected second payable field is absent.
  const secondKey = worksheet[1][1]!.toLowerCase();
  if (!input.split(/[;\n]+/).some(pair => pair.split(":")[0]?.trim().toLowerCase() === secondKey)) return null;
  return evaluateWorksheet(worksheet, input);
}

export function preview(text: string): string | null {
  const [instruction, ...rest] = text.trim().split(/\.\s+/);
  const worksheet = worksheets.get(instruction!);
  return worksheet ? evaluateWorksheet(worksheet, rest.join(". ")) : previewPayables(text);
}
