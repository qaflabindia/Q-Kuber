import { json } from "@sveltejs/kit";
import { members } from "$lib/server/api";
import type { RequestHandler } from "./$types";

/**
 * The name of the organisation and its report logo, for the PDF the browser writes (17 Dec 2026: a PDF carries the entity
 * name and logo like the server's Word, PDF and HTML reports do). The logo is a PNG already validated on save (up to
 * 128 KiB). It is fetched only when a PDF is made, not sent with every page. Nothing here is guessed: with no saved
 * organisation the name is empty and there is no logo.
 */
export const GET: RequestHandler = async ({ locals }) => {
  const s = locals.session!;
  const saved = await members(s).organisation().catch(() => null);
  const identity = saved?.profile.identity;
  return json({
    name: (identity?.tradeName || identity?.legalName || "").trim(),
    logoPng: saved?.profile.reportBrand?.logoPng ?? null,
  }, { headers: { "cache-control": "no-store" } });
};
