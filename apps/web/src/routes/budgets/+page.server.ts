import { fail } from "@sveltejs/kit";
import { api, planningApi } from "$lib/server/api";
import { paise, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const done = (message: string) => ({ done: message });
/** The fiscal year containing a date, from its start month (the form's default; any year can be typed). */
function fiscalYear(on: string, startMonth: number) {
  const y = Number(on.slice(0, 4)), m = Number(on.slice(5, 7)), sy = m >= startMonth ? y : y - 1;
  const from = `${sy}-${String(startMonth).padStart(2, "0")}-01`;
  const to = new Date(Date.UTC(sy + 1, startMonth - 1, 0)).toISOString().slice(0, 10);
  return { from, to };
}

/** FIN-PLAN-01..03: the approved budget against actuals and commitments, versions, spending requests and transfers. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, p = planningApi(s, s.book!);
  const asked = url.searchParams.get("on") ?? "";
  const on = ISO.test(asked) ? asked : locals.accounting!.today;
  const [view, accounts] = await Promise.all([p.view(on).catch(() => null), api(s).accounts(s.book!).catch(() => [])]);
  const plannable = accounts.filter((x) => !x.is_group_account && (x.nature === "income" || x.nature === "expense" || (x.nature === "asset" && !x.is_cash_like)))
    .map((x) => ({ id: x.account_id, name: x.name, nature: x.nature }));
  return { on, view, accounts: plannable, fiscal: fiscalYear(on, locals.accounting!.fiscalYearStartMonth) };
};

/**
 * Lines pasted one per row: account, segment, month (YYYY-MM), amount in rupees, owner, driver. A blank segment is the
 * whole account; a header row is skipped.
 */
function parseLines(text: string) {
  const out: { accountId: string; segment: string | null; month: string; amount: string; owner: string; driver: string | null }[] = [];
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || /^account\b/i.test(line)) continue;
    const c = line.split(/\t|,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((x) => x.trim().replace(/^"|"$/g, ""));
    const amount = paise(c[3] ?? "");
    if (!c[0] || !/^\d{4}-\d{2}$/.test(c[2] ?? "") || amount === null || !c[4]) throw new Error(`Row ${n + 1}: expected account, segment, month (YYYY-MM), amount, owner, driver`);
    out.push({ accountId: c[0], segment: c[1] || null, month: c[2]!, amount, owner: c[4]!, driver: c[5] || null });
  }
  return out;
}

export const actions: Actions = {
  version: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    let lines;
    try { lines = parseLines(str(f, "lines")); } catch (e) { return fail(400, { code: "bad_lines", message: (e as Error).message }); }
    if (!lines.length) return fail(400, { code: "bad_lines", message: "Add at least one line." });
    try {
      const p = planningApi(s, s.book!), kind = str(f, "kind");
      const v = await p.createVersion({ kind, name: str(f, "name"), fiscalYearFrom: str(f, "fiscalYearFrom"), fiscalYearTo: str(f, "fiscalYearTo"), basis: str(f, "basis") || "accrual",
        cash: str(f, "cash") === "yes", control: kind === "budget" ? str(f, "control") || "hard" : "none", dimension: str(f, "dimension") || null, revises: str(f, "revises") || null,
        asOf: kind === "forecast" ? locals.accounting!.today : null, assumptions: str(f, "assumptions") || null });
      await p.setLines(v.versionId, lines);
      await p.submit(v.versionId);
      return done(`${v.name} submitted for approval by someone else.`);
    } catch (e) { return problem(e, "Could not save the version."); }
  },
  decide: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).decide(str(f, "versionId"), str(f, "approved") === "yes", str(f, "note")); return done(str(f, "approved") === "yes" ? "Approved." : "Sent back."); }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
  request: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), amount = paise(f.get("amount"));
    if (!amount || !ISO.test(str(f, "date"))) return fail(400, { code: "bad_request", message: "Give the amount in rupees and the date." });
    const how = str(f, "authority");
    try {
      await planningApi(s, s.book!).request({ accountId: str(f, "accountId"), segment: str(f, "segment") || null, amount, date: str(f, "date"), description: str(f, "description"), partyId: str(f, "partyId") || null,
        override: how === "override" ? { reason: str(f, "reason") } : null, emergency: how === "emergency" ? { reason: str(f, "reason"), ratifyBy: str(f, "ratifyBy") } : null });
      return done("Requested: the amount is reserved until it is decided.");
    } catch (e) { return problem(e, "Could not raise the request."); }
  },
  decideRequest: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).decideRequest(str(f, "requestId"), str(f, "approved") === "yes", str(f, "note")); return done(str(f, "approved") === "yes" ? "Approved: it is now a commitment." : "Rejected: the reservation is released."); }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
  ratify: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).ratify(str(f, "requestId"), str(f, "note")); return done("Ratified."); }
    catch (e) { return problem(e, "Could not ratify."); }
  },
  close: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).close(str(f, "requestId"), str(f, "reason")); return done("Commitment closed: what was left is released."); }
    catch (e) { return problem(e, "Could not close the commitment."); }
  },
  transfer: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData(), amount = paise(f.get("amount"));
    if (!amount) return fail(400, { code: "bad_amount", message: "Enter the amount in rupees." });
    try {
      await planningApi(s, s.book!).transfer({ versionId: str(f, "versionId"), fromAccountId: str(f, "fromAccountId"), fromSegment: str(f, "fromSegment") || null, toAccountId: str(f, "toAccountId"),
        toSegment: str(f, "toSegment") || null, amount, reason: str(f, "reason") });
      return done("Transfer requested: someone else approves it.");
    } catch (e) { return problem(e, "Could not request the transfer."); }
  },
  decideTransfer: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await planningApi(s, s.book!).decideTransfer(str(f, "transferId"), str(f, "approved") === "yes", str(f, "note")); return done("Transfer decided."); }
    catch (e) { return problem(e, "Could not record the decision."); }
  },
};
