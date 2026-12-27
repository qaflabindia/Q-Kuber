/** FIN-RPT-01/02 export: the core's CSV / JSON bytes for statements or KPIs, passed through with their SHA-256. */
import { error } from "@sveltejs/kit";
import { coreBytes } from "$lib/server/api";
import type { RequestHandler } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const GET: RequestHandler = async ({ locals, url }) => {
  const s = locals.session;
  if (!s?.book) throw error(401, "Sign in first.");
  const q = new URLSearchParams();
  q.set("from",url.searchParams.get("from") ?? locals.accounting!.from);q.set("to",url.searchParams.get("to") ?? locals.accounting!.to);
  for(const key of ["compareFrom","compareTo","comparative","currency","ids"]){const value=url.searchParams.get(key);if(value!==null&&value!=="")q.set(key,value);}
  q.set("format", url.searchParams.get("format") ?? "csv");
  const kind = url.searchParams.get("report");
  const what = kind && ["trial-balance","balance-sheet","profit-and-loss","cash-flow","fund-flow","management-pack"].includes(kind) ? "report-writer/" + kind : url.searchParams.get("what") === "kpis" ? "metrics" : "statements";
  const f = await coreBytes(s, `/books/${encodeURIComponent(s.book)}/${what}/export?${q}`);
  return new Response(f.body, { headers: { "content-type": f.contentType, "x-content-sha256": f.sha256, "content-disposition": f.disposition } });
};
