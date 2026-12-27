/**
 * Cookies are Secure unless the site itself is plain http (local development on http://localhost), or COOKIE_SECURE=false
 * says otherwise. Before 10 Dec 2026 they were Secure only with COOKIE_SECURE=true, which no deployment set
 * (security review 1.1).
 */
export const secureCookies = (e: Record<string, string | undefined>) =>
  e.COOKIE_SECURE === "true" ? true : e.COOKIE_SECURE === "false" ? false : !(e.ORIGIN ?? "").startsWith("http://");
