/** The day book's next page ("Load more"): the same URL state as the page, from its cursor, as JSON. */
import { error, json } from "@sveltejs/kit";
import { api } from "$lib/server/api";
import { coreQuery, readDaybookUrl } from "$lib/daybook";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, url }) => {
  const s = locals.session, acc = locals.accounting;
  if (!s?.book || !acc) throw error(401, "Sign in first.");
  const state = readDaybookUrl(url.searchParams, { from: acc.from, to: acc.to, today: acc.today, spec: acc.fiscalCalendar ?? acc.fiscalYearStartMonth });
  if (!state.cursor) throw error(400, "No page to continue from.");
  try { return json(await api(s).searchJournals(s.book, coreQuery(state))); }
  catch (e) { throw error(502, e instanceof Error ? e.message : "The next page could not be loaded."); }
};
