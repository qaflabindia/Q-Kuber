import { fail } from "@sveltejs/kit";
import { api, cashApi } from "$lib/server/api";
import { paise, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/** FIN-CASH-04/05: the cash position by account and the 13-week forecast with its assumptions. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, c = cashApi(s, s.book!);
  const asked = url.searchParams.get("asOf") ?? "";
  const asOf = ISO.test(asked) ? asked : locals.accounting!.today;
  const [position, forecast, accounts, recurring] = await Promise.all([c.position(asOf).catch(() => null), c.forecast(asOf).catch(() => null), api(s).accounts(s.book!).catch(() => []),
    c.proposals(asOf).then((r) => r.proposals).catch(() => null)]);
  const cashAccounts = accounts.filter((x) => x.nature === "asset" && x.is_cash_like && !x.is_group_account).map((x) => ({ id: x.account_id, name: x.name }));
  const loanAccounts = accounts.filter((x) => x.nature === "liability" && !x.is_group_account).map((x) => ({ id: x.account_id, name: x.name }));
  return { asOf, position, forecast, cashAccounts, loanAccounts, recurring };
};

const done = (message: string) => ({ done: message });
export const actions: Actions = {
  restrict: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), amount = paise(f.get("amount"));
    if (!amount || !ISO.test(str(f, "from"))) return fail(400, { code: "bad_request", message: "Give the amount in rupees and the date the restriction starts." });
    try { await cashApi(s, s.book!).restrict({ glAccountId: str(f, "glAccountId"), amount, reason: str(f, "reason"), from: str(f, "from"), until: str(f, "until") || null }); return done("Restricted: it is no longer usable cash."); }
    catch (e) { return problem(e, "Could not record the restriction."); }
  },
  release: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await cashApi(s, s.book!).release(str(f, "restrictionId"), str(f, "on"), str(f, "reason")); return done("Restriction released."); }
    catch (e) { return problem(e, "Could not release it."); }
  },
  facility: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), limit = paise(f.get("limit"));
    if (!limit) return fail(400, { code: "bad_amount", message: "Enter the facility limit in rupees." });
    try { await cashApi(s, s.book!).facility({ lender: str(f, "lender"), limit, loanAccountId: str(f, "loanAccountId"), committed: str(f, "committed") === "yes", expiresOn: str(f, "expiresOn") || null }); return done("Facility recorded."); }
    catch (e) { return problem(e, "Could not record the facility."); }
  },
  policy: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), min = paise(f.get("minimumCash") || "0");
    if (min === null) return fail(400, { code: "bad_amount", message: "Enter the minimum cash in rupees." });
    try { await cashApi(s, s.book!).policy(min, Number(str(f, "horizonWeeks") || "13")); return done("Policy saved."); }
    catch (e) { return problem(e, "Could not save the policy."); }
  },
  item: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), kind = str(f, "kind") === "override" ? "override" : "manual";
    const amount = kind === "manual" ? paise(f.get("amount")) : null;
    if (kind === "manual" && !amount) return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    try {
      await cashApi(s, s.book!).item({ kind, ref: kind === "override" ? str(f, "ref") : null, direction: kind === "manual" ? (str(f, "direction") === "in" ? "in" : "out") : null, amount,
        date: str(f, "date"), probabilityPercent: Number(str(f, "probability") || "100"), owner: str(f, "owner"), confidence: str(f, "confidence") || "medium",
        description: str(f, "description"), recurrence: str(f, "recurrence") || "none", until: str(f, "until") || null });
      return done("Forecast updated.");
    } catch (e) { return problem(e, "Could not save the assumption."); }
  },
  realise: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await cashApi(s, s.book!).realise(str(f, "itemId"), str(f, "journalId")); return done("The actual replaces the forecast item."); }
    catch (e) { return problem(e, "Could not link the actual."); }
  },
  acceptProposal: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), until = str(f, "until");
    if (until && !ISO.test(until)) return fail(400, { code: "bad_date", message: "Give the end date as a date, or leave it empty." });
    try {
      await cashApi(s, s.book!).acceptProposal(str(f, "proposalId"), { owner: str(f, "owner") || undefined, until: until || null, probabilityPercent: Number(str(f, "probability") || "100") });
      return done("Added to the forecast as a recurring assumption. Nothing was posted: the bank statement still confirms each payment.");
    } catch (e) { return problem(e, "Could not accept the proposal."); }
  },
  dismissProposal: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await cashApi(s, s.book!).dismissProposal(str(f, "proposalId"), str(f, "reason")); return done("Dismissed: this pattern will not be proposed again."); }
    catch (e) { return problem(e, "Could not dismiss the proposal."); }
  },
  remove: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await cashApi(s, s.book!).remove(str(f, "itemId"), str(f, "reason")); return done("Removed from the forecast."); }
    catch (e) { return problem(e, "Could not remove it."); }
  },
};
