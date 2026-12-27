/**
 * Security review 1.1 and 1.2 (10 Dec 2026): Secure cookies by default, and rate limits at the web tier (per client
 * address) and in core (per address at the public edge, per person for model and write calls).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "@kuber/auth/rate-limit";
import { checkWebLimits, limitsFor } from "../apps/web/src/lib/server/rate-limit.ts";
import { buildServer } from "../apps/core/src/server.ts";
import type { FastifyInstance } from "fastify";
import type { Cell } from "@kuber/core";
import { startCell, enrol, signedInject, CORE_AUTH_SECRET } from "./helpers.ts";

describe("rate limiter", () => {
  it("counts per key within a window, refuses past the limit and resets", () => {
    let t = 0;
    const l = new RateLimiter({ now: () => t });
    const lim = { max: 2, windowMs: 1000 };
    expect(l.hit("a", lim).ok).toBe(true);
    expect(l.hit("a", lim).ok).toBe(true);
    expect(l.hit("a", lim)).toMatchObject({ ok: false, retryAfter: 1 });
    expect(l.hit("b", lim).ok).toBe(true);
    t = 1000;
    expect(l.hit("a", lim).ok).toBe(true);
  });
  it("bounds its memory under a flood of distinct keys", () => {
    const l = new RateLimiter({ maxKeys: 100 });
    for (let i = 0; i < 1000; i++) l.hit(`k${i}`, { max: 1, windowMs: 60_000 });
    expect(l.size).toBeLessThanOrEqual(100);
  });
});

describe("web limits", () => {
  it("applies the sign-in and recovery limits only to those steps", () => {
    expect(limitsFor("GET", "/journals")).toEqual(["any"]);
    expect(limitsFor("POST", "/signin/passkey/verify")).toEqual(["any", "signin"]);
    expect(limitsFor("POST", "/signin/recover/request")).toEqual(["any", "signin", "recovery"]);
    expect(limitsFor("GET", "/signin")).toEqual(["any"]);
  });
  it("refuses an address past its limit with 429 and Retry-After, leaving other addresses alone", async () => {
    const l = new RateLimiter();
    for (let i = 0; i < 5; i++) expect(checkWebLimits("1.2.3.4", "POST", "/signin/recover/request", l)).toBeNull();
    const r = checkWebLimits("1.2.3.4", "POST", "/signin/recover/request", l)!;
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await r.json()) as { error: string }).error).toBe("rate_limited");
    expect(checkWebLimits("5.6.7.8", "POST", "/signin/recover/request", l)).toBeNull();
  });
});

describe("secure cookies", () => {
  it("are Secure unless the site is plain http or COOKIE_SECURE=false", async () => {
    const { secureCookies } = await import("../apps/web/src/lib/server/cookie-security.ts");
    expect(secureCookies({ ORIGIN: "https://kuber.example" })).toBe(true);
    expect(secureCookies({})).toBe(true);
    expect(secureCookies({ ORIGIN: "http://localhost:3000" })).toBe(false);
    expect(secureCookies({ ORIGIN: "https://kuber.example", COOKIE_SECURE: "false" })).toBe(false);
    expect(secureCookies({ ORIGIN: "http://localhost:3000", COOKIE_SECURE: "true" })).toBe(true);
  });
});

describe("core limits", () => {
  const T = "ratelimits", P = "superuser:rina", Q = "superuser:quinn";
  let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-12-10" }));
    await enrol(cell, T, [P, Q]);
    app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET }, trustProxy: "127.0.0.1",
      rateLimits: { limits: { write: { max: 2, windowMs: 60_000 }, model: { max: 1, windowMs: 60_000 }, authFailures: { max: 3, windowMs: 60_000 } } } });
    send = signedInject(app);
  });
  afterAll(async () => { await app?.close(); await stop?.(); });
  const post = (principal: string, url: string, headers?: Record<string, string>) =>
    send({ method: "POST", url: `/v1/tenants/${T}${url}`, tenant: T, principal, payload: {}, headers });

  it("limits each person's writes, and model calls separately and more tightly", async () => {
    expect((await post(P, "/books/main/journals")).statusCode).not.toBe(429);
    expect((await post(P, "/books/main/journals")).statusCode).not.toBe(429);
    const r = await post(P, "/books/main/journals");
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await post(Q, "/books/main/journals")).statusCode).not.toBe(429);     // another person is unaffected
    expect((await post(Q, "/books/main/copilot")).statusCode).not.toBe(429);
    expect((await post(Q, "/books/main/copilot")).statusCode).toBe(429);
  });

  it("refuses an address at the public edge after repeated authentication failures, but never the web tier's own calls", async () => {
    const bad = (xff?: string) => app.inject({ method: "GET", url: `/v1/tenants/${T}/books`, headers: { "x-kuber-auth": "forged", ...(xff ? { "x-forwarded-for": xff } : {}) } });
    for (let i = 0; i < 3; i++) expect((await bad("203.0.113.9")).statusCode).toBe(401);
    expect((await bad("203.0.113.9")).statusCode).toBe(429);
    const good = await send({ method: "GET", url: `/v1/tenants/${T}/books`, tenant: T, principal: P, headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(good.statusCode).toBe(429);                                               // even a valid request from that address waits
    expect((await bad("198.51.100.7")).statusCode).toBe(401);                        // other addresses are unaffected
    for (let i = 0; i < 5; i++) expect((await bad()).statusCode).toBe(401);          // no proxy header: the web tier's own calls
    expect((await send({ method: "GET", url: `/v1/tenants/${T}/books`, tenant: T, principal: P })).statusCode).toBe(200);
  });
});
