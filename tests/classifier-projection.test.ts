import { afterAll, beforeAll, expect, it } from "vitest";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const TENANT = "classifier-projection", BOOK = "main", OWNER = "owner:classifier";
let cell: Cell, stop: (() => Promise<void>) | undefined;

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-10-28" }, {
    classifier: { name: "deterministic-projection-fixture", suggest: async () => null },
  }));
  await enrol(cell, TENANT, [OWNER]);
  await cell.gl.openBook(TENANT, BOOK, "classifier", "freelancer", OWNER);
  for (const [accountId, isGroupAccount] of [["SOFTWARE_GROUP", true], ["SOFTWARE_CHILD", false]] as const) {
    await cell.gl.execute(TENANT, BOOK, { kind: "AddAccount", account: {
      accountId, name: "Software subscriptions", nature: "expense", isGroupAccount,
      ...(isGroupAccount ? {} : { parentId: "SOFTWARE_GROUP" }),
      isContra: false, isControl: false, isCashLike: false, requiredDims: [],
    } }, { principal: OWNER });
  }
  await cell.settle();
}, 120_000);

afterAll(async () => { await stop?.(); });

it("backfills legacy posting eligibility from book events before classifying an imported transaction", async () => {
  const projected = () => cell.store.tenantTx(TENANT, tx => tx`
    SELECT account_id, is_group_account FROM agent.accounts
    WHERE tenant_id = ${TENANT} AND book_id = ${BOOK} ORDER BY account_id`);
  const expected = [
    { account_id: "BANK", is_group_account: false },
    { account_id: "SOFTWARE_CHILD", is_group_account: false },
    { account_id: "SOFTWARE_GROUP", is_group_account: true },
  ];
  expect(await projected()).toEqual(expect.arrayContaining(expected));
  // Simulate rows created before the posting-eligibility migration. This also
  // forces the seeded instrument to be restored from BookOpened, not just AccountAdded.
  await cell.store.tenantTx(TENANT, tx => tx`
    UPDATE agent.accounts SET is_group_account = NULL WHERE tenant_id = ${TENANT} AND book_id = ${BOOK}`);
  expect((await projected()).every(row => row.is_group_account === null)).toBe(true);

  const submission = await cell.channels.submitStatement(TENANT, BOOK,
    "Date,Narration,Withdrawal Amt,Deposit Amt\n28/10/2026,Paid GitHub,499.00,\n", OWNER);
  expect(submission.accepted).toBe(1);
  await cell.settle();

  const restored = await projected();
  expect(restored).toEqual(expect.arrayContaining(expected));
  expect(restored.every(row => row.is_group_account !== null)).toBe(true);
  const events = await cell.store.readStream(TENANT, `${TENANT}/txn/${submission.txnIds[0]}`);
  const classified = events.filter(event => event.type === "TransactionClassified");
  expect(classified).toHaveLength(1);
  expect(classified[0]!.data).toMatchObject({ accountId: "SOFTWARE_CHILD", confidence: 0.85 });
  const drafts = await cell.agent.queue(TENANT, { bookId: BOOK });
  expect(drafts).toHaveLength(1);
  expect(drafts[0]!.proposal).toMatchObject({ accountId: "SOFTWARE_CHILD", lines: expect.arrayContaining([
    expect.objectContaining({ accountId: "SOFTWARE_CHILD", amount: "49900" }),
  ]) });
  expect(drafts[0]!.proposal.lines.some((line: { accountId: string }) => line.accountId === "SOFTWARE_GROUP")).toBe(false);
});
