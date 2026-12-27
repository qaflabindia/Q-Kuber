/** An id for a bank account from its name and last four digits: letters, digits and "-" only, at most 64 characters (the core's rule). */
export const bankAccountIdFor = (bankName: string, accountNumber: string) =>
  `${bankName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "bank"}-${accountNumber.slice(-4)}`;
