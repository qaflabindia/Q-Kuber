/**
 * Per-client-address limits at the web tier (security review 1.2, 10 Dec 2026). Behind a reverse proxy the client
 * address comes from the proxy's header: set ADDRESS_HEADER=X-Forwarded-For and XFF_DEPTH=1 (adapter-node), or every
 * visitor shares the proxy's address and its limits.
 */
import { RateLimiter, type Limit } from "@kuber/auth/rate-limit";

export const WEB_LIMITS = {
  /** Every request from one address: a flood guard well above any person's use. */
  any: { max: 600, windowMs: 60_000 },
  /** Sign-in, passkey and invitation steps (POST under /signin, and /setup). */
  signin: { max: 30, windowMs: 5 * 60_000 },
  /** Account-recovery requests send email: a few an hour. */
  recovery: { max: 5, windowMs: 60 * 60_000 },
} satisfies Record<string, Limit>;

const limiter = new RateLimiter();

/** The limits that apply to one request, strictest last. */
export function limitsFor(method: string, path: string): (keyof typeof WEB_LIMITS)[] {
  const out: (keyof typeof WEB_LIMITS)[] = ["any"];
  if (method !== "GET" && method !== "HEAD" && (path === "/signin" || path.startsWith("/signin/") || path === "/setup")) out.push("signin");
  if (method === "POST" && path === "/signin/recover/request") out.push("recovery");
  return out;
}

/** Null when allowed; otherwise a 429 response. */
export function checkWebLimits(address: string, method: string, path: string, l: RateLimiter = limiter): Response | null {
  for (const name of limitsFor(method, path)) {
    const v = l.hit(`${name}|${address}`, WEB_LIMITS[name]);
    if (!v.ok) {
      const body = JSON.stringify({ error: "rate_limited", message: "Too many requests from this address. Wait a little and try again." });
      return new Response(body, { status: 429, headers: { "content-type": "application/json", "retry-after": String(v.retryAfter) } });
    }
  }
  return null;
}
