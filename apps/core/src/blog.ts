import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { NewEvent } from "@kuber/eventstore";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { can, IdentityError, identityStream, isPersonRole, rlsForTables, type Action, type Member } from "@kuber/identity";
import type { Cell } from "./cell.ts";

export const blogText = (id: string) => `identity.blog_posts.content|${id}`;
export const blogBanner = (id: string) => `identity.blog_posts.banner|${id}`;
export const blogNote = (id: string) => `identity.blog_posts.note|${id}`;
export const BLOG_MIGRATION = {
  id: "identity-blog-001",
  sql: `
ALTER TABLE identity.members ADD COLUMN blog_author BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE identity.blog_posts (
  -- A parent can belong to a different tenant. Its erasure must neither be blocked by nor cascade to that tenant.
  id UUID PRIMARY KEY, parent_id UUID,
  tenant_id TEXT NOT NULL, author TEXT NOT NULL,
  content TEXT NOT NULL, banner TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','rejected','removed','withdrawn')),
  public_slug TEXT,
  featured_slot SMALLINT CHECK (featured_slot IS NULL OR (featured_slot BETWEEN 1 AND 3 AND parent_id IS NULL AND status = 'published')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_at TIMESTAMPTZ,
  FOREIGN KEY (tenant_id, author) REFERENCES identity.members (tenant_id, principal)
);
CREATE UNIQUE INDEX blog_featured ON identity.blog_posts (featured_slot) WHERE featured_slot IS NOT NULL;
CREATE INDEX blog_feed ON identity.blog_posts (published_at DESC, id) WHERE status = 'published' AND parent_id IS NULL;
CREATE INDEX blog_comments ON identity.blog_posts (parent_id, published_at, id) WHERE parent_id IS NOT NULL;
CREATE INDEX blog_review ON identity.blog_posts (submitted_at, id) WHERE status = 'pending';
CREATE INDEX blog_mine ON identity.blog_posts (tenant_id, author, submitted_at DESC, id);
-- Revocation, including a role change, must not leave an approvable submission or revive a grant on re-enrolment.
CREATE FUNCTION identity.blog_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'active' THEN NEW.blog_author := false; END IF;
  IF NEW.status <> 'active' OR (OLD.blog_author AND NOT NEW.blog_author) THEN
    UPDATE identity.blog_posts SET status = 'withdrawn'
      WHERE tenant_id = OLD.tenant_id AND author = OLD.principal AND status = 'pending' AND (NEW.status <> 'active' OR parent_id IS NULL);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER blog_revoke BEFORE UPDATE OF status, blog_author ON identity.members
  FOR EACH ROW EXECUTE FUNCTION identity.blog_revoke();` + rlsForTables("identity", ["blog_posts"]),
};

type Person = {tenant: string; principal: string; member: Member};
type Who = (req: FastifyRequest, action: Action, scope?: {allBooks?: boolean}) => Promise<Person>;
type Row = {public_slug?: string | null; featured_slot?: number | null; banner?: string; has_banner?: boolean; id: string; parent_id: string | null; tenant_id: string; content: string; submitted_at: Date; published_at: Date | null; status: string; note?: string};
const page = z.coerce.number().int().min(1).max(100000).default(1);
const size = 12;
const deny = (message: string) => new IdentityError("forbidden", message, 403);
const stale = () => new IdentityError("blog_changed", "This post is no longer available for that action. Refresh the blog.", 409);

async function audit(cell: Cell, tx: TransactionSql, tenant: string, principal: string, event: NewEvent) {
  await cell.store.append("identity", tenant, { streamId: identityStream(tenant), expected: "any", events: [event] }, {principal}, tx);
}

// The editor re-encodes a centre crop as a JPEG. Reject other formats, unexpected
// dimensions and embedded metadata before storing or serving an upload.
function validBanner(encoded: string) {
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded || bytes.length < 32 ||
      bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let pos = 2; pos + 4 < bytes.length;) {
    const marker = bytes.readUInt16BE(pos), length = bytes.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length) return false;
    if (marker === 0xffda) return frame;
    if (marker === 0xffc0 || marker === 0xffc2) {
      if (frame || length < 8 || bytes.readUInt16BE(pos + 5) !== 630 || bytes.readUInt16BE(pos + 7) !== 1200) return false;
      frame = true;
    } else if (![0xffe0, 0xffdb, 0xffc4, 0xffdd, 0xffe2].includes(marker)) return false;
    pos += 2 + length;
  }
  return false;
}

async function checkParent(cell: Cell, id: string) {
  const [parent] = await cell.store.systemTx(tx => tx`
    SELECT 1 FROM identity.blog_posts b WHERE id = ${id} AND parent_id IS NULL AND status = 'published'
      AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = b.tenant_id)`);
  if (!parent) throw stale();
}

export function registerBlogRoutes(app: FastifyInstance, cell: Cell, who: Who) {
  const base = "/v1/tenants/:tenant/blog";
  const moderator = ({tenant, principal, member}: Person) =>
    can(member.role, "instance.manage") && member.books === null &&
    cell.instanceOperators.some(o => o.tenant === tenant && o.principal === principal);
  const eligible = (m: Member) => m.status === "active" && isPersonRole(m.role) && m.role !== "system_owner" &&
    !cell.identity.isGuest(m.tenant, m.principal);

  const open = async (r: Row) => {
    const keys = await cell.store.keys(r.tenant_id);
    const {title, body, byline, summary, alt} = keys.openJson<{title: string; body: string; byline: string; summary?: string; alt?: string}>(r.content, blogText(r.id));
    return {id: r.id, slug: r.public_slug ?? null, slot: r.featured_slot ?? null, hasBanner: !!(r.has_banner || r.banner),
      ...(r.banner ? {preview: keys.openText(r.banner, blogBanner(r.id))} : {}),
      parentId: r.parent_id, title, body, byline, summary, alt, status: r.status, date: r.published_at ?? r.submitted_at,
      ...(r.note ? {note: keys.openText(r.note, blogNote(r.id))} : {})};
  };

  // The web tier signs this read even for visitors without sessions. Select only published
  // content, never author identifiers, workspace names, decisions or private notes.
  app.get(base + "/published", async req => {
    const {id, p, featured} = z.strictObject({featured: z.literal("1").optional(), id: z.string().uuid().optional(), p: page}).parse(req.query);
    const {post, rows} = await cell.store.systemTx(async tx => {
      const visible = tx`status = 'published' AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = b.tenant_id)`;
      const columns = tx`public_slug, featured_slot, banner <> '' AS has_banner, id, parent_id, tenant_id, content, status, submitted_at, published_at`;
      const [post] = id ? await tx<Row[]>`SELECT ${columns} FROM identity.blog_posts b
        WHERE id = ${id} AND parent_id IS NULL AND ${visible} FOR SHARE OF b` : [];
      if (id && !post) throw new IdentityError("not_found", "This post is unavailable.", 404);
      const rows = await tx<Row[]>`SELECT ${columns} FROM identity.blog_posts b WHERE ${visible}
        AND ${id ? tx`parent_id = ${id}` : tx`parent_id IS NULL`}
        ORDER BY ${featured && !id ? tx`featured_slot ASC NULLS LAST, published_at DESC` : tx`published_at DESC`}, id LIMIT ${featured && !id ? 3 : size + 1} OFFSET ${(p - 1) * size}`;
      return {post, rows};
    });
    if (featured && !id) {
      const recent = rows.filter(r => !r.featured_slot);
      const ordered = [1, 2, 3].map(i => rows.find(r => r.featured_slot === i) ?? recent.shift()).filter((r): r is Row => !!r);
      rows.splice(0, rows.length, ...ordered);
    }
    const posts = await Promise.all(rows.slice(0, size).map(open));
    // The home and archive cards only need an excerpt, not every article body.
    if (!id) for (const card of posts) card.body = card.summary ? "" : card.body.slice(0, 320);
    return {post: post ? await open(post) : null, posts, more: rows.length > size};
  });

  app.get<{Params: {id: string}}>(base + "/published/:id/banner", async req => {
    const id = z.string().uuid().parse(req.params.id);
    const [row] = await cell.store.systemTx(tx => tx<{tenant_id: string; banner: string}[]>`
      SELECT tenant_id, banner FROM identity.blog_posts b
      WHERE id = ${id} AND parent_id IS NULL AND status = 'published' AND banner <> ''
        AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = b.tenant_id)`);
    if (!row) throw new IdentityError("not_found", "Banner unavailable.", 404);
    return {jpeg: (await cell.store.keys(row.tenant_id)).openText(row.banner, blogBanner(id))};
  });

  app.get(base + "/sitemap", async () => cell.store.systemTx(tx => tx`
    SELECT public_slug AS slug, published_at AS date FROM identity.blog_posts b
    WHERE status = 'published' AND parent_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = b.tenant_id)
    ORDER BY published_at DESC, id LIMIT 50000`));

  app.post(base + "/feature", async req => {
    const user = await who(req, "instance.manage", {allBooks: true});
    if (!moderator(user)) throw deny("Only the Kuber moderator can feature articles.");
    const {id, slot} = z.strictObject({id: z.string().uuid(), slot: z.number().int().min(1).max(3).nullable()}).parse(req.body);
    const [post] = await cell.store.systemTx(tx => tx<{tenant_id: string}[]>`
      SELECT tenant_id FROM identity.blog_posts WHERE id = ${id} AND status = 'published' AND parent_id IS NULL`);
    if (!post) throw stale();
    const tenant = post.tenant_id;
    try {
      return await cell.store.tenantTx(tenant, async tx => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
        const [updated] = await tx`UPDATE identity.blog_posts SET featured_slot = ${slot}
          WHERE tenant_id = ${tenant} AND id = ${id} AND status = 'published' RETURNING id`;
        if (!updated) throw stale();
        await audit(cell, tx, tenant, user.principal, {type: "BlogFeatureChanged", data: {id, slot, operatorWorkspace: user.tenant}});
        return {id, slot};
      });
    } catch (e) {
      if ((e as {constraint_name?: string}).constraint_name === "blog_featured")
        throw new IdentityError("slot_taken", "That position is taken. Clear the featured article first or choose another position.", 409);
      throw e;
    }
  });

  app.get(base, async req => {
    const user = await who(req, "self");
    const {tenant, principal, member} = user;
    const {view, p} = z.strictObject({view: z.enum(["access","mine","review","authors","write"]).default("access"), p: page}).parse(req.query);
    const manage = can(member.role, "members.manage") && member.books === null && !cell.identity.isGuest(tenant, principal);
    const moderate = moderator(user);
    const [grant] = await cell.store.tenantTx(tenant, tx => tx`
      SELECT blog_author FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`);
    const write = eligible(member) && grant?.blog_author === true;
    const comment = isPersonRole(member.role) && !cell.identity.isGuest(tenant, principal);
    const rights = {write, manage, moderate, comment, byline: member.displayName};
    if (view === "access") return rights;
    if (view === "authors") {
      if (!manage) throw deny("Only a workspace administrator can manage authors.");
      const grants = await cell.store.tenantTx(tenant, tx => tx`
        SELECT principal FROM identity.members WHERE tenant_id = ${tenant} AND blog_author`);
      const enabled = new Set(grants.map(g => g.principal));
      const authors = (await cell.identity.members(tenant)).filter(eligible).map(m => ({
        principal: m.principal, name: m.displayName, role: m.role, enabled: enabled.has(m.principal),
      }));
      return {rights, authors, posts: [], more: false};
    }
    if (view === "write") {
      if (!write) throw deny("Your workspace administrator must enable blog access first.");
      return {rights, authors: [], posts: [], more: false};
    }
    if (view === "review" && !moderate) throw deny("Only a Kuber system book moderator may review posts.");
    const offset = (p - 1) * size;
    // My submissions always run under the author's tenant RLS. Only bound operators see the queue.
    const rows = view === "mine"
      ? await cell.store.tenantTx(tenant, tx => tx<Row[]>`
          SELECT id, parent_id, tenant_id, content, status, note, submitted_at, published_at FROM identity.blog_posts
          WHERE tenant_id = ${tenant} AND author = ${principal}
          ORDER BY submitted_at DESC, id LIMIT ${size + 1} OFFSET ${offset}`)
      : await cell.store.systemTx(tx => tx<Row[]>`
          SELECT id, parent_id, tenant_id, content, banner, status, submitted_at, published_at FROM identity.blog_posts b
          WHERE status = 'pending' AND NOT EXISTS (SELECT 1 FROM keys.shredded s WHERE s.tenant_id = b.tenant_id)
          AND (parent_id IS NULL OR EXISTS (SELECT 1 FROM identity.blog_posts p WHERE p.id = b.parent_id AND p.status = 'published'))
          ORDER BY submitted_at, id LIMIT ${size + 1} OFFSET ${offset}`);
    const posts = await Promise.all(rows.slice(0, size).map(async r => ({
      ...await open(r), ...(view === "review" ? {workspace: r.tenant_id} : {}),
    })));
    return {rights, posts, more: rows.length > size, authors: []};
  });

  app.put(base + "/authors", async req => {
    const {tenant, principal} = await who(req, "members.manage", {allBooks: true});
    if (cell.identity.isGuest(tenant, principal)) throw deny("The demo guest cannot manage authors.");
    const {author, enabled} = z.strictObject({author: z.string().min(1), enabled: z.boolean()}).parse(req.body);
    return cell.store.tenantTx(tenant, async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
      const target = await cell.identity.member(tenant, author, tx);
      if (!target || !eligible(target)) throw deny("Choose an active member of your workspace.");
      const [changed] = await tx`UPDATE identity.members SET blog_author = ${enabled}
        WHERE tenant_id = ${tenant} AND principal = ${author} AND status = 'active' AND blog_author <> ${enabled}
        RETURNING principal`;
      if (changed) await audit(cell, tx, tenant, principal, {type: "BlogAuthorChanged", data: {author, enabled}});
      return {enabled};
    });
  });

  app.post(base, async req => {
    const {tenant, principal, member} = await who(req, "self");
    const input = z.union([
      z.strictObject({summary: z.string().trim().max(160).optional(), alt: z.string().trim().max(200).optional(),
        banner: z.string().max(600000).refine(validBanner).optional(), title: z.string().trim().min(1).max(160), body: z.string().trim().min(1).max(20000)}),
      z.strictObject({parentId: z.string().uuid(), body: z.string().trim().min(1).max(2000)}),
    ]).parse(req.body);
    const parentId = "parentId" in input ? input.parentId : null;
    if (cell.identity.isGuest(tenant, principal) || !isPersonRole(member.role)) throw deny("Sign in with a personal account to contribute.");
    if (parentId) await checkParent(cell, parentId);
    const id = randomUUID();
    return cell.store.tenantTx(tenant, async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
      const [allowed] = await tx`SELECT 1 FROM identity.members
        WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active' AND (blog_author OR ${!!parentId}) FOR SHARE`;
      if (!allowed || (!parentId && !eligible(member))) throw deny("You need author access to submit a post.");
      const keys = await cell.store.keys(tenant);
      const banner = "banner" in input && input.banner ? keys.seal(input.banner, blogBanner(id)) : "";
      const article = "title" in input ? {title: input.title, summary: input.summary, alt: input.alt} : {title: ""};
      const content = keys.sealJson({...article, body: input.body, byline: member.displayName}, blogText(id));
      await tx`INSERT INTO identity.blog_posts (id, parent_id, tenant_id, author, content, banner) VALUES (${id}, ${parentId}, ${tenant}, ${principal}, ${content}, ${banner})`;
      await audit(cell, tx, tenant, principal, {type: "BlogPostSubmitted", data: {id, parentId}});
      return {id, status: "pending"};
    });
  });

  app.post(base + "/moderate", async req => {
    const user = await who(req, "instance.manage", {allBooks: true});
    if (!moderator(user)) throw deny("Only a configured Kuber system book moderator may decide posts.");
    const {id, decision, note} = z.strictObject({
      id: z.string().uuid(), decision: z.enum(["publish","reject","remove"]), note: z.string().trim().max(500).default(""),
    }).parse(req.body);
    const [post] = await cell.store.systemTx(tx => tx<{tenant_id: string; parent_id: string | null}[]>`
      SELECT tenant_id, parent_id FROM identity.blog_posts WHERE id = ${id}`);
    if (!post) throw stale();
    if (post.parent_id && decision === "publish") await checkParent(cell, post.parent_id);
    const tenant = post.tenant_id;
    const status = {publish: "published", reject: "rejected", remove: "removed"}[decision];
    return cell.store.tenantTx(tenant, async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
      let slug: string | null = null;
      if (decision === "publish" && !post.parent_id) {
        const [row] = await tx<{content: string}[]>`SELECT content FROM identity.blog_posts WHERE tenant_id = ${tenant} AND id = ${id} AND status = 'pending'`;
        if (!row) throw stale();
        const {title} = (await cell.store.keys(tenant)).openJson<{title: string}>(row.content, blogText(id));
        const words = title.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 72).replace(/^-|-$/g, "");
        slug = (words || "post") + "-" + id;
      }
      const sealed = note ? (await cell.store.keys(tenant)).seal(note, blogNote(id)) : "";
      const [updated] = await tx`UPDATE identity.blog_posts SET status = ${status}, featured_slot = NULL, public_slug = ${slug}, note = ${sealed},
        published_at = CASE WHEN ${decision} = 'publish' THEN now() ELSE published_at END
        WHERE tenant_id = ${tenant} AND id = ${id} AND status = ${decision === "remove" ? "published" : "pending"}
        RETURNING id`;
      if (!updated) throw stale();
      await audit(cell, tx, tenant, user.principal, {type: "BlogPostModerated", data: {id, decision, operatorWorkspace: user.tenant}});
      return {id, status};
    });
  });
}
