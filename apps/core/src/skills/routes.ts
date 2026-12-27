import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { IdentityError } from "@kuber/identity";
import type { Action } from "@kuber/identity";
import type { Cell } from "../cell.ts";
import { skillBody, skillById, skillImport, skillInstructions, skills } from "./catalogue.ts";
import { catalogueEntries, groupOrder, SKILL_GROUPS, type CatalogueEntry } from "./taxonomy.ts";
type Who = (req: FastifyRequest, action: Action, scope?: { book?: string; allBooks?: boolean }) => Promise<{ tenant: string; principal: string }>;
const Mode = z.enum(["approve", "deny", "auto"]);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const getSkill = (id: string) => { const skill = skillById.get(id); if (!skill) throw new IdentityError("skill_not_found", "Skill not found", 404); return skill; };
const eligible = (id: string) => { const skill = getSkill(id); if (skill.status !== "imported") throw new IdentityError("skill_quarantined", "This skill requires a local content review before use", 409); return skill; };
const CatalogueQuery = z.object({
  q: z.string().max(200).default(""), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(100).default(50),
  group: z.string().max(40).optional().transform(v => v || undefined), collection: z.string().max(80).optional().transform(v => v || undefined),
  mode: z.enum(["approve", "deny", "auto", ""]).optional().transform(v => v || undefined),
  sort: z.enum(["name", "name_desc", "group", "enabled", "relevance", ""]).optional().transform(v => v || undefined),
});
let cached: CatalogueEntry[] | undefined;
/** One entry per skill name and family, built once: grouping reads only pinned catalogue data. */
const entries = () => (cached ??= catalogueEntries(skills, skillBody));
export function registerSkillRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  app.get("/v1/tenants/:tenant/settings/skills", async req => {
    const { tenant } = await who(req, "settings.manage", { allBooks: true });
    const q = CatalogueQuery.parse(req.query);
    const policies = new Map((await cell.identity.skillModes(tenant)).map(p => [p.skill_id, p]));
    const modeOf = (s: (typeof skills)[number]) => { const policy = policies.get(s.id); return s.status === "imported" && policy?.content_digest === s.digest ? policy.mode : "deny"; };
    const view = (e: CatalogueEntry) => {
      const editions = e.editions.map(({ skill: s, collection, edition }) => ({ ...s, collection, edition, mode: modeOf(s), revision: policies.get(s.id)?.revision ?? 0 }));
      const modes = new Set(editions.map(x => x.mode));
      return { key: e.key, name: e.name, title: e.title, description: e.description, group: e.group, groupLabel: e.groupLabel, collections: e.collections,
        mode: modes.size === 1 ? editions[0]!.mode : "mixed", editions };
    };
    const words = q.q.toLowerCase().split(/\s+/).filter(Boolean);
    const searched = entries().filter(e => words.every(w => e.search.includes(w))).map(view);
    const inMode = (v: ReturnType<typeof view>) => !q.mode || v.editions.some(x => x.mode === q.mode);
    const inGroup = (v: ReturnType<typeof view>) => !q.group || v.group === q.group;
    const inCollection = (v: ReturnType<typeof view>) => !q.collection || v.collections.includes(q.collection);
    const found = searched.filter(v => inMode(v) && inGroup(v) && inCollection(v));
    const relevance = (v: ReturnType<typeof view>) => words.reduce((n, w) => n + (v.name.includes(w) || v.title.toLowerCase().includes(w) ? 2 : 0), 0);
    const byTitle = (a: ReturnType<typeof view>, b: ReturnType<typeof view>) => a.title.localeCompare(b.title, "en", { sensitivity: "base" }) || a.key.localeCompare(b.key);
    const rank: Record<string, number> = { auto: 0, approve: 1, mixed: 2, deny: 3 };
    const sort = q.sort ?? (words.length ? "relevance" : "group");
    found.sort(sort === "name_desc" ? (a, b) => byTitle(b, a)
      : sort === "group" ? (a, b) => groupOrder(a.group) - groupOrder(b.group) || byTitle(a, b)
      : sort === "enabled" ? (a, b) => (rank[a.mode] ?? 3) - (rank[b.mode] ?? 3) || byTitle(a, b)
      : sort === "relevance" ? (a, b) => relevance(b) - relevance(a) || byTitle(a, b)
      : byTitle);
    // Facet counts ignore their own filter, so each count says what choosing it would show.
    const count = <T,>(list: T[], key: (v: T) => string[]) => { const m: Record<string, number> = {}; for (const v of list) for (const k of new Set(key(v))) m[k] = (m[k] ?? 0) + 1; return m; };
    const groupCounts = count(searched.filter(v => inMode(v) && inCollection(v)), v => [v.group]);
    const collectionCounts = count(searched.filter(v => inMode(v) && inGroup(v)), v => v.collections);
    const modeCounts = count(searched.filter(v => inGroup(v) && inCollection(v)), v => v.editions.map(x => x.mode));
    const pending = (await cell.identity.pendingSkillUses(tenant)).map(p => { const s = skillById.get(p.skill_id); return { ...p, skill_name: s?.name ?? p.skill_id }; });
    return { ...skillImport, entryCount: entries().length, total: found.length, offset: q.offset, limit: q.limit, sort, pending,
      groups: SKILL_GROUPS.map(g => ({ ...g, count: groupCounts[g.id] ?? 0 })).filter(g => g.count > 0 || g.id === q.group),
      collections: Object.entries(collectionCounts).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
      modes: { approve: modeCounts.approve ?? 0, deny: modeCounts.deny ?? 0, auto: modeCounts.auto ?? 0 },
      items: found.slice(q.offset, q.offset + q.limit) };
  });
  app.put<{ Params: { tenant: string; skill: string } }>("/v1/tenants/:tenant/settings/skills/:skill", async req => {
    const { tenant, principal } = await who(req, "settings.manage", { allBooks: true });
    const body = z.strictObject({ mode: Mode, digest: Digest, revision: z.number().int().nonnegative() }).parse(req.body);
    const skill = body.mode === "deny" ? getSkill(req.params.skill) : eligible(req.params.skill);
    if (skill.digest !== body.digest) throw new IdentityError("stale_skill_content", "Refresh the skill catalogue before changing its mode", 409);
    return cell.identity.setSkillMode(tenant, principal, skill.id, skill.digest, body.mode, body.revision);
  });
  app.post<{ Params: { tenant: string; request: string } }>("/v1/tenants/:tenant/settings/skills/requests/:request", async req => {
    const { tenant, principal } = await who(req, "settings.manage", { allBooks: true });
    const body = z.strictObject({ approve: z.boolean() }).parse(req.body);
    return cell.identity.decideSkillUse(tenant, principal, req.params.request, body.approve);
  });
  app.post<{ Params: { tenant: string; book: string; skill: string } }>("/v1/tenants/:tenant/books/:book/agent/skills/:skill/request", async req => {
    const { tenant, principal } = await who(req, "read", { book: req.params.book });
    const skill = eligible(req.params.skill);
    const body = z.strictObject({ digest: Digest, taskId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/) }).parse(req.body);
    if (body.digest !== skill.digest) throw new IdentityError("stale_skill_content", "Skill version changed", 409);
    return cell.identity.requestSkillUse(tenant, principal, req.params.book, skill.id, skill.digest, body.taskId);
  });
  app.post<{ Params: { tenant: string; book: string; request: string } }>("/v1/tenants/:tenant/books/:book/agent/skill-uses/:request/consume", async req => {
    const { tenant, principal } = await who(req, "read", { book: req.params.book });
    const body = z.strictObject({ skillId: z.string(), digest: Digest }).parse(req.body);
    const skill = eligible(body.skillId);
    if (skill.digest !== body.digest) throw new IdentityError("stale_skill_content", "Skill version changed", 409);
    const instructions = skillInstructions(skill); // verify content before consuming the one-use grant
    const grant = await cell.identity.consumeSkillUse(tenant, principal, req.params.book, req.params.request, skill.digest);
    return { ...grant, instructions, execution: "local_instructions_only", supportFiles: skill.supportFiles };
  });
}
