/**
 * ORG-07: the web tier's own limit on reset and confirmation requests per client address (the
 * core cannot see addresses; it limits per workspace, per email and per member). In process.
 */
const hits = new Map<string, number[]>();
export const RECOVERY_REQUESTS_PER_IP = 10;
const WINDOW_MS = 15 * 60_000;

/** Record a request from `ip`; false when it is over the limit for the window. */
export function allowRecoveryRequest(ip: string, now = Date.now()): boolean { return allow(ip, RECOVERY_REQUESTS_PER_IP, now); }

/** ORG-14: new workspaces (self sign-ups) per client address in the same window, counted apart from resets. */
export const SIGNUPS_PER_IP = 20;
export function allowSignup(ip: string, now = Date.now()): boolean { return allow(`signup|${ip}`, SIGNUPS_PER_IP, now); }

/** ORG-14: sign-up emails asked for per client address in the same window. */
export function allowSignupRequest(ip: string, now = Date.now()): boolean { return allow(`signup-mail|${ip}`, RECOVERY_REQUESTS_PER_IP, now); }

function allow(ip: string, limit: number, now: number): boolean {
  const since = now - WINDOW_MS;
  const h = (hits.get(ip) ?? []).filter((t) => t > since);
  const ok = h.length < limit;
  if (ok) h.push(now);
  hits.set(ip, h);
  if (hits.size > 20_000) for (const [k, v] of hits) if (!v.some((t) => t > since)) hits.delete(k);
  return ok;
}
