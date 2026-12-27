export const SETUP_COUNTRIES = [
  { code: "IN", name: "India", company: "CIN / LLPIN", tax: "PAN", indirect: "GSTIN" },
  { code: "GB", name: "United Kingdom", company: "Company number", tax: "Tax reference (UTR)", indirect: "VAT number" },
  { code: "US", name: "United States", company: "State registration number", tax: "EIN", indirect: "Sales tax registration" },
  { code: "SG", name: "Singapore", company: "UEN", tax: "Tax reference", indirect: "GST registration number" },
  { code: "AE", name: "United Arab Emirates", company: "Trade licence number", tax: "Tax registration number", indirect: "VAT registration number" },
  { code: "AU", name: "Australia", company: "ACN", tax: "ABN", indirect: "GST registration number" },
  { code: "CA", name: "Canada", company: "Corporation number", tax: "Business number", indirect: "GST/HST registration number" },
  { code: "other", name: "Other country", company: "Entity registration number", tax: "Tax identification number", indirect: "Indirect tax registration number" },
] as const;
