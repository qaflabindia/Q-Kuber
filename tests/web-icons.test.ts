/** Every icon used in the app must have a recognizable vector symbol. */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ICON_PACKS, iconAsset, DEFAULT_ICON_PACK } from "../apps/web/src/lib/icons.ts";
import { navSections, type Shell } from "../apps/web/src/lib/shell.ts";

const WEB = join(__dirname, "..", "apps", "web");
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const sources = walk(join(WEB, "src")).filter((f) => /\.(svelte|ts)$/.test(f));

const all: Shell = { attentionAvailable: true, reviewCount: 0, awaitingApproval: 0, confirmCount: 0, pendingPlans: 0, closeOverdue: 0, hasJournals: true, intact: true,
  role: "superuser", canSeeMembers: true, canManageAdmin: true, canMigrate: true,
  permissions: ["read", "capture", "plan.prepare", "members.read", "settings.manage", "migration.manage", "copilot"] };

/** Every literal icon name: nav items, <Icon name="x"> and the ternaries beside it. */
function usedNames(): Set<string> {
  const names = new Set(navSections(all).flatMap((s) => s.items.map((i) => i.icon)));
  for (const f of sources) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/<Icon name=\{?([^}/>]+?)\}?\s+(?:size|\/)/g)) for (const q of m[1]!.replace(/[!=]==?\s*"[^"]*"/g, "").matchAll(/"([a-zA-Z]+)"/g)) names.add(q[1]!);
  }
  return names;
}

describe("icon set", () => {
  it("theme identifiers are unique and invalid preferences fall back safely", () => {
    expect(new Set(ICON_PACKS.map(p => p.id)).size).toBe(ICON_PACKS.length);
    expect(iconAsset("bank", "missing")).toEqual(iconAsset("bank", DEFAULT_ICON_PACK));
    expect(iconAsset("missing", "missing")).toEqual(iconAsset("help", DEFAULT_ICON_PACK));
  });
  it("every icon used by the app has a vector symbol", () => {
    const used = usedNames();
    expect(used.size).toBeGreaterThan(15);
    for (const name of used) for (const pack of ICON_PACKS) expect(pack.icons[name], `${pack.id}: no icon for ${name}`).toBeTruthy();
  });
  it("navigation pages in each section use distinct symbols", () => {
    for (const section of navSections(all)) {
      const paths = section.items.map((item) => iconAsset(item.icon, DEFAULT_ICON_PACK).path);
      expect(new Set(paths).size, section.id).toBe(paths.length);
    }
  });
});
