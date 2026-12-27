import { afterAll, beforeAll, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const admin = "admin:asha", writer = "staff:jay", other = "staff:lily", owner = "system_owner:kiran";
let cell: Cell, stop: () => Promise<void>, send: ReturnType<typeof signedInject>, app: ReturnType<typeof buildServer>;
beforeAll(async () => {
  ({cell, stop} = await startCell({value: "2026-12-13"}, {instanceOperators: [{tenant: "sys", principal: owner}]}));
  await enrol(cell, "sys", [owner, "system_owner:other"]);
  await enrol(cell, "alpha", [admin, writer, owner, "superuser:asha"]);
  await enrol(cell, "beta", [other, writer]);
  app = buildServer(cell, {auth: {secret: CORE_AUTH_SECRET}});
  send = signedInject(app);
});
afterAll(async () => { await app?.close(); await stop?.(); });

const call = (tenant: string, principal: string | null, path = "", payload?: unknown) =>
  send({tenant, principal, method: payload ? path === "/authors" ? "PUT" : "POST" : "GET",
    url: "/v1/tenants/" + tenant + "/blog" + path, payload});
const publicRead = (query = "") => call("public", null, "/published" + query);
const grant = (enabled: boolean) => call("alpha", admin, "/authors", {author: writer, enabled});
const decide = (id: string, decision: string) => call("sys", owner, "/moderate", {id, decision, note: "Private note"});
const content = {title: "Month-end tips", body: "Compare the open invoices."};

it("requires an explicit in-tenant grant and separates the operator queue from tenant administration", async () => {
  expect((await call("alpha", null, "?view=mine")).statusCode).toBe(401);
  expect((await call("alpha", writer, "", content)).statusCode).toBe(403);
  expect((await call("alpha", writer, "/authors", {author: writer, enabled: true})).statusCode).toBe(403);
  expect((await call("alpha", admin, "/authors", {author: other, enabled: true})).statusCode).toBe(403);
  expect((await grant(true)).statusCode).toBe(200);
  expect((await call("beta", writer, "", content)).statusCode).toBe(403);
  expect((await call("alpha", writer, "", {...content, banner: "fake"})).statusCode).toBe(400);
  const created = await call("alpha", writer, "", content);
  expect(created.statusCode, created.body).toBe(200);
  const id = created.json().id;
  for (const [t, u] of [["alpha", admin], ["alpha", "superuser:asha"], ["alpha", owner], ["sys", "system_owner:other"]] as const) {
    expect((await call(t, u, "?view=review")).statusCode).toBe(403);
    expect((await call(t, u, "/moderate", {id, decision:"publish"})).statusCode).toBe(403);
  }
  expect((await call("sys", owner, "?view=review")).json().posts[0].id).toBe(id);
  expect((await call("beta", writer, "?view=mine")).json().posts).toEqual([]);
  expect((await publicRead()).json().posts).toEqual([]);
  expect((await publicRead("?id=" + id)).statusCode).toBe(404);
  expect((await publicRead("/" + id + "/banner")).statusCode).toBe(404);
  expect((await grant(false)).statusCode).toBe(200);
  expect((await decide(id, "publish")).statusCode).toBe(409);
  expect((await call("alpha", writer, "?view=mine")).json().posts[0].status).toBe("withdrawn");
});

it("publishes only reviewed content, including cross-tenant comments, and removes the whole public thread", async () => {
  await grant(true);
  const id = (await call("alpha", writer, "", content)).json().id;
  const comment = {parentId:id, body:"Another approach"};
  expect((await call("beta", other, "", comment)).statusCode).toBe(409);
  expect((await decide(id, "publish")).statusCode).toBe(200);
  expect((await decide(id, "reject")).statusCode).toBe(409);
  const feed = await publicRead();
  expect(feed.json().posts[0]).toMatchObject({...content, byline:"jay", id});
  expect(feed.body).not.toMatch(/alpha|staff:|Private note|system_owner|tenant_id/);
  expect((await call("beta", null, "", comment)).statusCode).toBe(401);
  const rejected = (await call("beta", other, "", comment)).json().id;
  expect((await decide(rejected, "reject")).statusCode).toBe(200);
  expect((await call("beta", other, "?view=mine")).json().posts[0].note).toBe("Private note");
  const cid = (await call("beta", other, "", comment)).json().id;
  const thread = () => publicRead("?id=" + id);
  expect((await thread()).json().posts).toHaveLength(0);
  expect((await decide(cid, "publish")).statusCode).toBe(200);
  expect((await thread()).json().posts).toMatchObject([{id:cid, body:comment.body}]);
  expect((await publicRead("?id=" + cid)).statusCode).toBe(404);
  expect((await publicRead()).json().posts).toHaveLength(1);
  expect((await decide(cid, "remove")).statusCode).toBe(200);
  expect((await thread()).json().posts).toHaveLength(0);
  expect((await decide(id, "remove")).statusCode).toBe(200);
  expect((await thread()).statusCode).toBe(404);
  expect((await publicRead()).json().posts).toEqual([]);
  const rows = await cell.store.tenantTx("alpha", tx => tx`SELECT * FROM identity.blog_posts`);
  expect(JSON.stringify(rows)).not.toMatch(/Month-end tips|Private note|Another approach/);
  expect((await cell.store.readStream("alpha", "alpha/identity")).some(e=>e.type==="BlogPostModerated")).toBe(true);
});

it("reserves featured positions for the moderator and keeps the archive and sitemap publication-only", async () => {
  await grant(true);
  const ids: string[] = [];
  for (let i=0; i<4; i++) {
    const id = (await call("alpha", writer, "", {...content, title:"Bank reconciliation " + i})).json().id;
    expect((await decide(id, "publish")).statusCode).toBe(200);
    ids.push(id);
  }
  const feature = {id:ids[0], slot:2};
  expect((await call("alpha", admin, "/feature", feature)).statusCode).toBe(403);
  expect((await call("sys", owner, "/feature", feature)).statusCode).toBe(200);
  expect((await call("sys", owner, "/feature", {...feature,id:ids[1]})).statusCode).toBe(409);
  const home = async () => (await publicRead("?featured=1")).json().posts.map((x:{id:string})=>x.id);
  expect(await home()).toEqual([ids[3],ids[0],ids[2]]);
  expect((await publicRead()).json().posts[0].id).toBe(ids[3]);
  const sitemap = () => call("public", null, "/sitemap");
  expect((await sitemap()).json()).toHaveLength(4);
  expect((await sitemap()).body).toContain("bank-reconciliation-0-" + ids[0]);
  await decide(ids[0]!, "remove");
  expect(await home()).toEqual([ids[3],ids[2],ids[1]]);
  expect((await sitemap()).body).not.toContain(ids[0]);
});
