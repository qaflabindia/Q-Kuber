/**
 * What someone without a session may open, and what search engines may list. The public home page lives at
 * /welcome and is served at "/" to anyone signed out; signed-in people get the Canvas there instead.
 * The home page is the 3D Quantum page, which signed-in people reach at /features/quantum.
 */
export const HOME_ROUTE = "/welcome";
const PUBLIC = ["/signin", "/help", "/lang", "/privacy", "/features", HOME_ROUTE];   // the Help centre explains sign-in too, so it needs no session

/** Pages search engines may list, with the description they show. Everything else is sent with noindex. */
export const LISTED: Record<string, string> = {
  "/": "Q-Kuber is AI accounting software. It reads statements and bills, drafts double-entry books in any currency, reports under IFRS, US GAAP or Ind AS, and handles India's GST and TDS.",
  "/blog": "Read accounting guides, practical tips and stories from the Q-Kuber community.",
  "/privacy": "Q-Kuber product privacy: what the quantum accountant collects, where it is kept, who handles it, and how to have it erased.",
  "/help": "How to use Q-Kuber: guides to importing statements, reviewing entries, GST and TDS, closing a month and reading your reports, with a glossary of accounting terms.",
};
export const DEFAULT_DESCRIPTION = "Q-Kuber, the quantum accountant by QAF Lab India.";
/** The public address of a path: the home route is only ever seen at "/". */
export const publicPath = (path: string) => path === HOME_ROUTE ? "/" : path;

export interface Visit { path: string; routeId: string | null; signedIn: boolean; method: string; dataRequest: boolean; subRequest: boolean }
/** "open": serve it. "home": serve the public home page. "to-home" and "to-signin": redirect. */
export function accessFor(v: Visit): "open" | "home" | "to-home" | "to-signin" {
  if (v.path === HOME_ROUTE && !v.subRequest) return "to-home";
  if (v.signedIn) return "open";
  if (v.path === "/features/quantum" && !v.subRequest) return "to-home";   // one public address for the home page
  if ((v.method === "GET" || v.method === "HEAD") &&
      ["/blog", "/blog/[slug]", "/blog/[slug]/banner.jpg", "/blog-sitemap.xml"].includes(v.routeId ?? "")) return "open";
  if (v.path === "/" && !v.dataRequest && (v.method === "GET" || v.method === "HEAD")) return "home";
  if (v.routeId === null) return "open";           // no such page: an honest 404, not a sign-in form
  return PUBLIC.some((p) => v.path === p || v.path.startsWith(p + "/")) ? "open" : "to-signin";
}
