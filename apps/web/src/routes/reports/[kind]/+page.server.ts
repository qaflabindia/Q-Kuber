import { error } from "@sveltejs/kit";
import { api } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

const KINDS = {
  "profit-and-loss": { title: "Profit and Loss account", short: "Profit and Loss account", period: "range" },
  "balance-sheet": { title: "Balance sheet", short: "Balance sheet", period: "asOf" },
  "trial-balance": { title: "Trial balance", short: "Trial balance", period: "asOf" },
} as const;
type Kind = keyof typeof KINDS;

export const load: PageServerLoad = async ({ params, locals }) => {
  const kind = params.kind as Kind;
  if (!(kind in KINDS)) error(404, "No such report");
  const baseMeta = KINDS[kind];
  const {from,to}=locals.accounting!;
  const q: Record<string, string> = baseMeta.period === "range" ? { from, to } : { asOf: to };
  const s = locals.session!;
  const statement = await api(s).report(s.book!, kind, q);
  return { kind, meta: baseMeta, from, to, statement, kinds: Object.entries(KINDS).map(([k, v]) => ({ kind: k, label: v.short })) };
};
