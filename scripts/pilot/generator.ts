/**
 * Synthetic pilot company: production-shaped data with an independent reference ledger.
 *
 * One private limited company (a design studio, services, GST-registered) over one quarter (July to
 * September 2026). It produces exactly what a real customer brings to Kuber:
 *   - monthly HDFC-style bank statements (account number and IFSC in the header lines, running balance),
 *   - GST sales invoices to customers, who pay 20 to 50 days later and deduct 10% TDS on the fee,
 *   - vendor bills (rent, contractors), paid by NEFT; software subscriptions by direct debit,
 *   - payroll, a term-loan EMI, bank charges, the monthly GST set-off and payment,
 *   - a cheque issued on 29 September that clears in October (an outstanding item at the quarter end),
 *   - one debit nobody can explain at first (suspense), resolved later,
 *   - the July statement uploaded twice.
 *
 * Alongside, it keeps its own double-entry ledger of what the books must say (`expected`), computed
 * independently of Kuber, so every balance Kuber reports can be compared to the paisa.
 *
 * Deterministic: the same seed gives byte-identical files.
 */

export type Paise = bigint;
export const P = (rupees: number): Paise => BigInt(Math.round(rupees * 100));
export const R = (p: Paise) => { const neg = p < 0n, a = neg ? -p : p; return `${neg ? "-" : ""}${a / 100n}.${String(a % 100n).padStart(2, "0")}`; };

/** mulberry32: small, fast, reproducible. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

export const COMPANY = {
  tenant: "pilot-saffron", book: "main", entityId: "saffron-grid", name: "Saffron Grid Design Pvt Ltd",
  framework: "Schedule III Division I",
  bank: { bankAccountId: "hdfc-current", glAccountId: "BANK", bankName: "HDFC Bank", accountNumber: "50200048213377", ifsc: "HDFC0000614", openingDate: "2026-07-01" },
  openingDate: "2026-06-30",
};

/** Accounts the company adds to the seed chart (expense heads a services company needs). */
export const EXTRA_ACCOUNTS = [
  { accountId: "SALARIES", name: "Salaries and wages", nature: "expense", taxonomyTag: "PL.employee_benefits" },
  { accountId: "RENT", name: "Office rent", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "SOFTWARE", name: "Software subscriptions", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "CONTRACT", name: "Contract designers", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "BANKCHG", name: "Bank charges", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "TRAVEL", name: "Travel and conveyance", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "INTEXP", name: "Interest on term loan", nature: "expense", taxonomyTag: "PL.finance_costs" },
  { accountId: "AUDITFEE", name: "Audit fees", nature: "expense", taxonomyTag: "PL.other_expenses" },
  { accountId: "DEPN", name: "Depreciation", nature: "expense", taxonomyTag: "PL.depreciation" },
  { accountId: "ACCDEP", name: "Accumulated depreciation on computers", nature: "asset", taxonomyTag: "BS.accumulated_depreciation" },
  { accountId: "ACCRUED", name: "Accrued expenses", nature: "liability", taxonomyTag: "BS.other_current_liabilities" },
] as const;

/**
 * The group. Saffron Grid owns all the shares of Saffron Grid Labs Pvt Ltd (a separate company, its own book and its own
 * controller), bought at incorporation for ₹1,00,000; and opens a branch studio in Pune (the same company, a book of its own,
 * registered for GST in Maharashtra while the head office is in Karnataka).
 * Intercompany documents of October, each recorded by both companies with the same reference: the brand system invoice is
 * recorded alike; the office rent recharge is recorded by Labs at ₹36,000 against ₹40,000 (Labs applied last year's 45% split,
 * the lease side letter says 50%): a ₹4,000 amount difference, settled by both controllers and corrected in Labs' book only.
 */
export const GROUP = {
  groupId: "saffron", name: "Saffron Grid group", consolBook: "group",
  subsidiary: { entityId: "saffron-labs", book: "labs", name: "Saffron Grid Labs Pvt Ltd", costPaise: P(100000), acquired: "2026-04-10" },
  parentParty: "ic-saffron", subsidiaryParty: "ic-labs",
  branch: { book: "pune", name: "Pune studio", hoGstin: "29AAQCS4417R1Z2", branchGstin: "27AAQCS4417R1Z6" },
  ic: [
    { ref: "SG-IC-001", date: "2026-10-09", what: "Brand system design for Labs' product launch", net: P(100000), gst: P(18000), labsNet: P(100000), labsAccount: "CONTRACT", parentAccount: "FEES" },
    { ref: "SG-IC-002", date: "2026-10-12", what: "Office rent recharge, October (shared floor)", net: P(40000), gst: 0n, labsNet: P(36000), labsAccount: "RENT", parentAccount: "RENT" },
  ],
} as const;

/**
 * Export of services (FIN-GL-04): a US client invoiced in dollars. The reference is plain arithmetic, rounded to the paisa:
 *   3 Oct   invoice USD 8,000.00 at 83.62                  = ₹6,68,960.00
 *   10 Oct  revalued at 83.90: USD 8,000 = ₹6,71,200.00     unrealised gain ₹2,240.00
 *   14 Oct  USD 5,000 received; the bank credits ₹4,20,250.00 (84.05)
 *           carrying value of USD 5,000 = 6,71,200 x 5/8 = ₹4,19,500.00; realised gain ₹750.00
 *   left    USD 3,000.00 carried at ₹2,51,700.00
 */
export const EXPORT = {
  party: "cust-halcyon", name: "Halcyon Labs Inc (USA)", invoice: "SG-EX-001", invoiceDate: "2026-10-03", usd: "8000.00", rate: "83.62",
  revalueOn: "2026-10-10", revalueRate: "83.90", receiptUsd: "5000.00", receiptInr: "420250.00",
  expected: { invoicePaise: P(668960), unrealisedPaise: P(2240), carryingSettledPaise: P(419500), realisedPaise: P(750), openUsdMinor: 300000n, openPaise: P(251700) },
} as const;

/** Monthly depreciation on computers, posted by a recurring schedule (FIN-GL-02). */
export const DEPRECIATION = 800000n;

export const CUSTOMERS = [
  ["cust-orbit", "Orbit Retail Pvt Ltd"], ["cust-kestrel", "Kestrel Foods Ltd"], ["cust-lumen", "Lumen Health LLP"],
  ["cust-tidewater", "Tidewater Logistics Pvt Ltd"], ["cust-banyan", "Banyan Learning Pvt Ltd"], ["cust-quartz", "Quartz Fintech Pvt Ltd"],
] as const;
export const VENDORS = [
  ["vend-prestige", "Prestige Workspaces LLP"], ["vend-meera", "Meera Nair Design Studio"], ["vend-kabir", "Kabir Sethi Illustration"],
  ["vend-pixelforge", "Pixelforge Render Labs"],
] as const;

/** One line of a bank statement, with the account it belongs to (the ground truth a careful accountant would choose). */
export interface BankLine {
  date: string; narration: string; ref: string; amount: Paise;      // amount: + credit (money in), - debit
  truth: { account: string; party?: string; bill?: string; note: string };
}
/** A voucher the company records itself (invoices and bills are documents, not bank lines). */
export interface Voucher {
  key: string; voucherType: "sales" | "purchase" | "journal" | "payment"; date: string; narration: string; reference?: string;
  lines: { account: string; debit?: Paise; credit?: Paise; party?: string; bill?: string }[];
}
export interface Month { label: string; from: string; to: string; vouchers: Voucher[]; bankLines: BankLine[]; statementCsv: string; opening: Paise; closing: Paise }
export interface Pilot { october: Month; months: Month[]; expected: Map<string, Paise>[]; outstandingAtQuarterEnd: { reference: string; amount: Paise }[]; unknownLine: { date: string; amount: Paise; resolveTo: string } }

const pad = (n: number) => String(n).padStart(2, "0");
const day = (m: number, d: number) => `2026-${pad(m)}-${pad(d)}`;
const lastDay = (m: number) => new Date(Date.UTC(2026, m, 0)).getUTCDate();
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

export function generate(seed = 20261001): Pilot {
  const r = rng(seed);
  const ledger = new Map<string, Paise>();                        // the reference ledger: debit positive
  const post = (lines: { account: string; amount: Paise }[]) => {
    const sum = lines.reduce((a, l) => a + l.amount, 0n);
    if (sum !== 0n) throw new Error(`reference journal does not balance by ${sum}`);
    for (const l of lines) ledger.set(l.account, (ledger.get(l.account) ?? 0n) + l.amount);
  };
  // Opening position on 30 June: bank, the shares of the subsidiary (Saffron Grid Labs), and a term loan.
  const openingBank = P(1842500), openingLoan = P(1500000), invest = GROUP.subsidiary.costPaise;
  post([{ account: "BANK", amount: openingBank }, { account: "INVEST", amount: invest }, { account: "LOANS", amount: -openingLoan }, { account: "OPENING", amount: -(openingBank + invest - openingLoan) }]);

  const months: Month[] = [], expected: Map<string, Paise>[] = [];
  let bank = openingBank, invoiceNo = 101, billNo = 1;
  const openInvoices: { no: string; customer: string; gross: Paise; net: Paise; paidOn: string }[] = [];
  const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  let loanBalance = openingLoan, gstOutPrev = 0n, gstInPrev = 0n;
  const outstanding: { reference: string; amount: Paise }[] = [];
  let unknown: Pilot["unknownLine"] | null = null;

  for (const m of [7, 8, 9]) {
    const label = ["", "", "", "", "", "", "", "Jul", "Aug", "Sep"][m]!;
    const from = day(m, 1), to = day(m, lastDay(m));
    const vouchers: Voucher[] = [], lines: BankLine[] = [];
    const bankLine = (d: string, narration: string, ref: string, amount: Paise, truth: BankLine["truth"]) => lines.push({ date: d, narration, ref, amount, truth });
    const gstOutStart = ledger.get("GSTOUT") ?? 0n, gstInStart = ledger.get("GSTIN") ?? 0n;

    // --- sales invoices (documents, recorded as sales vouchers)
    for (let k = 0, n = r.int(5, 7); k < n; k++) {
      const [cust, name] = r.pick(CUSTOMERS);
      const net = P(r.int(45, 380) * 1000), gst = net * 18n / 100n, gross = net + gst;
      const no = `SG/26-27/${invoiceNo++}`, d = day(m, r.int(2, 26));
      vouchers.push({ key: `inv-${no}`, voucherType: "sales", date: d, narration: `Design services to ${name}`, reference: no,
        lines: [{ account: "DEBTORS", debit: gross, party: cust }, { account: "FEES", credit: net }, { account: "GSTOUT", credit: gst }] });
      post([{ account: "DEBTORS", amount: gross }, { account: "FEES", amount: -net }, { account: "GSTOUT", amount: -gst }]);
      openInvoices.push({ no, customer: cust, gross, net, paidOn: addDays(d, r.int(20, 45)) });
    }
    // --- customer receipts: invoices older than ~3 weeks are paid, less 10% TDS on the fee
    for (const inv of [...openInvoices]) {
      if (inv.paidOn < from || inv.paidOn > to) continue;                // paid in another month (or after the quarter)
      const tds = inv.net / 10n, received = inv.gross - tds, d = inv.paidOn;
      const name = CUSTOMERS.find(([id]) => id === inv.customer)![1];
      bankLine(d, `NEFT CR-${name.toUpperCase()}-${inv.no}`, `N${d.replace(/-/g, "").slice(2)}${String(invoiceNo).padStart(4, "0")}${lines.length}`, received,
        { account: "DEBTORS", party: inv.customer, bill: inv.no, note: "customer receipt net of TDS" });
      post([{ account: "BANK", amount: received }, { account: "DEBTORS", amount: -received }]);
      // TDS the customer withheld: a journal the company records against the same invoice.
      vouchers.push({ key: `tds-${inv.no}`, voucherType: "journal", date: d, narration: `TDS deducted by ${name} on ${inv.no}`, reference: inv.no,
        lines: [{ account: "TDSREC", debit: tds, party: inv.customer }, { account: "DEBTORS", credit: tds, party: inv.customer, bill: inv.no }] });   // TDS receivable is per deductor (26AS)
      post([{ account: "TDSREC", amount: tds }, { account: "DEBTORS", amount: -tds }]);
      openInvoices.splice(openInvoices.indexOf(inv), 1);
    }
    // --- rent bill (purchase voucher on the 1st) and its payment by NEFT on the 5th
    const rentNet = P(120000), rentGst = rentNet * 18n / 100n, rentBill = `PW/${m}/26`;
    vouchers.push({ key: `bill-${rentBill}`, voucherType: "purchase", date: day(m, 1), narration: `Office rent ${label} 2026`, reference: rentBill,
      lines: [{ account: "RENT", debit: rentNet }, { account: "GSTIN", debit: rentGst }, { account: "CREDITORS", credit: rentNet + rentGst, party: "vend-prestige" }] });
    post([{ account: "RENT", amount: rentNet }, { account: "GSTIN", amount: rentGst }, { account: "CREDITORS", amount: -(rentNet + rentGst) }]);
    bankLine(day(m, 5), `NEFT DR-PRESTIGE WORKSPACES LLP-${rentBill}`, `NDR${m}05${billNo}`, -(rentNet + rentGst), { account: "CREDITORS", party: "vend-prestige", bill: rentBill, note: "rent paid" });
    post([{ account: "CREDITORS", amount: rentNet + rentGst }, { account: "BANK", amount: -(rentNet + rentGst) }]);
    // --- contractor bills, paid two weeks later (in September one is paid by cheque on the 29th, clearing in October)
    for (const [vend, vname] of [VENDORS[1], VENDORS[2], VENDORS[3]]) {
      const net = P(r.int(28, 95) * 1000), gst = vend === "vend-kabir" ? 0n : net * 18n / 100n;   // Kabir is unregistered: no GST
      const no = `${vend.slice(5, 8).toUpperCase()}-${billNo++}`, bd = day(m, r.int(3, 12));
      vouchers.push({ key: `bill-${no}`, voucherType: "purchase", date: bd, narration: `Design work by ${vname}`, reference: no,
        lines: [{ account: "CONTRACT", debit: net }, ...(gst ? [{ account: "GSTIN", debit: gst }] : []), { account: "CREDITORS", credit: net + gst, party: vend }] });
      post([{ account: "CONTRACT", amount: net }, { account: "GSTIN", amount: gst }, { account: "CREDITORS", amount: -(net + gst) }]);
      if (m === 9 && vend === "vend-pixelforge") {
        // Cheque handed over on the 29th: recorded in the books as a payment voucher; the bank sees it in October.
        const chq = "CHQ 004417";
        vouchers.push({ key: `pay-${no}`, voucherType: "payment", date: day(9, 29), narration: `Cheque 004417 to ${vname} for ${no}`, reference: chq,
          lines: [{ account: "CREDITORS", debit: net + gst, party: vend, bill: no }, { account: "BANK", credit: net + gst }] });
        post([{ account: "CREDITORS", amount: net + gst }, { account: "BANK", amount: -(net + gst) }]);
        outstanding.push({ reference: chq, amount: net + gst });
        bank += 0n;                                                   // not on the September statement
        continue;
      }
      const pd = day(m, Math.min(lastDay(m), Number(bd.slice(8, 10)) + 14));
      bankLine(pd, `NEFT DR-${vname.toUpperCase()}-${no}`, `NDR${pd.replace(/-/g, "").slice(4)}${billNo}`, -(net + gst), { account: "CREDITORS", party: vend, bill: no, note: "contractor paid" });
      post([{ account: "CREDITORS", amount: net + gst }, { account: "BANK", amount: -(net + gst) }]);
    }
    // --- software by direct debit (no bill: expensed from the statement)
    for (const [nm, amt, ref] of [["AWS EMEA SARL", r.int(9200, 14800), "AWS"], ["FIGMA INC", 3180, "FIGMA"], ["GITHUB INC", 1680, "GITHUB"]] as const) {
      const d = day(m, r.int(3, 9)), a = P(amt);
      bankLine(d, `POS 4111XXXXXXXX7720 ${nm}`, `POS${ref}${m}`, -a, { account: "SOFTWARE", note: "software subscription" });
      post([{ account: "SOFTWARE", amount: a }, { account: "BANK", amount: -a }]);
    }
    // --- payroll on the last working day
    const payroll = P(r.int(612, 648) * 1000);
    bankLine(day(m, m === 8 ? 31 : lastDay(m) - 1), `SALARY TRANSFER ${label.toUpperCase()} 2026 BULK UPLOAD 14 EMPLOYEES`, `SAL${m}26`, -payroll, { account: "SALARIES", note: "payroll" });
    post([{ account: "SALARIES", amount: payroll }, { account: "BANK", amount: -payroll }]);
    // --- term loan EMI on the 7th: principal and interest (interest moved by a journal)
    const emi = P(49860), interest = loanBalance * 105n / 12000n / 100n * 100n, principal = emi - interest;   // 10.5% a year, to the rupee
    if (principal <= 0n) throw new Error("the EMI does not cover the interest");
    bankLine(day(m, 7), "ACH DR-HDFC BANK LTD-TERM LOAN EMI LN772204", `ACH${m}07`, -emi, { account: "LOANS", note: "loan EMI (principal and interest)" });
    post([{ account: "LOANS", amount: emi }, { account: "BANK", amount: -emi }]);
    vouchers.push({ key: `int-${m}`, voucherType: "journal", date: day(m, 7), narration: `Interest component of the ${label} EMI`, reference: "LN772204",
      lines: [{ account: "INTEXP", debit: interest }, { account: "LOANS", credit: interest }] });
    post([{ account: "INTEXP", amount: interest }, { account: "LOANS", amount: -interest }]);
    loanBalance -= principal;
    // --- depreciation on the studio's laptops: a recurring journal, approved once, posting itself at each month end
    post([{ account: "DEPN", amount: DEPRECIATION }, { account: "ACCDEP", amount: -DEPRECIATION }]);
    // --- bank charges
    const chg = P(r.int(180, 640));
    bankLine(day(m, lastDay(m)), "CHGS INCL GST FOR NEFT/RTGS", `CHG${m}`, -chg, { account: "BANKCHG", note: "bank charges" });
    post([{ account: "BANKCHG", amount: chg }, { account: "BANK", amount: -chg }]);
    // --- GST: on the 20th, set off last month's input against output (journal) and pay the rest
    if (m > 7) {
      const setoff = gstInPrev < gstOutPrev ? gstInPrev : gstOutPrev, pay = gstOutPrev - setoff;
      if (setoff > 0n) {
        vouchers.push({ key: `gst-setoff-${m}`, voucherType: "journal", date: day(m, 20), narration: `GSTR-3B set-off for ${["", "", "", "", "", "", "", "Jul", "Aug"][m - 1]} 2026`, reference: `GSTR3B-${m - 1}`,
          lines: [{ account: "GSTOUT", debit: setoff }, { account: "GSTIN", credit: setoff }] });
        post([{ account: "GSTOUT", amount: setoff }, { account: "GSTIN", amount: -setoff }]);
      }
      if (pay > 0n) {
        bankLine(day(m, 20), `GST PAYMENT CPIN 2626${m}0000${r.int(10000, 99999)}`, `GST${m}20`, -pay, { account: "GSTOUT", note: "GST paid with GSTR-3B" });
        post([{ account: "GSTOUT", amount: pay }, { account: "BANK", amount: -pay }]);
      }
    }
    // --- August: a debit nobody recognises, posted to suspense. It is explained (staff airport transfers) only after the
    //     quarter, and a suspense resolution reposts it on the day it is resolved, so at every month end of the quarter it is in suspense.
    if (m === 8) {
      const a = P(4380);
      bankLine(day(8, 14), "UPI/DR/628811920451/RZP*CABZONE/razorpay@icici", "628811920451", -a, { account: "SUSPENSE", note: "unknown: staff airport transfers, explained later" });
      post([{ account: "SUSPENSE", amount: a }, { account: "BANK", amount: -a }]);
      unknown = { date: day(8, 14), amount: a, resolveTo: "TRAVEL" };
    }
    gstOutPrev = -((ledger.get("GSTOUT") ?? 0n) - gstOutStart) ; gstInPrev = (ledger.get("GSTIN") ?? 0n) - gstInStart;
    if (gstOutPrev < 0n) gstOutPrev = 0n;

    // --- the statement: lines in date order with a running balance
    lines.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const opening = bank;
    const rows = ["Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance"];
    for (const l of lines) {
      bank += l.amount;
      rows.push(`${ddmmyyyy(l.date)},"${l.narration}",${l.ref},${ddmmyyyy(l.date)},${l.amount < 0n ? R(-l.amount) : ""},${l.amount > 0n ? R(l.amount) : ""},${R(bank)}`);
    }
    const header = [
      `"HDFC BANK LTD","Statement of account"`,
      `"Account Name :","${COMPANY.name.toUpperCase()}"`,
      `"Account No :","${COMPANY.bank.accountNumber}","Account Type :","CURRENT"`,
      `"IFSC :","${COMPANY.bank.ifsc}","Branch :","KORAMANGALA"`,
      `"Statement From :","${ddmmyyyy(from)}","To :","${ddmmyyyy(to)}"`,
      "",
    ];
    months.push({ label, from, to, vouchers, bankLines: lines, statementCsv: [...header, ...rows].join("\n") + "\n", opening, closing: bank });
    expected.push(new Map(ledger));
  }
  if (!unknown) throw new Error("no unknown line generated");

  // --- October, to the 13th: the September cheque clears (no new entry: it is already in the books), plus routine lines.
  const oct: BankLine[] = [];
  const octFrom = "2026-10-01", octTo = "2026-10-13";
  for (const o of outstanding) oct.push({ date: "2026-10-03", narration: `CHQ PAID-${o.reference.replace("CHQ ", "")}-PIXELFORGE RENDER LABS`, ref: o.reference.replace("CHQ ", ""), amount: -o.amount,
    truth: { account: "CLEARS", note: `clears ${o.reference}, already in the books on 29 September` } });
  const aws = P(r.int(9200, 14800));
  oct.push({ date: "2026-10-05", narration: "POS 4111XXXXXXXX7720 AWS EMEA SARL", ref: "POSAWS10", amount: -aws, truth: { account: "SOFTWARE", note: "software subscription" } });
  post([{ account: "SOFTWARE", amount: aws }, { account: "BANK", amount: -aws }]);
  const rentOct = P(141600);
  oct.push({ date: "2026-10-05", narration: "NEFT DR-PRESTIGE WORKSPACES LLP-PW/10/26", ref: "NDR10051", amount: -rentOct, truth: { account: "CREDITORS", party: "vend-prestige", note: "rent paid in advance of the bill" } });
  post([{ account: "CREDITORS", amount: rentOct }, { account: "BANK", amount: -rentOct }]);
  const octOpening = bank;
  const octRows = ["Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance"];
  for (const l of oct) { bank += l.amount; octRows.push(`${ddmmyyyy(l.date)},"${l.narration}",${l.ref},${ddmmyyyy(l.date)},${R(-l.amount)},,${R(bank)}`); }
  const octCsv = [`"HDFC BANK LTD","Statement of account"`, `"Account Name :","${COMPANY.name.toUpperCase()}"`, `"Account No :","${COMPANY.bank.accountNumber}","Account Type :","CURRENT"`,
    `"IFSC :","${COMPANY.bank.ifsc}","Branch :","KORAMANGALA"`, `"Statement From :","${ddmmyyyy(octFrom)}","To :","${ddmmyyyy(octTo)}"`, "", ...octRows].join("\n") + "\n";
  const october: Month = { label: "Oct", from: octFrom, to: octTo, vouchers: [], bankLines: oct, statementCsv: octCsv, opening: octOpening, closing: bank };
  expected.push(new Map(ledger));
  return { october, months, expected, outstandingAtQuarterEnd: outstanding, unknownLine: unknown };
}
