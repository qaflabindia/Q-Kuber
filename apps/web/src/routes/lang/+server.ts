import { redirect } from "@sveltejs/kit";
import { env } from "$env/dynamic/private";
import { LANG_COOKIE, isLang } from "$lib/i18n";
import { secureCookies } from "$lib/server/cookie-security";
import type { RequestHandler } from "./$types";

/** Choose the interface language: a cookie, then back to the page the person was on. Open to people who are not signed in. */
export const POST: RequestHandler = async ({ request, cookies, url }) => {
  const form = await request.formData();
  const lang = form.get("lang");
  if (isLang(lang)) cookies.set(LANG_COOKIE, lang, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax", httpOnly: true, secure: secureCookies(env) });
  const back = String(form.get("back") ?? "/");
  throw redirect(303, back.startsWith("/") && !back.startsWith("//") ? back : url.origin + "/");
};
