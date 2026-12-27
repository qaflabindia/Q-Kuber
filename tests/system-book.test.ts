/**
 * The instance's system book (laksh, 9 Dec 2026): each instance-operator workspace gets a book named "Kuber" at startup,
 * where the System Owner signs in to manage the instance. The System Owner reads only that book, and only in the
 * instance's own workspace; a business's books stay closed to it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { SYSTEM_BOOK } from "@kuber/identity";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";
import { ensureSystemBooks } from "../apps/core/src/system-book.ts";

const SYS = "kuber-instance", BIZ = "acme", OWNER = "system_owner:laksh", SU = "superuser:asha";
let cell: Cell, stop: () => Promise<void>;
let send: ReturnType<typeof signedInject>;
const get = (tenant: string, path: string, principal = OWNER) => send({ method: "GET", url: `/v1/tenants/${tenant}${path}`, tenant, principal });

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-12-09" }, { instanceOperators: [{ tenant: SYS, principal: OWNER }] }));
  await enrol(cell, SYS, [OWNER, SU]);
  await enrol(cell, BIZ, [OWNER, SU]);
  send = signedInject(buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } }));
});
afterAll(async () => stop?.());

describe("system book", () => {
  it("is opened once in each instance-operator workspace, and only there", async () => {
    expect(await ensureSystemBooks(cell)).toEqual([SYS]);
    expect(await ensureSystemBooks(cell)).toEqual([]);                       // idempotent: a restart leaves it as it is
    const book = await cell.gl.state(SYS, SYSTEM_BOOK);
    expect(book.exists).toBe(true);
    expect(book.config.functionalCurrency.code).toBe("INR");
    expect((await cell.gl.state(BIZ, SYSTEM_BOOK)).exists).toBe(false);
    await cell.settle();
  });

  it("is the only book the System Owner sees and reads in the instance's workspace", async () => {
    await cell.gl.openBook(SYS, "main", SYS, "company", SU);
    await cell.settle();
    const books = await get(SYS, "/books");
    expect(books.statusCode, books.body).toBe(200);
    expect(books.json().map((b: { book_id: string }) => b.book_id)).toEqual([SYSTEM_BOOK]);
    expect((await get(SYS, `/books/${SYSTEM_BOOK}/accounts`)).statusCode).toBe(200);
    expect((await get(SYS, "/books/main/accounts")).statusCode).toBe(403);
    const su = (await get(SYS, "/books", SU)).json().map((b: { book_id: string }) => b.book_id).sort();
    expect(su).toEqual(["Kuber", "main"]);                                     // a superuser keeps every book
  });

  it("gives a System Owner no read access in a business's workspace", async () => {
    await cell.gl.openBook(BIZ, "main", BIZ, "company", SU);
    await cell.settle();
    for (const path of ["/books", "/books/main/accounts", `/books/${SYSTEM_BOOK}/accounts`]) expect((await get(BIZ, path)).statusCode, path).toBe(403);
    await expect(cell.identity.authorize(BIZ, OWNER, "read")).rejects.toThrow(/instance's own workspace/);
  });
});
