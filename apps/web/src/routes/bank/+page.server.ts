import { fail } from "@sveltejs/kit";
import { accountingPeriod } from "@kuber/contracts/accounting-period";
import { bankAccountIdFor } from "$lib/bank-id";
import { api, bankApi, ApiError } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** FIN-CASH-01..03: the book's bank accounts, statement coverage, the reconciliation statement and its certification. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  const a = bankApi(s, s.book!);
  const accounts = await a.accounts().catch(() => null);
  // The ledger accounts a bank account can be registered against: cash-like assets not already registered.
  const taken = new Set((accounts ?? []).map((x) => x.glAccountId));
  const glAccounts = (await api(s).accounts(s.book!).catch(() => [])).filter((x) => x.nature === "asset" && x.is_cash_like && !taken.has(x.account_id)).map((x) => ({ id: x.account_id, name: x.name }));
  const openingDefault = accountingPeriod({},locals.accounting!.to,locals.accounting!.fiscalCalendar??locals.accounting!.fiscalYearStartMonth).from;
  const account = url.searchParams.get("account") ?? accounts?.[0]?.bankAccountId ?? null;
  if (!accounts || !account) return { accounts, account: null, coverage: null, rec: null, certifications: [], exceptions: [], periodEnd: null, glAccounts, openingDefault };
  const coverage = await a.coverage(account).catch(() => null);
  const q = url.searchParams.get("end");
  // With no verified statement yet there is nothing to reconcile at the account's opening date: offer today.
  const periodEnd = q && ISO.test(q) ? q : locals.accounting!.to;
  const [rec, certifications, exceptions] = await Promise.all([a.reconciliation(account, periodEnd).catch(() => null), a.certifications(account).catch(() => []), a.exceptions().catch(() => [])]);
  return { accounts, account, coverage, rec, certifications, exceptions, periodEnd, glAccounts, openingDefault };
};

export const actions: Actions = {
  /** FIN-CASH-01: register one of the book's own bank accounts (the number and IFSC are sealed by the core and shown masked). */
  register: async ({ request, locals }) => {
    const f = await request.formData(), s = locals.session!;
    const get = (k: string) => String(f.get(k) ?? "").trim();
    const bankName = get("bankName"), accountNumber = get("accountNumber").replace(/[\s-]/g, ""), ifsc = get("ifsc").toUpperCase();
    const values = { bankName, glAccountId: get("glAccountId"), ifsc, openingDate: get("openingDate"), currency: get("currency").toUpperCase() || "INR" };           // the number is never sent back to the page
    if (!bankName) return fail(400, { register: { message: "Enter the bank's name.", values } });
    if (!/^[0-9]{6,20}$/.test(accountNumber)) return fail(400, { register: { message: "The account number is 6 to 20 digits.", values } });
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) return fail(400, { register: { message: "The IFSC code is 11 characters: four letters, a zero, then six letters or digits (for example HDFC0001234).", values } });
    if (!ISO.test(values.openingDate)) return fail(400, { register: { message: "Enter the date the account was opened.", values } });
    if (!/^[A-Z]{3}$/.test(values.currency)) return fail(400, { register: { message: "The account currency is a three-letter code such as INR or USD.", values } });
    if (!values.glAccountId) return fail(400, { register: { message: "Choose the ledger account this bank account feeds.", values } });
    try {
      await bankApi(s, s.book!).register({ bankAccountId: bankAccountIdFor(bankName, accountNumber), glAccountId: values.glAccountId, bankName, accountNumber, ifsc, openingDate: values.openingDate, currency: values.currency });
      return { registered: true };
    } catch (e) { return fail(e instanceof ApiError && e.status === 403 ? 403 : 409, { register: { message: e instanceof Error ? e.message : "Could not register the bank account.", values } }); }
  },
  prepare: async ({ request, locals }) => {
    const f = await request.formData();
    const s = locals.session!;
    try { return { prepared: await bankApi(s, s.book!).prepare(String(f.get("account") ?? ""), String(f.get("end") ?? "")) }; }
    catch (e) { return fail(409, { message: e instanceof Error ? e.message : "Could not prepare the certification." }); }
  },
  certify: async ({ request, locals }) => {
    const f = await request.formData();
    const s = locals.session!;
    // Certifying is always a signed command: the certifier's passkey signs this exact plan.
    let assertion: unknown;
    try { assertion = f.get("assertion") ? JSON.parse(String(f.get("assertion"))) : undefined; }
    catch { return fail(400, { code: "bad_signature", message: "That passkey signature could not be read. Try again." }); }
    try { await bankApi(s, s.book!).certify(String(f.get("planId") ?? ""), String(f.get("hash") ?? ""), assertion); return { certified: true }; }
    catch (e) { return fail(e instanceof ApiError && e.code === "step_up_required" ? 403 : 409, { code: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : "Could not certify." }); }
  },
};
