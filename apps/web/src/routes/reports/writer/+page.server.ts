import { error } from "@sveltejs/kit";
import { api, members } from "$lib/server/api";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({locals}) => {
  const s = locals.session;
  if (!s?.book) error(401, "Choose a book first");
  const [accounts, me] = await Promise.all([api(s).accounts(s.book), members(s).me()]);
  return { from: locals.accounting!.from, to: locals.accounting!.to, accounts, book: s.book, canPrepare: me.permissions.includes("tax.prepare"),
    storageKey: JSON.stringify(["kuber-report-layouts",s.tenant,s.book,s.principal]) };
};
