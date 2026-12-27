import { redirect } from "@sveltejs/kit";
import { api, members } from "$lib/server/api";
import { bookCurrency } from "$lib/server/book-currency";
import { isGuestSession } from "$lib/server/session";
import { shellState } from "$lib/shell";
import { loadWords } from "$lib/server/ui-words";
import type { LayoutServerLoad } from "./$types";

/** Where each external role lands (role model v2): customers and suppliers their portal, investors and guests their reports. */
const EXTERNAL_HOME: Record<string, string> = { customer: "/portal", supplier: "/portal", investor: "/investor", guest: "/investor" };

/**
 * The shell's data: the member's permissions (for the role-aware menu, lib/shell.ts navSections) and
 * the counts of what is waiting for them (shown as badges on the pages that hold the work).
 */
const shellLoad: LayoutServerLoad = async ({ locals, url }) => {
  const s = locals.session;
  if (!s) return { session: null, shell: null };
  if (url.pathname === "/blog" || url.pathname.startsWith("/blog/")) return { session: s, shell: null };
  // Role model v2: external roles have their own small pages and never see the books.
  const home = EXTERNAL_HOME[s.role];
  if (home) {
    if (!url.pathname.startsWith(home) && !url.pathname.startsWith("/signin") && !url.pathname.startsWith("/help")) throw redirect(303, home);
    return { session: s, shell: null };
  }
  // An admin reads no books (role model v2): it manages members.
  if (s.role === "admin" && !s.book) {
    if (!url.pathname.startsWith("/settings/members") && !url.pathname.startsWith("/settings/admin") && !url.pathname.startsWith("/settings/skills") && !url.pathname.startsWith("/settings/development") && !url.pathname.startsWith("/settings/centres") && !url.pathname.startsWith("/settings/organisation") && !url.pathname.startsWith("/help") && !url.pathname.startsWith("/subscribe")) throw redirect(303, "/settings/members");
    return { session: s, shell: null };
  }
  if (!s.book && url.pathname !== "/setup" && !url.pathname.startsWith("/help") && !url.pathname.startsWith("/subscribe")) throw redirect(303, "/setup");
  if (!s.book) return { session: s, shell: null };
  // The new-business setup steps keep their own full-page layout, also once the books are open.
  if (url.pathname.startsWith("/setup")) return { session: s, shell: null };

  const a = api(s);
  // Counts, not lists: the shell's cost does not grow with the queue (F11). A call that fails is
  // "unavailable" (null), never zero: an unanswered control must not read as "nothing waiting" (F15).
  const [attention, journals, verify, me, organisation, notifications, edition] = await Promise.all([
    a.attention(s.book).catch(() => null),
    a.journals(s.book, 1).catch(() => null), a.verify(s.book).catch(() => null),
    members(s).me().catch(() => null),
    members(s).organisation().catch(() => null),
    a.notifications(s.book, { unread: true, limit: 0 }).catch(() => null),
    members(s).edition().catch(() => null),
  ]);
  return { session: s, guest: isGuestSession(s), currency: await bookCurrency(s), accounting: locals.accounting??null, shell: shellState({ attention, journals, verify, me, organisation: organisation?.profile ?? null, notifications, edition }, s.role) };
};

/** The shell's data plus the interface language and its words, for every page (signed in or not). */
export const load: LayoutServerLoad = async (event) => {
  const [base, ui] = await Promise.all([shellLoad(event), loadWords(event.locals.lang)]);
  return { ...(base as object), lang: event.locals.lang, ui } as Awaited<ReturnType<typeof shellLoad>> & { lang: typeof event.locals.lang; ui: Record<string, string> };
};
