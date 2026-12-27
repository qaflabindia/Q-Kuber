import { error } from "@sveltejs/kit";
import { api } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export const load: PageServerLoad = async ({ params, url, locals }) => {
  const s = locals.session!;
  const a = api(s);
  const q={from:url.searchParams.get("from")??locals.accounting!.from,to:url.searchParams.get("to")??locals.accounting!.to};
  if (!ISO.test(q.from) || !ISO.test(q.to) || q.from > q.to) error(400,"Choose a valid reporting period.");
  const [accounts, lines, balances] = await Promise.all([a.accounts(s.book!), a.drillPage(s.book!, params.account, {...q,limit:"200",...(url.searchParams.get("after")?{after:url.searchParams.get("after")!}:{})}),a.periodBalances(s.book!,params.account,q)]);
  const account = accounts.find((x) => x.account_id === params.account);
  if (!account) error(404, "No such account");
  return { account, lines:lines.items,next:lines.next,after:url.searchParams.get("after"), balances, from: q.from ?? null, to: q.to ?? null };
};
