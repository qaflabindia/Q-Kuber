import { fail } from "@sveltejs/kit";
import { api, members } from "$lib/server/api";
import { coreQuery, readDaybookUrl } from "$lib/daybook";
import { normaliseViewQuery } from "@kuber/contracts/daybook";
import type { PageServerLoad } from "./$types";

/**
 * The day book: journals in a Day / Month / Quarter / Year window (fiscal quarters and years) or the selected
 * accounting period, narrowed by a filter that the core applies to the whole window, 50 at a time. The URL holds
 * the period and every filter, so a view can be bookmarked, shared or saved.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, a = api(s), acc = locals.accounting!;
  const spec = acc.fiscalCalendar ?? acc.fiscalYearStartMonth;
  const state = readDaybookUrl(url.searchParams, { from: acc.from, to: acc.to, today: acc.today, spec });
  const focus = url.searchParams.get("focus");
  const [page, focused, accounts, parties, me, views] = await Promise.all([
    a.searchJournals(s.book!, coreQuery(state)).catch((e) => ({ error: e instanceof Error ? e.message : "The day book could not be loaded." })),
    // A journal linked from elsewhere (?focus=) is shown even when the filter would hide it.
    focus ? a.journals(s.book!, 1, undefined, { focus }).catch(() => []) : Promise.resolve([]),
    a.accounts(s.book!).catch(() => []), a.parties().catch(() => []), members(s).me().catch(() => null), a.journalViews(s.book!).catch(() => []),
  ]);
  return {
    window: state.window, filter: state.filter, cursor: state.cursor, spec, today: acc.today,
    page: "error" in page ? null : page, loadError: "error" in page ? page.error : null,
    focus, focusedJournal: focused[0] ?? null,
    accounts: accounts.map((x) => ({ account_id: x.account_id, name: x.name, nature: x.nature, is_cash_like: !!x.is_cash_like })),
    names: Object.fromEntries(accounts.map((x) => [x.account_id, x.name])),
    parties: (parties ?? []).map((p) => ({ partyId: p.partyId, name: p.name })),
    partyNames: Object.fromEntries((parties ?? []).map((p) => [p.partyId, p.name])),
    canEditPosted: !!me?.permissions.includes("journal.edit"),
    me: me?.principal ?? s.principal,
    views,
  };
};

export const actions = {
  edit: async ({ request, locals }: { request: Request; locals: App.Locals }) => {
    const f = await request.formData();
    const id = String(f.get("journalId") ?? ""), narration = String(f.get("narration") ?? "").trim(), txnDate = String(f.get("txnDate") ?? "").trim(), reason = String(f.get("reason") ?? "").trim();
    if (!id || !reason || reason.length < 3) return { action: "edit", id, ok: false, message: "Give the edit a reason (at least 3 characters)." };
    try {
      const r = await api(locals.session!).editPosted(locals.session!.book!, id, { ...(narration ? { narration } : {}), ...(txnDate ? { txnDate } : {}), reason });
      return { action: "edit", id, ok: true, message: `Edited. Replacement ${r.replacementJournalId} was posted; the original remains in history.` };
    } catch (e) { return { action: "edit", id, ok: false, message: e instanceof Error ? e.message : "Could not edit the posted transaction." }; }
  },
  saveView: async ({ request, locals }: { request: Request; locals: App.Locals }) => {
    const f = await request.formData();
    const name = String(f.get("name") ?? "").trim(), query = normaliseViewQuery(String(f.get("query") ?? "")), shared = f.get("shared") === "on";
    if (!name) return fail(400, { action: "saveView", ok: false, message: "Name the view." });
    try {
      const v = await api(locals.session!).saveJournalView(locals.session!.book!, { name, query, shared });
      return { action: "saveView", ok: true, message: `Saved “${v.name}”${v.shared ? ", shared with the team" : ""}.` };
    } catch (e) { return fail(400, { action: "saveView", ok: false, message: e instanceof Error ? e.message : "Could not save the view." }); }
  },
  deleteView: async ({ request, locals }: { request: Request; locals: App.Locals }) => {
    const f = await request.formData();
    try {
      await api(locals.session!).deleteJournalView(locals.session!.book!, String(f.get("viewId") ?? ""));
      return { action: "deleteView", ok: true, message: "View deleted." };
    } catch (e) { return fail(400, { action: "deleteView", ok: false, message: e instanceof Error ? e.message : "Could not delete the view." }); }
  },
};
