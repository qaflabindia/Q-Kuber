/**
 * Recurring journals and prepaid/accrual schedules (FIN-GL-02, FIN-GL-03).
 *
 * A schedule is defined here, then approved once through the schedule_approve plan by a person other
 * than the one who defined it; after that the scheduler posts each month's entry as the system, at most
 * once per period and never above the approved amount, and an entry it cannot post becomes an exception
 * here. Cancelling is a schedule_cancel plan. The core checks every rule (ops guard, maker-checker,
 * locked periods, kill switch); the page prepares plans and shows them for approval in a plan card.
 */
import { fail } from "@sveltejs/kit";
import { api, ApiError, members } from "$lib/server/api";
import { rupeesToPaise } from "$lib/rupees";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  if (!s.book) return { book: null, schedules: [], exceptions: [], accounts: [], canPrepare: false, principal: s.principal };
  const [schedules, exceptions, accounts, me] = await Promise.all([
    api(s).journalSchedules(s.book).catch(() => null),
    api(s).scheduleExceptions(s.book).catch(() => []),
    api(s).accounts(s.book).catch(() => []),
    members(s).me().catch(() => null),
  ]);
  return { book: s.book, schedules, exceptions, accounts, canPrepare: !!me?.permissions.includes("plan.prepare"), principal: s.principal };
};

const problem = (e: unknown, form: string, extra: Record<string, unknown> = {}) =>
  fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { form, message: e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.", ...extra });
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
/** Rupees as the core's /schedules API takes them: plain digits with up to two decimals. */
const rupees = (raw: string) => { const p = rupeesToPaise(raw); return p && p !== "0" ? `${p.slice(0, -2) || "0"}.${p.slice(-2).padStart(2, "0")}` : null; };

export const actions: Actions = {
  create: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const kind = str(f, "kind"), name = str(f, "name"), start = str(f, "start"), end = str(f, "end"), dayRaw = str(f, "day");
    const keep = Object.fromEntries([...f.entries()].map(([k, v]) => [k, String(v)]));
    const bad = (message: string) => fail(400, { form: "create", message, values: keep });
    if (kind !== "recurring" && kind !== "recognition") return bad("Choose a recurring journal or a prepaid/accrual schedule.");
    if (name.length < 2) return bad("Give the schedule a narration; every entry it posts carries it.");
    if (!ISO.test(start) || !ISO.test(end)) return bad("Give the first and last dates.");
    if (end < start) return bad("The last date must not be before the first.");
    const day = dayRaw === "last" || dayRaw === "" ? "last" : Number(dayRaw);
    if (day !== "last" && !(Number.isInteger(day) && day >= 1 && day <= 28)) return bad("Post on a day from 1 to 28, or on the last day of the month.");
    let body: Record<string, unknown>;
    if (kind === "recurring") {
      const debit = str(f, "debitAccount"), credit = str(f, "creditAccount"), amount = rupees(str(f, "amount"));
      if (!debit || !credit) return bad("Choose the account to debit and the account to credit.");
      if (debit === credit) return bad("Debit and credit must be different accounts.");
      if (!amount) return bad("Give the monthly amount in rupees.");
      body = { name, kind, start, end, day, autoReverse: f.get("autoReverse") === "on",
        lines: [{ accountId: debit, debit: amount }, { accountId: credit, credit: amount }] };
    } else {
      const type = str(f, "recType"), total = rupees(str(f, "total")), expenseAccount = str(f, "expenseAccount"), balanceAccount = str(f, "balanceAccount");
      if (type !== "prepaid" && type !== "accrual") return bad("Choose prepaid or accrual.");
      if (!total) return bad("Give the total to recognise, in rupees.");
      if (!expenseAccount || !balanceAccount) return bad(`Choose the expense account and the ${type === "prepaid" ? "prepaid asset" : "accrued liability"} account.`);
      if (expenseAccount === balanceAccount) return bad("The expense and balance accounts must be different.");
      body = { name, kind, start, end, day, recognition: { basis: "straight_line_monthly", type, total, expenseAccount, balanceAccount } };
    }
    try {
      const v = await api(s).createJournalSchedule(s.book!, body);
      return { form: "create", ok: true, message: `Defined. Prepare its approval below; someone other than you approves it.`, scheduleId: v.scheduleId };
    } catch (e) { return problem(e, "create", { values: keep }); }
  },

  approve: async ({ request, locals }) => {
    const s = locals.session!;
    const scheduleId = str(await request.formData(), "scheduleId");
    try { return { form: "plan", scheduleId, plan: await api(s).plan(s.book!, "schedule_approve", { scheduleId }) }; }
    catch (e) { return problem(e, "plan", { scheduleId }); }
  },

  cancel: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const scheduleId = str(f, "scheduleId"), effective = str(f, "effective"), releaseTo = str(f, "releaseTo");
    if (!ISO.test(effective)) return fail(400, { form: "plan", scheduleId, message: "Give the date after which the schedule stops." });
    try { return { form: "plan", scheduleId, plan: await api(s).plan(s.book!, "schedule_cancel", { scheduleId, effective, ...(releaseTo ? { releaseTo } : {}) }) }; }
    catch (e) { return problem(e, "plan", { scheduleId }); }
  },

  dismiss: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const id = str(f, "id"), note = str(f, "note");
    if (note.length < 3) return fail(400, { form: "dismiss", id, message: "Say why this entry will not be posted." });
    try {
      await api(s).dismissScheduleException(id, note.slice(0, 500));
      return { form: "dismiss", ok: true, message: "Dismissed. That entry will not be attempted again." };
    } catch (e) { return problem(e, "dismiss", { id }); }
  },
};
