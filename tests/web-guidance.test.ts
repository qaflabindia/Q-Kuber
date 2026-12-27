/** In-product guidance (apps/web/src/lib/guidance.ts): tours, screen tips and the help centre data are complete and consistent. */
import { describe, expect, it } from "vitest";
import { CONCEPTS, FAQ, GLOSSARY, GROUPS, GUIDES, NAV_TIPS, SHELL_STEPS, STORE, guideFor, searchHelp, tourSteps, type Target } from "../apps/web/src/lib/guidance.ts";
import { navSections, type Shell } from "../apps/web/src/lib/shell.ts";

// A member who can use everything: every page the menu can ever list.
const all: Shell = { attentionAvailable: true, reviewCount: 0, awaitingApproval: 0, confirmCount: 0, pendingPlans: 0, closeOverdue: 0, hasJournals: true, intact: true,
  role: "superuser", canSeeMembers: true, canManageAdmin: true, canMigrate: true,
  permissions: ["read", "capture", "plan.prepare", "members.read", "settings.manage", "migration.manage", "copilot"] };
const menu = navSections(all).flatMap((s) => s.items);

const targetOk = (t: Target | undefined) => t === undefined || (typeof t === "string" ? t.length > 0 : t.tag.length > 0 && t.text.trim().length > 0);

describe("every page has a guide", () => {
  it("each menu page resolves to a guide, and its menu item has a screen tip", () => {
    for (const i of menu) {
      expect(guideFor(i.href), i.href).not.toBeNull();
      expect(NAV_TIPS[i.href], `tip for ${i.href}`).toBeTruthy();
    }
  });
  it("the pages outside the menu have guides too: sign-in, setup, account ledger, portal, investor, help", () => {
    for (const p of ["/signin", "/setup", "/ledger/1100", "/portal", "/investor", "/help", "/reports/balance-sheet"]) expect(guideFor(p), p).not.toBeNull();
  });
  it("matches the most specific page: an account's ledger is not the ledger index", () => {
    expect(guideFor("/ledger")!.id).toBe("ledger");
    expect(guideFor("/ledger/1100")!.id).toBe("ledger-account");
    expect(guideFor("/")!.id).toBe("home");
    expect(guideFor("/settings/members")!.id).toBe("members");
    expect(guideFor("/settings/members/")!.id).toBe("members");
    expect(guideFor("/help/appearance")).toBeNull();
    expect(guideFor("/nonexistent")).toBeNull();
    expect(guideFor("/ledgerx")).toBeNull();
  });
});

describe("guide content is well formed", () => {
  it("ids are unique, groups are known, every field is filled", () => {
    expect(new Set(GUIDES.map((g) => g.id)).size).toBe(GUIDES.length);
    for (const g of GUIDES) {
      expect(GROUPS, g.id).toContain(g.group);
      expect(g.title.length, g.id).toBeGreaterThan(2);
      expect(g.summary.length, g.id).toBeGreaterThan(20);
      expect(g.who.length, g.id).toBeGreaterThan(2);
      expect(g.steps.length, `${g.id} needs a tour`).toBeGreaterThan(0);
      expect(g.href.startsWith("/"), g.id).toBe(true);
      expect(g.match.every((m) => m.startsWith("/")) || g.match.length === 0, g.id).toBe(true);
    }
  });
  it("every step and tip names something and says something", () => {
    for (const g of GUIDES) {
      for (const s of tourSteps(g)) { expect(s.title.length, g.id).toBeGreaterThan(2); expect(s.body.length, `${g.id}: ${s.title}`).toBeGreaterThan(20); expect(targetOk(s.target), `${g.id}: ${s.title}`).toBe(true); }
      for (const t of g.tips) { expect(targetOk(t.target), g.id).toBe(true); expect(t.tip.length, g.id).toBeGreaterThan(8); expect(t.tip.length, `${g.id} tip is a tip, not a paragraph`).toBeLessThan(140); }
      for (const t of g.tasks) { expect(t.q.endsWith("?") || t.q.endsWith("."), g.id).toBe(true); expect(t.a.length, g.id).toBeGreaterThan(20); }
    }
  });
  it("the shell steps join the Canvas tour only, and point at things the shell renders", () => {
    expect(tourSteps(guideFor("/")!).length).toBe(SHELL_STEPS.length + guideFor("/")!.steps.length);
    expect(tourSteps(guideFor("/review")!)).toEqual(guideFor("/review")!.steps);
    const targets = SHELL_STEPS.map((s) => s.target).filter(Boolean);
    expect(targets).toEqual(["#nav", ".capture-btn", ".integrity", ".who", "#help-link"]);
  });
  it("makes no promise the product does not keep: nothing here says an agent posts, signs or approves for a person", () => {
    const text = JSON.stringify([GUIDES, CONCEPTS, FAQ]).toLowerCase();
    for (const bad of ["kuber will post without", "agent approves", "ai approves", "automatically approved", "guarantee"]) expect(text, bad).not.toContain(bad);
    expect(text).toContain("no commit tool");
  });
  it("concepts, glossary and FAQ are present", () => {
    expect(CONCEPTS.map((c) => c.id)).toEqual(expect.arrayContaining(["plans", "autonomy", "approval", "integrity", "privacy"]));
    expect(GLOSSARY.length).toBeGreaterThan(10);
    expect(new Set(GLOSSARY.map((g) => g.term)).size).toBe(GLOSSARY.length);
    expect(FAQ.length).toBeGreaterThan(3);
  });
});

describe("help search", () => {
  it("finds pages, how-tos, concepts, terms and questions; every word must match", () => {
    expect(searchHelp("")).toEqual([]);
    expect(searchHelp("reconcile").map((h) => h.anchor)).toContain("page-bank");
    expect(searchHelp("passkey").some((h) => h.kind === "glossary")).toBe(true);
    expect(searchHelp("suspense").some((h) => h.anchor === "concept-suspense")).toBe(true);
    expect(searchHelp("maker checker").length).toBeGreaterThan(0);
    expect(searchHelp("zzzzqqq")).toEqual([]);
    expect(searchHelp("bank xyzzy")).toEqual([]);
  });
  it("ranks a title match above a body match, and is case-insensitive", () => {
    const hits = searchHelp("BANK");
    expect(hits[0]!.title.toLowerCase()).toContain("bank");
    expect(hits.map((h) => h.score)).toEqual([...hits.map((h) => h.score)].sort((a, b) => b - a));
  });
  it("every hit anchors to a section that exists on the page", () => {
    const ids = new Set([...GUIDES.map((g) => `page-${g.id}`), ...CONCEPTS.map((c) => `concept-${c.id}`), "glossary", ...FAQ.map((_, i) => `faq-${i}`)]);
    for (const w of ["approve", "bank", "report", "role", "tour", "policy", "plan"]) for (const h of searchHelp(w)) expect(ids.has(h.anchor), `${w}: ${h.anchor}`).toBe(true);
  });
});

describe("tour memory is per person and page", () => {
  it("keys never collide across people or pages, and a prefix clears exactly one person's", () => {
    expect(STORE.seen("a.x", "bank")).not.toBe(STORE.seen("b.x", "bank"));
    expect(STORE.seen("a.x", "bank")).not.toBe(STORE.seen("a.x", "close"));
    expect(STORE.seen("a.x", "bank").startsWith(STORE.prefix("a.x"))).toBe(true);
    expect(STORE.seen("a.xy", "bank").startsWith(STORE.prefix("a.x"))).toBe(false);
  });
});
