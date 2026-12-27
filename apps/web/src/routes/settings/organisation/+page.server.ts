/**
 * Organisation settings: profile, registrations, contact, reporting (territory, framework, fiscal
 * year), finance modules, and the seat licence (read only: the platform operator sets it). The core
 * checks every save: identity and contact need settings.manage or account.close; type, territory,
 * framework, fiscal year and modules need account.close. Saving also carries the framework, fiscal year
 * and organisation type onto each book through the book's own commands, unless a period there is
 * locked or closed (lib/server/organisation-books.ts).
 */
import { error, fail } from "@sveltejs/kit";
import { api, members, ApiError } from "$lib/server/api";
import { applyOrganisationToBooks } from "$lib/server/organisation-books";
import { ReportBrand, MAX_LOGO_BYTES, draftProfile, withDependencies, financeModule, type OrganisationProfileInput, type OrgType } from "@kuber/contracts/organisation";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const m = members(s);
  const me = await m.me().catch((e) => { throw e instanceof ApiError ? error(e.status, e.message) : error(502, "Q-Kuber's ledger service isn't reachable."); });
  const canEdit = me.permissions.includes("settings.manage") || me.permissions.includes("account.close");
  if (!canEdit && !me.permissions.includes("read")) throw error(403, "Your role does not include organisation settings.");
  const [organisation, licence, framework] = await Promise.all([
    m.organisation(),
    me.permissions.includes("members.read") ? m.licence().catch(() => null) : Promise.resolve(null),
    s.book ? api(s).frameworkInfo(s.book).catch(() => null) : Promise.resolve(null),
  ]);
  return {
    organisation,
    draft: organisation?.profile ?? draftProfile("service", "IN"),
    licence, framework, book: s.book,
    canEdit, canEditBrand: canEdit && me.books === null, canChangeStructure: me.permissions.includes("account.close"),
  };
};

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const optional = (f: FormData, k: string) => str(f, k) || undefined;
const address = (f: FormData, p: string) => ({ line1: optional(f, `${p}.line1`), line2: optional(f, `${p}.line2`), city: optional(f, `${p}.city`),
  state: optional(f, `${p}.state`), postalCode: optional(f, `${p}.postalCode`), country: optional(f, `${p}.country`) });
/** "State: GSTIN" per line. */
const gstins = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
  const i = l.lastIndexOf(":");
  return i > 0 ? { state: l.slice(0, i).trim(), gstin: l.slice(i + 1).trim().toUpperCase() } : { state: "-", gstin: l.toUpperCase() };
});
/** "Name | Role | Identifier" per line. */
const people = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
  const [name = "", role = "", identifier] = l.split("|").map((x) => x.trim());
  return { name, role: role || "-", identifier: identifier || undefined };
});

export const actions: Actions = {
  save: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const selected = f.getAll("modules").map(String);
    const modules = withDependencies(selected);
    const added = modules.filter((id) => !selected.includes(id)).map((id) => financeModule(id)!.label);
    const profile: OrganisationProfileInput = {
      identity: { legalName: str(f, "legalName"), tradeName: optional(f, "tradeName"), orgType: str(f, "orgType") as OrgType,
        legalForm: (optional(f, "legalForm") as never) ?? undefined, industry: optional(f, "industry"), industryCode: optional(f, "industryCode"),
        incorporatedOn: optional(f, "incorporatedOn") },
      registration: { companyNumber: optional(f, "companyNumber"), taxId: optional(f, "taxId")?.toUpperCase(), tan: optional(f, "tan")?.toUpperCase(),
        gstins: gstins(str(f, "gstins")), gstScheme: (optional(f, "gstScheme") as never) ?? undefined, vatNumber: optional(f, "vatNumber"),
        msmeNumber: optional(f, "msmeNumber"),
        nonprofit: { reg12A: optional(f, "reg12A"), reg80G: optional(f, "reg80G"), fcra: optional(f, "fcra"), csr1: optional(f, "csr1"), charityNumber: optional(f, "charityNumber") } },
      contact: { registeredAddress: address(f, "registered"), businessAddress: address(f, "business"),
        phone: optional(f, "phone"), email: optional(f, "email"), website: optional(f, "website"), people: people(str(f, "people")) },
      reporting: { territory: str(f, "territory").toUpperCase(), framework: str(f, "framework") as never, fiscalYearStartMonth: Number(f.get("fiscalYearStartMonth") ?? 4),
        booksBeginOn: optional(f, "booksBeginOn"), sizeClass: (optional(f, "sizeClass") as never) ?? undefined, audit: (optional(f, "audit") as never) ?? undefined,
        rounding: (optional(f, "rounding") as never) ?? "units", numberFormat: (optional(f, "numberFormat") as never) ?? "indian" },
      modules,
    };
    if (f.has("brandStyle")) {
      const upload = f.get("brandLogo");
      if (upload && typeof upload !== "string" && upload.size > MAX_LOGO_BYTES)
        return fail(422, { message: "Choose a PNG logo under 128 KiB.", profile });
      const current = await members(s).organisation();
      const logoPng = upload && typeof upload !== "string" && upload.size
        ? Buffer.from(await upload.arrayBuffer()).toString("base64")
        : f.has("removeLogo") ? null : current?.profile.reportBrand?.logoPng ?? null;
      const brand = ReportBrand.safeParse({ logoPng, accents: f.getAll("accent"), style: str(f, "brandStyle"),
        headingFont: str(f, "headingFont"), bodyFont: str(f, "bodyFont"), footer: str(f, "brandFooter") });
      if (!brand.success) return fail(422, { message: brand.error.issues.map(i => i.message).join(". "), profile });
      profile.reportBrand = brand.data;
      profile.reportBrandEditor = optional(f, "brandEditor") ?? null;
    }
    let saved;
    try { saved = await members(s).saveOrganisation(profile, Number(f.get("version") ?? 0)); }
    catch (e) {
      return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { message: e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.", profile });
    }
    const notes: string[] = ["Organisation settings saved."];
    if (added.length) notes.push(`Also switched on what the chosen modules need: ${added.join(", ")}.`);
    // Each book keeps what its locked or closed periods were certified under; the others follow the saved settings.
    notes.push(...await applyOrganisationToBooks(api(s), saved.profile.reporting, saved.profile.identity.orgType, s.book ?? undefined));
    return { ok: true, message: notes.join(" "), saved };
  },
};
