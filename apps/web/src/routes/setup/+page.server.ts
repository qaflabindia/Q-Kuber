import { fail, redirect } from "@sveltejs/kit";
import { accountingToday, accountingPeriod } from "@kuber/contracts/accounting-period";
import { api, bankApi, members, ApiError } from "$lib/server/api";
import { COOKIE, cookieOptions, encode } from "$lib/server/session";
import { openingInput, setupInput } from "$lib/setup";
import { SETUP_BOOK, SETUP_ROLES, setupStillOpen } from "$lib/server/setup-state";
import type { Session } from "$lib/server/session";
import { entityTypeFor } from "@kuber/contracts/organisation";
import { bankAccountIdFor } from "$lib/bank-id";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session;
  // Books already open: only a setup that can still be finished is shown, and only its remaining step.
  if (s?.book && !(await setupStillOpen(s))) throw redirect(303, "/");
  const saved = s?.book ? await members(s).organisation().catch(() => null) : null;
  const integrations = s ? await members(s).integrations().catch(() => null) : null;
  // With no organisation saved yet, the whole form is still needed.
  return { today: accountingToday(), integrations, resume: saved ? { name: saved.profile.identity.legalName } : null };
};

type Openings = ReturnType<typeof openingInput>;

/** Register the opening bank account, then declare each balance. Both are safe to send again. */
async function postOpenings(s: Session, { openings, bank }: Openings, asOf: string) {
  const a = api(s);
  if (bank) {
    const banks = bankApi(s, SETUP_BOOK);
    const bankAccountId = bankAccountIdFor(bank.bankName, bank.accountNumber);
    const registered = (await banks.accounts()).find((account) => account.glAccountId === "BANK");
    if (registered && registered.bankAccountId !== bankAccountId) throw new Error("The opening bank account is already registered with different details. Use those details to finish setup, then manage accounts under Banks.");
    if (!registered) await banks.register({ ...bank, bankAccountId, glAccountId: "BANK", openingDate: asOf, currency: "INR" });
  }
  for (const { account, field, amount, value } of openings) {
    if (value === 0n) continue;
    try { await a.openingBalance(SETUP_BOOK, account, amount, asOf); }
    catch (e) {
      if (e instanceof ApiError && e.code === "opening_exists") continue;
      throw new Error(`Opening balance for ${field}: ${e instanceof Error ? e.message : "not accepted"}`);
    }
  }
}

/**
 * Finish a setup from the organisation already saved. The profile is not saved again, so later changes
 * under Settings stay. What the book still lacks of it is applied; a personal book keeps its own type.
 */
async function finish(s: Session, f: FormData, saved: NonNullable<Awaited<ReturnType<ReturnType<typeof members>["organisation"]>>>) {
  const a = api(s);
  const asOf = String(f.get("asOf") || accountingToday());
  const { reporting, identity } = saved.profile;
  let input;
  try {
    input = openingInput(f);
    accountingPeriod({ postingDate: asOf }, accountingToday(), reporting.fiscalYearStartMonth);
  } catch (e) { return fail(400, { message: e instanceof Error ? e.message : "Check the opening balances." }); }
  try {
    const info = await a.frameworkInfo(SETUP_BOOK);
    if (info.framework !== reporting.framework) await a.setFramework(SETUP_BOOK, reporting.framework, "Initial organisation setup");
    if (info.fiscalYearStartMonth !== reporting.fiscalYearStartMonth) await a.setFiscalYear(SETUP_BOOK, reporting.fiscalYearStartMonth, "Initial organisation setup");
    const entityType = entityTypeFor(identity.orgType);
    if (info.purpose === "business" && info.entityType !== entityType) await a.setEntityType(SETUP_BOOK, entityType, "Initial organisation setup");
    await postOpenings(s, input, asOf);
  } catch (e) {
    return fail(422, { message: e instanceof Error ? e.message : "Could not finish setup. Retry to complete the remaining steps." });
  }
  return null;
}

export const actions: Actions = {
  default: async ({ request, locals, cookies }) => {
    const s = locals.session!;
    if (!SETUP_ROLES.includes(s.role)) return fail(403, { message: "Only a superuser or controller can open books. Ask your workspace's superuser." });
    const f = await request.formData();
    if (s.book) {
      if (!(await setupStillOpen(s))) return fail(409, { message: "These books are already in use. Change their details under Settings." });
      const saved = await members(s).organisation().catch(() => null);
      if (saved) {
        const refused = await finish(s, f, saved);
        if (refused) return refused;
        throw redirect(303, "/");
      }
    }
    let input;
    const asOf = String(f.get("asOf") || accountingToday());
    f.set("asOf", asOf);
    try {
      input = setupInput(f);
      accountingPeriod({ postingDate: asOf }, accountingToday(), input.profile.reporting.fiscalYearStartMonth);
    } catch (e) { return fail(400, { message: e instanceof Error ? e.message : "Check the setup details." }); }
    const { entityType, profile } = input;
    const fiscalYearStartMonth = profile.reporting.fiscalYearStartMonth;
    // ORG-14: say so before opening a second set of books for a firm this person already has. A warning only:
    // "Set up anyway" sends `anyway`, and a check that cannot be made stops nothing.
    if (!f.get("anyway") && !s.book) {
      const same = await members(s).sameFirm(profile.identity.legalName).catch(() => null);
      if (same?.legalName) return fail(409, { sameFirm: same.legalName });
    }
    const a = api(s);
    const book = SETUP_BOOK;
    try {
      await a.openBook(book, s.tenant, entityType,fiscalYearStartMonth);
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "book_exists")) return fail(502, { message: e instanceof Error ? e.message : "Could not open the books." });
    }
    try {
      const m = members(s);
      const existing = await m.organisation();
      await m.saveOrganisation(profile, existing?.version ?? 0);
      await a.setFramework(book, profile.reporting.framework, "Initial organisation setup");
      await a.setFiscalYear(book, fiscalYearStartMonth, "Initial organisation setup");
      await a.setEntityType(book, entityType, "Initial organisation setup");
      await postOpenings(s, input, asOf);
    } catch (e) {
      return fail(422, { message: e instanceof Error ? e.message : "Could not finish setup. Retry to complete the remaining steps." });
    }
    cookies.set(COOKIE, encode({ ...s, book, issuedAt: Date.now() }), cookieOptions);
    // ORG-12: whoever can manage settings (the founding superuser) connects the workspace's own model
    // provider, message service and OTP service next; every part is optional and can be skipped.
    throw redirect(303, ["superuser", "owner", "admin"].includes(s.role) ? "/setup/connections" : "/");
  },
};
