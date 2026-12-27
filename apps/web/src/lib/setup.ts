import { OrganisationProfile, draftProfile, profileProblems, type OrgType } from "@kuber/contracts/organisation";
import { parseAmount } from "@kuber/contracts";

/** The opening balances and, with a bank balance, its account: the part of setup that can be done later. */
export function openingInput(f: FormData) {
  const get = (key: string) => String(f.get(key) ?? "").trim();
  const openings = ([['BANK', 'bank'], ['CASH', 'cash'], ['LOANS', 'loans']] as const).map(([account, field]) => {
    const amount = get(field);
    const value = amount ? parseAmount(amount) : 0n;
    if (value < 0n) throw new Error(`Enter a non-negative opening balance for ${field}.`);
    return { account, field, amount, value };
  });
  let bank;
  if (openings[0].value !== 0n) {
    const bankName = get("bankName"), accountNumber = get("accountNumber").replace(/[\s-]/g, ""), ifsc = get("ifsc").toUpperCase();
    if (!bankName) throw new Error("Enter the bank's name for the opening bank balance.");
    if (!/^[0-9]{6,20}$/.test(accountNumber)) throw new Error("Enter a bank account number of 6 to 20 digits.");
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new Error("Enter a valid 11-character IFSC code.");
    bank = { bankName, accountNumber, ifsc };
  }
  return { openings, bank };
}

export function setupInput(f: FormData) {
  const get = (key: string) => String(f.get(key) ?? "").trim();
  const entityType = get("type");
  if (!["individual", "household", "freelancer", "company", "nonprofit", "government"].includes(entityType)) throw new Error("Choose who these books are for.");
  const territory = (get("country") === "other" ? get("countryCode") : get("country")).toUpperCase();
  if (!/^[A-Z]{2}$/.test(territory)) throw new Error("Choose a country and enter its two-letter code if using Other country.");
  const orgType = (entityType === "company" ? get("orgType") : entityType) as OrgType;
  if (entityType === "company" && !["trading", "manufacturing", "service"].includes(orgType)) throw new Error("Choose the company's activity.");
  const profile = OrganisationProfile.parse({
    ...draftProfile(orgType, territory, get("legalName")),
    identity: { legalName: get("legalName"), orgType, legalForm: get("legalForm") || undefined, incorporatedOn: get("incorporatedOn") || undefined },
    registration: { companyNumber: get("companyNumber") || undefined, taxId: get("taxId").toUpperCase() || undefined,
      tan: territory === "IN" ? get("tan").toUpperCase() || undefined : undefined,
      gstins: territory === "IN" && get("indirectTax") ? [{ state: get("state"), gstin: get("indirectTax").toUpperCase() }] : [],
      vatNumber: territory !== "IN" ? get("indirectTax") || undefined : undefined },
    contact: { registeredAddress: { line1: get("address"), city: get("city"), state: get("state"), postalCode: get("postalCode"), country: territory }, email: get("email") || undefined },
    reporting: { ...draftProfile(orgType, territory).reporting, fiscalYearStartMonth: Number(get("fiscalYearStartMonth")), booksBeginOn: get("asOf") },
  });
  const problems = profileProblems(profile);
  if (problems.length) throw new Error(problems.join(". "));
  const { openings, bank } = openingInput(f);
  return { entityType, profile, openings, bank };
}
