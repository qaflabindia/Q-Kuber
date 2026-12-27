/** In-place historical data for the existing synthetic Aster group. Run inside the existing Core container. */
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { LocalFileKms } from "@kuber/crypto";
import { isIsoDate, type Account } from "@kuber/contracts";
import { Cell } from "../apps/core/src/cell.ts";
import { months, parentParties, quarter, scenario } from "./aster-history-fixture.ts";

const { values } = parseArgs({ options: {
  tenant: { type: "string" }, from: { type: "string" }, to: { type: "string" },
  phase: { type: "string", default: "all" }, "close-through": { type: "string" },
} });
const { tenant, from, to, phase } = values;
const id = /^demo-aster-([0-9a-f]{12})$/.exec(tenant ?? "")?.[1];
assert.ok(id && tenant, "Supply the existing Aster demo tenant with --tenant.");
assert.ok(from && to && isIsoDate(from) && isIsoDate(to) && from.endsWith("-01") && from < quarter.from && to >= quarter.to && to <= new Date().toISOString().slice(0, 10),
  "Supply --from as a month start before the existing quarter and --to after it, on or before today.");
assert.ok(months(from, to).length <= 121, "A single history run can span up to ten years and a partial month.");
assert.ok(["all", "post", "close", "reports"].includes(phase));
const closeThrough = values["close-through"] ?? to;
assert.ok(isIsoDate(closeThrough) && closeThrough <= to, "--close-through must be a real date no later than --to.");
const child = `demo-aster-field-${id}`;
const book = "company", owner = "superuser:maya", maker = "controller:arjun";
const env = (key: string) => { const v = process.env[key]; assert.ok(v, `Missing ${key}`); return v; };
const cell = await Cell.start({ databaseUrl: env("DATABASE_URL"), systemDatabaseUrl: env("SYSTEM_DATABASE_URL"),
  cellId: env("CELL_ID"), kms: LocalFileKms.load(env("KUBER_MASTER_KEY_FILE")), policyDir: env("POLICY_DIR") });
const log = (s: string) => console.error(s);

async function postHistory(tenant: string, from: string, to: string) {
  const names = [["HISTLOAN", "Founder working-capital advance", "liability", "BS.borrowings"],
    ["HISTCOST", "Materials and fabrication consumed", "expense", "PL.cost_of_materials"],
    ["HISTINT", "Interest on founder working capital", "expense", "PL.finance_costs"]] as const;
  const main = await cell.gl.state(tenant, book);
  for (const [accountId, name, nature, taxonomyTag] of names) {
    if (main.accounts.has(accountId)) continue;
    const account: Account = { accountId, name, nature, taxonomyTag, isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [] };
    await cell.gl.execute(tenant, book, { kind: "AddAccount", account }, { principal: maker });
  }
  for (const party of parentParties) {
    const existing = await cell.parties.get(tenant, party.id, from);
    if (!existing) await cell.parties.register(tenant, maker, {
      partyId: party.id, entityId: main.entityId, name: party.name, kind: party.kind, effectiveFrom: from, terms: { creditDays: 30 },
    });
  }
  for (const workspace of [tenant, child]) {
    const state = await cell.gl.state(workspace, book);
    const entries = scenario(workspace, workspace === child, from, to);
    for (const { id, date, narration, voucherType, lines } of entries) {
      const saved = state.journals.get(id);
      if (saved) {
        assert.equal(saved.txnDate, date, `Historical posting ${id} has a different date`);
        assert.equal(saved.narration, narration, `Historical posting ${id} has different fixture inputs`);
        assert.deepEqual(saved.lines.map((l) => [l.accountId, l.amount, l.partyId ?? null]), lines.map((l) => [l.accountId, l.amount, l.partyId ?? null]), `Historical posting ${id} has different amounts`);
        continue;
      }
      if (workspace === tenant && date.endsWith("-01")) log(`Posting synthetic activity from ${date}`);
      await cell.gl.execute(workspace, book, { kind: "PostJournal", journalId: id, txnDate: date, narration, voucherType, lines }, { principal: maker });
    }
    log(`${workspace}: ${entries.length} historical and extension journals verified present`);
  }
  const org = await cell.identity.organisation(tenant);
  assert.ok(org);
  if (!org.profile.reporting.booksBeginOn || org.profile.reporting.booksBeginOn > from) {
    await cell.identity.setOrganisation(tenant, owner, {
      ...org.profile, reporting: { ...org.profile.reporting, booksBeginOn: from },
    }, org.version);
  }
}

try {
  for (const [workspace, legalEntity] of [[tenant, "aster-systems"], [child, "aster-field"]] as const) {
    const state = await cell.gl.state(workspace, book);
    assert.ok(state.exists && state.entityId === legalEntity && state.config.framework === "Ind AS", `Unexpected book configuration for ${workspace}`);
    assert.ok(await cell.identity.member(workspace, owner));
    assert.ok([...state.journals.values()].some((j) => j.txnDate === quarter.from), `Existing Aster quarter required in ${workspace}`);
  }
  if (phase === "all" || phase === "post") await postHistory(tenant, from, to);
  if (phase !== "post") {
    const { finishHistory } = await import("./aster-history-close.ts");
    await finishHistory(cell, { tenant, child, from, to, closeThrough, phase });
  }
} finally {
  await cell.close();
}
