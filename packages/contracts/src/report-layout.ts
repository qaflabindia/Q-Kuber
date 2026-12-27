export const REPORT_NAMES = {
  general: "General ledger", subledger: "Subledger", cash: "Cashbook", bank: "Bank book", party: "Party ledger",
  sales: "Sales register", purchases: "Purchase register", "GSTR-1": "GSTR-1", "GSTR-3B": "GSTR-3B",
  "26Q": "TDS Form 26Q", itr: "Income tax return working paper", epfo: "EPFO contribution schedule", esi: "ESI contribution schedule",
} as const;
export type RegisterKind = keyof typeof REPORT_NAMES;
export const JOURNAL_COLUMNS = ["Date", "Voucher", "Document", "Party", "Narration", "Debit", "Credit", "Balance", "Status"] as const;
export const INVOICE_COLUMNS = ["Date", "Document", "Party", "Particulars", "Currency", "Taxable", "Tax", "Amount", "Status"] as const;
export const PAYROLL_FIELDS = {
  epfo: ["UAN", "Member name", "Gross wages", "EPF wages", "EPS wages", "EDLI wages", "Employee EPF", "Employer EPS", "Employer EPF", "NCP days"],
  esi: ["IP number", "Insured person", "Days paid", "ESI wages", "Employee contribution", "Employer contribution", "Zero-day reason"],
  itr: ["Schedule", "Line item", "Amount INR", "Source reference"],
} as const;
