/** FIN-RPT-17 export: a report run's frozen statements (never recomputed), passed through with their SHA-256. */
import { error } from "@sveltejs/kit";
import { coreBytes } from "$lib/server/api";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, url }) => {
  const s = locals.session;
  if (!s?.book) throw error(401, "Sign in first.");
  const run = url.searchParams.get("run") ?? "";
  if (!/^[0-9a-f-]{36}$/.test(run)) throw error(400, "Choose a report run.");
  const format = url.searchParams.get("format") ?? "csv";
  const f = await coreBytes(s, `/books/${encodeURIComponent(s.book)}/report-runs/${run}/export?format=${encodeURIComponent(format)}`);
  return new Response(f.body, { headers: { "content-type": f.contentType, "x-content-sha256": f.sha256, "content-disposition": f.disposition } });
};
