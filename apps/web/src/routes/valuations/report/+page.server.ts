import { error, redirect } from "@sveltejs/kit";
import { ApiError, valuationsApi } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  if (!s.book) redirect(303, "/setup");
  const engagement = url.searchParams.get("engagement"), run = url.searchParams.get("run");
  if (!engagement || !run) redirect(303, "/valuations");
  try {
    return { report: await valuationsApi(s, s.book).report(engagement, run) };
  } catch (e) {
    error(e instanceof ApiError ? e.status : 503, e instanceof ApiError ? e.message : "The valuation report could not be loaded.");
  }
};
