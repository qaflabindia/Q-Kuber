import { redirect, type Handle } from "@sveltejs/kit";
import { accountingFor } from "$lib/server/accounting";
import { COOKIE, decode } from "$lib/server/session";
import { members } from "$lib/server/api";
import { premiumPage, SUBSCRIBE_PATH } from "@kuber/contracts/edition";
import { HOME_ROUTE, LISTED, accessFor } from "$lib/public-site";
import { checkWebLimits } from "$lib/server/rate-limit";
import { LANG_COOKIE, pickLang } from "$lib/i18n";

// Behind a reverse proxy without ADDRESS_HEADER, every visitor shares the proxy's address and its rate limits.
if ((process.env.ORIGIN ?? "").startsWith("https://") && !process.env.ADDRESS_HEADER)
  console.warn("rate limits: ORIGIN is https but ADDRESS_HEADER is not set; behind a reverse proxy set ADDRESS_HEADER=X-Forwarded-For and XFF_DEPTH=1");

export const handle: Handle = async ({ event, resolve }) => {
  // Passkeys (WebAuthn) refuse IP-address origins; the relying party is "localhost".
  // With ORIGIN set, event.url always reports localhost, so read the Host header the browser sent.
  const host = (event.request.headers.get("host") ?? "").replace(/:\d+$/, "");
  if (host === "127.0.0.1" || host === "[::1]") {
    throw redirect(308, `${event.url.origin}${event.url.pathname}${event.url.search}`);
  }
  const path = event.url.pathname;
  let address = "unknown";
  try { address = event.getClientAddress(); } catch { /* no client address (prerendering) */ }
  const limited = checkWebLimits(address, event.request.method, path);
  if (limited) return limited;
  event.locals.session = decode(event.cookies.get(COOKIE));
  event.locals.lang = pickLang(event.cookies.get(LANG_COOKIE), event.request.headers.get("accept-language"));
  const access = accessFor({ path, routeId: event.route.id, signedIn: !!event.locals.session, method: event.request.method, dataRequest: event.isDataRequest, subRequest: event.isSubRequest });
  if (access === "to-home") throw redirect(308, "/");
  if (access === "to-signin") throw redirect(303, `/signin?next=${encodeURIComponent(path)}`);
  // Community edition: Premium pages open Subscribe. This is the way in; the core refuses the work itself.
  const premium = event.locals.session ? premiumPage(path) : null;
  if (premium) {
    const edition = await members(event.locals.session!).edition().catch(() => null);
    if (edition?.enforced && edition.edition === "community") throw redirect(303, `${SUBSCRIBE_PATH}?feature=${encodeURIComponent(premium.feature)}`);
  }
  const financial = [
    "/", "/accounts", "/agent", "/ask", "/threads", "/allocations", "/analysis", "/assets", "/bank", "/budgets",
    "/cash", "/centres", "/cfo", "/close", "/funds", "/fx-rates", "/import", "/investments",
    "/journals", "/ledger", "/loans", "/migration", "/orchestrator", "/payables", "/purchasing", "/quantum", "/receivables", "/record",
    "/reports", "/review", "/sales", "/scan", "/statements", "/stock", "/tax",
  ];
  if(event.locals.session?.book && financial.some(p=>p==="/" ? path==="/" : path===p||path.startsWith(p+"/"))) {
    event.locals.accounting=await accountingFor(event);
  }
  let res: Response;
  if (access === "home") {
    const page = await event.fetch(HOME_ROUTE);
    res = new Response(page.body, { status: page.status, headers: page.headers });
    res.headers.set("Cache-Control", "private, no-cache");   // "/" is the Canvas once this browser signs in
  } else res = await resolve(event, { transformPageChunk: ({ html }) => html.replace('lang="en-IN"', `lang="${event.locals.lang === "en" ? "en-IN" : event.locals.lang}"`) });
  // Only successful public reads belong in search results. Keep the studio and actions private.
  const listed = path in LISTED || ["/blog/[slug]", "/blog/[slug]/banner.jpg", "/blog-sitemap.xml"].includes(event.route.id ?? "");
  if (listed && res.status === 200 && !event.locals.session && !event.isDataRequest && ["GET","HEAD"].includes(event.request.method)) res.headers.delete("X-Robots-Tag");
  else res.headers.set("X-Robots-Tag", "noindex");
  res.headers.set("X-Content-Type-Options", "nosniff");
  // "same-origin", not "no-referrer": with no-referrer browsers send `Origin: null` on plain form
  // POSTs, which SvelteKit's CSRF check refuses ("Cross-site POST form submissions are forbidden").
  // Other sites still get no referrer at all.
  res.headers.set("Referrer-Policy", "same-origin");
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("Permissions-Policy", `camera=(), microphone=${path === "/agent" ? "(self)" : "()"}, geolocation=(), payment=()`);
  res.headers.set("Cross-Origin-Opener-Policy", "same-origin");
  if (path === "/subscribe/pay") allowCheckout(res);
  return res;
};

/** Razorpay's checkout runs on this one page only: it needs its script and frames, and the bank's popup. */
function allowCheckout(res: Response) {
  const csp = res.headers.get("content-security-policy");
  if (csp) {
    const add = (value: string, directive: string, source: string) => value.includes(`${directive} `)
      ? value.replace(`${directive} `, `${directive} ${source} `) : `${value}; ${directive} 'self' ${source}`;
    let next = add(csp, "script-src", "https://checkout.razorpay.com");
    next = add(next, "connect-src", "https://api.razorpay.com https://lumberjack.razorpay.com");
    next = add(next, "frame-src", "https://api.razorpay.com https://checkout.razorpay.com");
    next = add(next, "img-src", "https://*.razorpay.com");
    res.headers.set("content-security-policy", next);
  }
  res.headers.set("Permissions-Policy", 'camera=(), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com")');
  res.headers.set("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
}
