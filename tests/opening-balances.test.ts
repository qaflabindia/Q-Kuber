/**
 * An account's opening balance cannot be declared twice: running setup again on existing books
 * doubled CASH and BANK, and the doubled capital read as profit.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer, type Cell } from "@kuber/core";
import { uuid } from "@kuber/contracts";
import { CORE_AUTH_SECRET, enrol, signed, startCell } from "./helpers.ts";

const T = "openings", B = "main", OWNER = "owner:openings";
let cell: Cell, stop: (() => Promise<void>) | undefined;
const openingReq = (accountId: string, amount: string, asOf: string) => ({ method: "POST" as const, url: `/v1/tenants/${T}/books/${B}/opening-balances`,
  headers: { "x-kuber-tenant": T, "x-kuber-principal": OWNER }, payload: { accountId, amount, asOf } });

beforeEach(async () => {
  stop = undefined;
  ({ cell, stop } = await startCell({ value: "2026-10-28" }));
  await enrol(cell, T, [OWNER]);
  await cell.identity.setSettings(T, OWNER, { soloOwner: true, sodLimitPaise: null });
  await cell.gl.openBook(T, B, T, "freelancer", OWNER);
  await cell.settle();
});
afterEach(async () => { await stop?.(); });

describe("opening balances", () => {
  it("refuses a second opening balance for the same account until the first is reversed", async () => {
    const app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
    try {
      expect((await app.inject(signed(openingReq("CASH", "50000", "2026-09-27")))).statusCode).toBe(201);
      expect((await app.inject(signed(openingReq("BANK", "100000", "2026-09-27")))).statusCode).toBe(201);
      const again = await app.inject(signed(openingReq("CASH", "50000", "2026-09-28")));
      expect(again.statusCode).toBe(422);
      expect(again.json().error).toBe("opening_exists");
      expect((await cell.gl.state(T, B)).seq).toBe(2);

      const first = [...(await cell.gl.state(T, B)).journals.entries()].find(([, j]) => j.narration === "Opening balance declared: CASH")![0];
      await cell.gl.execute(T, B, { kind: "ReverseJournal", journalId: first, reversalJournalId: uuid(), reason: "wrong amount" }, { principal: OWNER });
      expect((await app.inject(signed(openingReq("CASH", "60000", "2026-09-27")))).statusCode).toBe(201);
    } finally { await app.close(); }
  });
});
