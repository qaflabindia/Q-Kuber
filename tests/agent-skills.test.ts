import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { buildServer, type Cell } from "@kuber/core";
import { skillBody, skills, skillImport, skillInstructions } from "../apps/core/src/skills/catalogue.ts";
import { catalogueEntries, frontmatterDescription, skillGroup, skillOrigin, skillTitle, SKILL_GROUPS } from "../apps/core/src/skills/taxonomy.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";
let cell: Cell, stop: () => Promise<void>, app: ReturnType<typeof buildServer>, send: ReturnType<typeof signedInject>;
const tenant = "skills-test", root = "superuser:root", admin = "admin:admin", user = "controller:user", other = "controller:other";
const skill = skills.find(s => s.status === "imported")!;
const request = (principal: string, method: "GET" | "POST" | "PUT", path: string, payload?: unknown) => send({ tenant, principal, method, url: `/v1/tenants/${tenant}${path}`, payload });
let revision = 0;
const mode = async (value: "approve" | "deny" | "auto") => {
  const r = await request(admin, "PUT", `/settings/skills/${skill.id}`, { mode: value, digest: skill.digest, revision });
  expect(r.statusCode).toBe(200); revision = r.json().revision;
};
beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-10-27" }));
  await enrol(cell, tenant, [root, admin, user, other]);
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } }); send = signedInject(app);
});
afterAll(async () => { await app?.close(); await stop?.(); });

describe("skill catalogue and interaction controls", () => {
  it("retains all source entries and uniquely addresses distinct versions", () => {
    expect(skillImport.definitionCount).toBe(1106); expect(skills).toHaveLength(1031);
    expect(skills.reduce((n,s) => n+s.sources.length,0)).toBe(1107);
    expect(new Set(skills.map(s => s.id)).size).toBe(skills.length);
    for (const s of skills.filter(s => s.status === "imported")) expect(createHash("sha256").update(skillInstructions(s)).digest("hex")).toBe(s.digest);
  });
  it("does not distribute credential-pattern or proprietary content", () => {
    const quarantined = skills.filter(s => s.status === "quarantined");
    expect(quarantined).toHaveLength(49);  // 10 credential-pattern, 7 proprietary, 31 no licence found, 1 AGPL-3.0
    for (const s of quarantined) { expect(s.path).toBeNull(); expect(() => skillInstructions(s)).toThrow(); }
  });
  it("defaults to Deny and restricts settings to administrators", async () => {
    const response = await request(admin,"GET","/settings/skills"); expect(response.statusCode).toBe(200);
    expect(response.json().items.every((e: { mode: string; editions: { mode: string }[] }) => e.mode === "deny" && e.editions.every(x => x.mode === "deny"))).toBe(true);
    expect((await request(user,"GET","/settings/skills")).statusCode).toBe(403);
    expect(await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task")).toEqual({ decision:"denied" });
  });
  it("Approve creates a pending one-use request; the requesting user cannot self-escalate", async () => {
    await mode("approve");
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    expect(use.decision).toBe("pending");
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).rejects.toMatchObject({ code:"skill_use_denied" });
    await expect(cell.identity.decideSkillUse(tenant,user,use.requestId!,true)).rejects.toBeDefined();
    await cell.identity.decideSkillUse(tenant,admin,use.requestId!,true);
    const grant = await cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest);
    expect(grant.sourceSubmissionAllowed).toBe(false); expect(grant.financialAuthorityGranted).toBe(false);
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).rejects.toMatchObject({ code:"skill_use_denied" });
  });
  it("Deny on a request prevents consumption", async () => {
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    await cell.identity.decideSkillUse(tenant,admin,use.requestId!,false);
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
  });
  it("Auto grants only the pinned local instruction use", async () => {
    await mode("auto");
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    expect(use.decision).toBe("approved");
    await expect(cell.identity.consumeSkillUse(tenant,other,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
    await expect(cell.identity.consumeSkillUse(tenant,user,"other-book",use.requestId!,skill.digest)).rejects.toBeDefined();
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,"f".repeat(64))).rejects.toBeDefined();
    expect((await cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).financialAuthorityGranted).toBe(false);
  });
  it("changing mode revokes an outstanding grant and rejects stale concurrent updates", async () => {
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    const previous = revision; await mode("deny");
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
    expect((await request(admin,"PUT",`/settings/skills/${skill.id}`, { mode:"auto",digest:skill.digest,revision:previous })).statusCode).toBe(409);
  });
  it("expired grants cannot be consumed", async () => {
    await mode("auto");
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    await cell.store.tenantTx(tenant,tx => tx`UPDATE identity.skill_uses SET expires_at=now()-interval '1 second' WHERE request_id=${use.requestId!}`);
    await expect(cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
  });
  it("never permits an unknown, quarantined or changed version through the API", async () => {
    expect((await request(admin,"PUT","/settings/skills/missing",{mode:"auto",digest:skill.digest,revision:0})).statusCode).toBe(404);
    const blocked=skills.find(s=>s.status==="quarantined")!;
    expect((await request(admin,"PUT",`/settings/skills/${blocked.id}`,{mode:"auto",digest:blocked.digest,revision:0})).statusCode).toBe(409);
    expect((await request(admin,"PUT",`/settings/skills/${skill.id}`,{mode:"auto",digest:"f".repeat(64),revision})).statusCode).toBe(409);
  });
  it("keeps modes, requests and rows isolated between tenants", async () => {
    await enrol(cell,"skills-other",[root,user]);
    expect(await cell.identity.skillModes("skills-other")).toEqual([]);
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"task");
    await expect(cell.identity.consumeSkillUse("skills-other",user,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
    const rows = await cell.store.tenantTx("skills-other",tx => tx`SELECT * FROM identity.skill_modes`);
    expect(rows).toEqual([]);
  });
  it("serves approved instructions once through the scoped API", async () => {
    const use=await request(user,"POST",`/books/book/agent/skills/${skill.id}/request`,{digest:skill.digest,taskId:"task"});
    expect(use.statusCode).toBe(200); expect(use.json().decision).toBe("approved");
    const path=`/books/book/agent/skill-uses/${use.json().requestId}/consume`;
    const result=await request(user,"POST",path,{skillId:skill.id,digest:skill.digest});
    expect(result.statusCode).toBe(200); expect(result.json().instructions).toBe(skillInstructions(skill));
    expect(result.json().sourceSubmissionAllowed).toBe(false);
    expect((await request(user,"POST",path,{skillId:skill.id,digest:skill.digest})).statusCode).toBe(403);
  });
  it("allows only one concurrent consumer of the same grant", async () => {
    const use = await cell.identity.requestSkillUse(tenant,user,"book",skill.id,skill.digest,"parallel");
    const results = await Promise.allSettled([0,1].map(() => cell.identity.consumeSkillUse(tenant,user,"book",use.requestId!,skill.digest)));
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect(results.filter(r=>r.status==="rejected")).toHaveLength(1);
  });
  it("revoked membership invalidates outstanding use immediately", async () => {
    const member="controller:temporary"; await enrol(cell,tenant,[member]);
    const use = await cell.identity.requestSkillUse(tenant,member,"book",skill.id,skill.digest,"revocation");
    await cell.identity.revoke(tenant,root,member);
    await expect(cell.identity.consumeSkillUse(tenant,member,"book",use.requestId!,skill.digest)).rejects.toBeDefined();
  });
  it("cannot request outside book scope or change modes without settings authority", async () => {
    const limited="controller:limited"; await enrol(cell,tenant,[limited],["book"]);
    await expect(cell.identity.requestSkillUse(tenant,limited,"outside",skill.id,skill.digest,"scope")).rejects.toBeDefined();
    await expect(cell.identity.setSkillMode(tenant,limited,skill.id,skill.digest,"auto",revision)).rejects.toBeDefined();
  });

  it("browses the catalogue by subject, source and setting with counts, editions folded under one skill", async () => {
    const entries = catalogueEntries(skills, skillBody);
    // Every pinned version appears exactly once, under one entry; nothing is dropped or merged across versions.
    expect(entries.flatMap(e => e.editions.map(x => x.skill.id)).sort()).toEqual(skills.map(s => s.id).sort());
    expect(entries.length).toBeLessThan(skills.length * 0.6);
    const all = await request(admin, "GET", "/settings/skills?limit=100");
    expect(all.statusCode).toBe(200);
    const body = all.json();
    expect(body.entryCount).toBe(entries.length); expect(body.total).toBe(entries.length); expect(body.sort).toBe("group");
    expect(body.groups.reduce((n: number, g: { count: number }) => n + g.count, 0)).toBe(entries.length);
    expect(body.groups[0].id).toBe("finance");
    // Grouped order follows the subject order, then the title.
    const order = SKILL_GROUPS.map(g => g.id);
    const seen = body.items.map((e: { group: string }) => order.indexOf(e.group));
    expect(seen).toEqual([...seen].sort((a: number, b: number) => a - b));
    const finance = (await request(admin, "GET", "/settings/skills?group=finance&sort=name&limit=100")).json();
    expect(finance.items.length).toBeGreaterThan(10);
    expect(finance.items.every((e: { group: string }) => e.group === "finance")).toBe(true);
    const titles = finance.items.map((e: { title: string }) => e.title);
    expect(titles).toEqual([...titles].sort((a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" })));
    expect(titles).toContain("Reconciliation");
    // The finance count on the rail equals what choosing finance shows.
    expect(body.groups.find((g: { id: string }) => g.id === "finance").count).toBe(finance.total);
    const desc = (await request(admin, "GET", "/settings/skills?group=finance&sort=name_desc&limit=100")).json().items.map((e: { title: string }) => e.title);
    expect(desc).toEqual([...titles].reverse());
    // A search finds by purpose, and every word must match.
    const rec = (await request(admin, "GET", "/settings/skills?q=reconcil")).json();
    expect(rec.sort).toBe("relevance"); expect(rec.items[0].title).toBe("Reconciliation");
    expect((await request(admin, "GET", "/settings/skills?q=reconcil%20zzqqxx")).json().total).toBe(0);
    // Editions of a pack fold into one entry, each keeping its own pinned control.
    const autoplan = (await request(admin, "GET", "/settings/skills?q=autoplan&collection=gstack")).json().items.find((e: { name: string }) => e.name === "autoplan");
    expect(autoplan.editions.length).toBeGreaterThan(5);
    expect(new Set(autoplan.editions.map((x: { digest: string }) => x.digest)).size).toBe(autoplan.editions.length);
    expect(autoplan.editions.every((x: { edition: string }) => / edition$/.test(x.edition))).toBe(true);
    // Setting one edition leaves the others alone and shows up in the setting filter.
    const one = autoplan.editions[1];
    expect((await request(admin, "PUT", `/settings/skills/${one.id}`, { mode: "approve", digest: one.digest, revision: one.revision })).statusCode).toBe(200);
    const after = (await request(admin, "GET", "/settings/skills?mode=approve")).json();
    const folded = after.items.find((e: { name: string }) => e.name === "autoplan");
    expect(folded.mode).toBe("mixed");
    expect(folded.editions.filter((x: { mode: string }) => x.mode === "approve").map((x: { id: string }) => x.id)).toEqual([one.id]);
    expect(after.modes.approve).toBeGreaterThanOrEqual(1);
    const enabled = (await request(admin, "GET", "/settings/skills?sort=enabled")).json().items[0];
    expect(enabled.mode).not.toBe("deny");
    expect((await request(admin, "GET", "/settings/skills?sort=bogus")).statusCode).toBe(400);
  });
  it("derives readable titles, sources and subjects from the catalogue's own metadata", () => {
    expect(skillTitle("instrument-data-to-allotrope")).toBe("Instrument data to allotrope");
    expect(skillTitle("ai-seo")).toBe("AI SEO"); expect(skillTitle("ab-testing")).toBe("A/B testing"); expect(skillTitle("gpt-5-4-prompting")).toBe("GPT-5.4 prompting");
    expect(skillOrigin("desktop-app/plugins/finance/skills/reconciliation/SKILL.md")).toEqual({ collection: "Finance", edition: null });
    expect(skillOrigin("skills/gstack/.cursor/skills/gstack-autoplan/SKILL.md")).toEqual({ collection: "gstack", edition: "Cursor edition" });
    expect(skillGroup({ name: "month-end-close", description: "Close the books", sources: ["skills/x/SKILL.md"] })).toBe("finance");
    expect(skillGroup({ name: "seo-audit", description: "Audit a site's search ranking", sources: ["skills/seo-audit/SKILL.md"] })).toBe("marketing");
    expect(frontmatterDescription("---\nname: x\ndescription: >\n  Folded text\n  over lines.\nother: 1\n---\nbody")).toBe("Folded text over lines.");
    expect(frontmatterDescription("---\nname: x\ndescription: \"Plain one\"\n---\n")).toBe("Plain one");
    // Imported titles that were only the skill's name now read as a sentence from the pinned body.
    const matrix = catalogueEntries(skills, skillBody).find(e => e.name === "content-matrix")!;
    expect(matrix.description).toMatch(/LinkedIn post ideas/); expect(matrix.group).toBe("marketing");
  });
});
