/** Who may open which web address without signing in, and that search engines are told only about public pages. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LISTED, accessFor, type Visit } from "../apps/web/src/lib/public-site.ts";

const visit = (path: string, over: Partial<Visit> = {}) => accessFor({ path, routeId: path, signedIn: false, method: "GET", dataRequest: false, subRequest: false, ...over });

describe("the public site", () => {
  it("shows the home page at / to visitors and the Canvas to people signed in", () => {
    expect(visit("/")).toBe("home");
    expect(visit("/", { method: "HEAD" })).toBe("home");
    expect(visit("/", { signedIn: true })).toBe("open");
  });
  it("never runs the Canvas's data or actions without a session", () => {
    expect(visit("/", { dataRequest: true })).toBe("to-signin");
    expect(visit("/", { method: "POST" })).toBe("to-signin");
  });
  it("keeps the books behind sign-in and lookalike addresses out", () => {
    for (const p of ["/ledger", "/journals", "/settings/admin", "/helpers", "/signin-x"]) expect(visit(p)).toBe("to-signin");
    for (const p of ["/signin", "/signin/passkey/options", "/help", "/help/appearance"]) expect(visit(p)).toBe("open");
  });
  it("opens published blog pages to crawlers but keeps submissions and management behind sign-in", () => {
    expect(visit("/blog")).toBe("open");
    expect(visit("/blog/article", {routeId:"/blog/[slug]"})).toBe("open");
    expect(visit("/blog/article/banner.jpg", {routeId:"/blog/[slug]/banner.jpg"})).toBe("open");
    expect(visit("/blog-sitemap.xml")).toBe("open");
    expect(visit("/blog/studio")).toBe("to-signin");
    expect(visit("/blog/article", {routeId:"/blog/[slug]", method:"POST"})).toBe("to-signin");
  });
  it("answers an unknown address with a 404 rather than a sign-in form", () => {
    expect(visit("/no-such-page", { routeId: null })).toBe("open");
  });
  it("shows the home page only at /", () => {
    expect(visit("/welcome")).toBe("to-home");
    expect(visit("/welcome", { signedIn: true })).toBe("to-home");
    expect(visit("/welcome", { subRequest: true })).toBe("open");
  });
  it("keeps one public address for the Quantum home page", () => {
    expect(visit("/features/quantum")).toBe("to-home");
    expect(visit("/features/quantum", { signedIn: true })).toBe("open");
  });
  it("opens the privacy notice to anyone", () => {
    expect(visit("/privacy")).toBe("open");
    expect(visit("/privacy", { signedIn: true })).toBe("open");
  });
  it("lists in the sitemap exactly the pages that may be indexed", () => {
    const xml = readFileSync(join(import.meta.dirname, "../apps/web/static/sitemap.xml"), "utf8");
    expect([...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => new URL(m[1]!).pathname)).toEqual(Object.keys(LISTED));
  });
});
