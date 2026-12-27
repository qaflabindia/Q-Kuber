import { z } from "zod";

export const BRAND_FONTS = ["DejaVu Sans", "DejaVu Serif", "DejaVu Sans Mono"] as const;
export const BRAND_STYLES = ["classic", "modern", "compact"] as const;
export const PUBLICATION_FORMATS = ["docx", "pdf", "html", "md"] as const;
export const ReportFormat = z.enum(["csv", "json", ...PUBLICATION_FORMATS]);
export const MAX_LOGO_BYTES = 128 * 1024;
const accent = z.string().regex(/^#[a-fA-F0-9]{6}$/, "Use a six-digit hex colour");
const logo = z.string().max(4 * Math.ceil(MAX_LOGO_BYTES / 3)).regex(/^[a-zA-Z0-9+/]+={0,2}$/)
  .refine((value) => {
    try {
      const bytes = atob(value);
      const word = (i: number) => [...bytes.slice(i, i+4)].reduce((n,c) => n*256+c.charCodeAt(0), 0);
      return bytes.length <= MAX_LOGO_BYTES && bytes.startsWith("\x89PNG\r\n\x1a\n") &&
        word(8) === 13 && bytes.slice(12,16) === "IHDR" && word(16) > 0 && word(16) <= 2048 &&
        word(20) > 0 && word(20) <= 2048 && bytes.slice(-8,-4) === "IEND";
    } catch { return false; }
  }, "Use a PNG logo up to 128 KiB and 2048 pixels per side");

export const ReportBrand = z.strictObject({
  logoPng: logo.nullable(), style: z.enum(BRAND_STYLES), accents: z.tuple([accent, accent, accent]),
  headingFont: z.enum(BRAND_FONTS), bodyFont: z.enum(BRAND_FONTS), footer: z.string().trim().max(160),
});
export type ReportBrand = z.infer<typeof ReportBrand>;
export const DEFAULT_REPORT_BRAND: ReportBrand = { logoPng: null, style: "classic",
  accents: ["#19374B", "#177466", "#B67B32"], headingFont: "DejaVu Serif", bodyFont: "DejaVu Sans", footer: "" };
export const BrandUpdate = z.strictObject({ expectedVersion: z.number().int().nonnegative(), changes: ReportBrand.partial().refine(
  (patch) => Object.keys(patch).length > 0, "Choose at least one brand setting to update") });
