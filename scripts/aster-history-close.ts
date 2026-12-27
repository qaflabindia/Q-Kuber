import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AUTH_HEADER, authKey, signRequest } from "@kuber/auth";
import { statementAccounts, type EvidenceRef } from "@kuber/close";
import { stableId } from "@kuber/contracts";
import { balancesFromState } from "@kuber/ops";
import type { Cell } from "../apps/core/src/cell.ts";
import { SoftAuthenticator } from "../tests/helpers.ts";
import { addDays, months, quarter, scenario } from "./aster-history-fixture.ts";

const book = "company", maker = "controller:arjun", owner = "superuser:maya", reviewer = "superuser:aster-history-review";
const bankId = "ASTER-DEMO-OPERATING";
const accountNumber = "999990004281", ifsc = "DEMO0004281";
const rupees = (value: bigint) => {
  const magnitude = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, "0")}`;
};
const csv = (value: string) => `"${value.replaceAll('"', '""')}"`;
const log = (message: string) => console.error(message);

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= deadline) throw new Error(message);
    await delay(700);
  }
}

async function approver(cell: Cell, tenant: string) {
  const secret = process.env.CORE_AUTH_SECRET;
  const origin = process.env.WEBAUTHN_ORIGIN?.split(",")[0]?.trim();
  assert.ok(secret && origin, "Core's normal passkey origin and signing configuration are required.");
  if (!await cell.identity.member(tenant, reviewer)) await cell.identity.addMember(tenant, "operator:aster-history", {
    principal: reviewer, displayName: "Aster synthetic history reviewer",
  });
  const recovery = await cell.identity.recover(tenant, "operator:aster-history", reviewer, {
    reason: "Create a disposable passkey for independent review of synthetic annual closes", ttlHours: 1, revokeExisting: true,
  });
  const sid = randomBytes(32).toString("base64url");
  const passkey = new SoftAuthenticator(origin);
  const key = authKey(secret);
  async function post<T>(endpoint: string, principal: string | null, input: unknown): Promise<T> {
    const path = `/v1/tenants/${tenant}${endpoint}`;
    const body = JSON.stringify(input);
    const response = await fetch(`https://core:${process.env.PORT ?? "8080"}${path}`, {
      method: "POST", body, headers: { "content-type": "application/json",
        [AUTH_HEADER]: signRequest(key, { method: "POST", path, body, tenant, principal, session: sid }) },
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({})) as { error?: string; message?: string };
      throw new Error(`${endpoint} returned ${response.status} ${failure.error ?? ""}: ${failure.message ?? ""}`);
    }
    return await response.json() as T;
  }
  const options = await post<{ challenge: string }>("/identity/registration/options", null, { enrolment: recovery.token });
  const member = await post<{ principal: string }>("/identity/registration/verify", null, { enrolment: recovery.token, response: passkey.create(options) });
  assert.equal(member.principal, reviewer);
  return {
    async commit(targetBook: string, op: string, input: unknown) {
      const plan = await cell.ops.plan(tenant, targetBook, maker, op, input);
      assert.ok(!plan.blocked, `${op}: ${JSON.stringify(plan.checks.filter((check) => !check.ok && check.blocking))}`);
      const signing = await post<{ required: boolean; options?: { challenge: string } }>("/signing/options", reviewer, {
        action: "plan.commit", planId: plan.planId, hash: plan.hash,
      });
      if (plan.gate === "human") assert.ok(signing.required, `${op} must be signed`);
      const result = await post<{ status: string }>(`/plans/${plan.planId}/commit`, reviewer, {
        hash: plan.hash, ...(signing.required ? { assertion: passkey.get(signing.options!) } : {}),
      });
      assert.equal(result.status, "committed", op);
      return plan;
    },
    revoke: () => cell.identity.revokeCredential(tenant, owner, passkey.credId.toString("base64url"), { anyMember: true }),
  };
}

type Commit = Awaited<ReturnType<typeof approver>>["commit"];
type Options = { tenant: string; child: string; from: string; to: string; closeThrough: string; phase: string };

function statement(tenant: string, from: string, to: string, periodFrom: string, periodEnd: string) {
  const rows = scenario(tenant, false, from, to).flatMap((entry) => {
    const amount = entry.lines.filter((line) => line.accountId === "BANK").reduce((sum, line) => sum + BigInt(line.amount), 0n);
    return amount ? [{ date: entry.date, narration: entry.narration, amount }] : [];
  });
  let balance = rows.filter((row) => row.date < periodFrom).reduce((sum, row) => sum + row.amount, 0n);
  const opening = balance;
  const movements = rows.filter((row) => row.date >= periodFrom && row.date <= periodEnd);
  const out = [`Account Number,${accountNumber}`, `IFSC,${ifsc}`, "Date,Narration,Ref,Withdrawal,Deposit,Balance"];
  for (const row of movements) {
    balance += row.amount;
    const reference = /UTR (\d+)$/.exec(row.narration)?.[1] ?? "";
    out.push([row.date, csv(row.narration), reference, row.amount < 0n ? rupees(-row.amount) : "", row.amount > 0n ? rupees(row.amount) : "", rupees(balance)].join(","));
  }
  return { csv: out.join("\n"), opening, closing: balance, movements: movements.length };
}

async function yearEnds(cell: Cell, o: Options, commit: Commit) {
  const { tenant, from, to } = o;
  const state = await cell.gl.state(tenant, book);
  if (state.accounts.has("CARD") && !state.closed.has("CARD") &&
      ![...state.journals.values()].some((journal) => journal.lines.some((line) => line.accountId === "CARD"))) {
    await cell.gl.execute(tenant, book, {
      kind: "CloseAccount", accountId: "CARD", reason: "The synthetic company never opened or used a credit-card account.",
    }, { principal: maker });
  }
  const banks = statementAccounts(await cell.gl.state(tenant, book));
  assert.deepEqual(banks.map((a) => a.accountId), ["BANK"], "Provide independent statements for every cash account.");
  const admin = await cell.identity.adminSettings(tenant);
  assert.ok(!admin.processingApproval, "Historical bank import requires the demo book to use deterministic local rules.");
  const registered = (await cell.bank.accounts(tenant, book)).find((a) => a.glAccountId === "BANK" && a.status === "active");
  if (registered) assert.equal(registered.bankAccountId, bankId, "An existing bank register has a different statement source.");
  else await cell.bank.registerAccount(tenant, book, maker, {
    bankAccountId: bankId, glAccountId: "BANK", bankName: "Aster Synthetic Bank", accountNumber, ifsc, openingDate: from,
  });
  const yearEnds = months(from, o.closeThrough).filter((p) => p.end.endsWith("-03-31")).map((p) => p.end);
  let periodFrom = from;
  const audited = [];
  for (const periodEnd of yearEnds) {
    let close = (await cell.periodClose.closes(tenant, book)).find((r) => r.periodEnd === periodEnd && r.status === "certified");
    if (!close) {
      log(`${periodEnd}: reconciling bank and completing the fiscal close`);
      const source = statement(tenant, from, to, periodFrom, periodEnd);
      const imported = await cell.bank.importStatement(tenant, book, maker, {
        bankAccountId: bankId, csv: source.csv, statementAccount: { accountNumber, ifsc }, periodFrom, periodTo: periodEnd,
      });
      assert.equal(imported.status, "verified", imported.problems.join("; "));
      assert.equal(imported.rows, source.movements);
      assert.equal(imported.opening, source.opening.toString());
      assert.equal(imported.closing, source.closing.toString());
      const existing = () => cell.bank.reconciliations(tenant, book, bankId).then((rows) => rows.find((r) => r.periodEnd === periodEnd && r.status === "certified"));
      let reconciliation = await existing();
      if (!reconciliation) {
        const read = () => cell.bank.reconciliation(tenant, book, bankId, periodEnd, periodFrom);
        try { await waitFor(read, (r) => r.unrecorded.length === 0 && r.outstandingCount === 0 && r.difference === "0", "Waiting for bank statement matches"); }
        catch { const r = await read(); throw new Error(`${periodEnd}: bank matching ended with ${r.unrecorded.length} unrecorded, ${r.outstandingCount} outstanding, difference ${r.difference}`); }
        await commit(book, "certify_bank_reconciliation", { bankAccountId: bankId, periodEnd, periodFrom });
        reconciliation = await existing();
      }
      assert.ok(reconciliation);
      const bankEvidence: EvidenceRef = { kind: "bank_reconciliation", id: reconciliation.reconciliationId, hash: reconciliation.contentHash };
      const periodState = await cell.gl.state(tenant, book);
      const balances = balancesFromState(periodState, { to: periodEnd });
      const movements = balancesFromState(periodState, { from: periodFrom, to: periodEnd });
      const data = (map: Map<string, bigint>) => Object.fromEntries([...map].map(([key, value]) => [key, value.toString()]));
      const closeSupport = JSON.stringify({ synthetic: true, periodFrom, periodEnd, balances: data(balances), movements: data(movements),
        bankStatementHash: imported.contentHash, bankPaise: source.closing.toString() });
      assert.equal([...balances.values()].reduce((sum, value) => sum + value, 0n), 0n);
      const createDoc = (title: string, content: string) => cell.periodClose.registerDocument(tenant, book, maker, {
        name: `Synthetic ${periodEnd} ${title}`, periodEnd, contentBase64: Buffer.from(content).toString("base64"),
      }).then((doc) => doc.ref);
      const checklist = await cell.periodClose.checklist(tenant, book, periodEnd) ?? await cell.periodClose.createChecklist(tenant, book, maker, {
        periodStart: periodFrom, periodEnd, defaultOwner: maker,
      });
      assert.equal(checklist.periodStart, periodFrom);
      for (const task of checklist.tasks.filter((item) => item.status === "open")) {
        const evidence = task.taskId === "bank" ? bankEvidence : task.taskId === "suspense"
          ? (await cell.periodClose.suspenseEvidence(tenant, book, periodFrom, periodEnd)).ref
          : await createDoc(`${task.area} year-end review`, JSON.stringify({ task: task.taskId, closeSupport }));
        await commit(book, "complete_close_task", { periodEnd, taskId: task.taskId, evidence: [evidence] });
      }
      const status = await cell.periodClose.status(tenant, book, periodEnd);
      for (const sub of status.substantiations.filter((row) => row.status === "missing")) {
        const account = periodState.accounts.get(sub.accountId)!;
        const balance = balances.get(account.accountId) ?? 0n;
        const natural = account.nature === "asset" ? balance : -balance;
        const note = `Synthetic year-end balance agreed to the supporting schedule for ${account.name}.`;
        const input = { periodEnd, accountId: sub.accountId,
          ...(sub.accountId === "BANK" ? { evidence: [bankEvidence] } : account.isControl || sub.accountId === "SUSPENSE" ? {} : {
            sourceBalance: rupees(natural), note, evidence: [await createDoc(`${sub.accountId} balance schedule`, JSON.stringify({
              accountId: sub.accountId, amountPaise: natural.toString(), periodEnd, closeSupport,
            }))],
          }),
        };
        await commit(book, "approve_substantiation", input);
      }
      const ready = await cell.periodClose.status(tenant, book, periodEnd);
      assert.deepEqual(ready.findings, []);
      assert.ok(ready.checklist?.tasks.every((task) => task.status === "done" || task.status === "not_applicable"));
      assert.ok(ready.substantiations.every((account) => account.status === "approved"));
      await commit(book, "certify_close", { periodEnd });
      close = (await cell.periodClose.closes(tenant, book)).find((r) => r.periodEnd === periodEnd && r.status === "certified");
    }
    assert.ok(close);
    const reproduced = await cell.periodClose.reproduce(tenant, close.closeId);
    assert.ok(reproduced.matches, `${periodEnd}: close reproduction differs`);
    const voucher = [...(await cell.gl.state(tenant, book)).journals.values()].filter((j) => j.txnDate === periodEnd && j.voucherType === "closing");
    assert.equal(voucher.length, 1, `${periodEnd}: expected one year-end closing voucher`);
    const bank = (await cell.bank.reconciliations(tenant, book, bankId)).find((r) => r.periodEnd === periodEnd && r.status === "certified");
    assert.ok(bank);
    const bankResult = await cell.bank.verifyCertification(tenant, book, bank.reconciliationId);
    assert.ok(bankResult.snapshotVerified && bankResult.figuresUnchanged && bankResult.now.difference === "0");
    audited.push({ periodFrom, periodEnd, closeId: close.closeId, bankReconciliationId: bank.reconciliationId, reproduced: true });
    log(`${periodEnd}: fiscal close reproduced and bank reconciled to zero`);
    periodFrom = addDays(periodEnd, 1);
  }
  return audited;
}

async function groupReports(cell: Cell, o: Options, commit: Commit) {
  const { tenant, child, from, to } = o;
  const groupId = "aster", groupBook = "group";
  const service = cell.consolidation;
  const group = await service.group(tenant, groupId);
  assert.ok(group.exists && group.bookId === groupBook);
  const link = (await service.links.list(child)).find((entry) => entry.groupTenant === tenant &&
    entry.groupId === groupId && entry.entityId === "aster-field" && entry.status === "active");
  assert.ok(link, "The original linked Aster subsidiary must be active.");
  const snapshot = async (workspace: string, date: string, refresh: boolean) => {
    const existing = await service.certifiedTb(workspace, book, date);
    const state = await cell.gl.state(workspace, book);
    const snap = !existing || (refresh && existing.seq !== state.seq)
      ? await cell.reporting.certify(workspace, book, "trial-balance", { asOf: date }, owner, { freshness: "wait", timeoutMs: 90_000 })
      : existing;
    assert.ok((await cell.reporting.reproduceSnapshot(workspace, snap.snapshotId)).matches, `${workspace} ${date}: trial-balance reproduction`);
    return snap;
  };
  const combined = async (periodEnd: string, snapshots: { sourceId: string; snapshot: Awaited<ReturnType<typeof snapshot>> }[]) => {
    const inputs = snapshots.map(({ sourceId, snapshot }) => ({
      kind: "entity" as const, sourceId, snapshotId: snapshot.snapshotId, snapshotHash: snapshot.contentHash, periodEnd,
      balances: snapshot.statement.rows.map((row) => {
        assert.ok(row.accountId);
        return { accountId: row.accountId, amountPaise: (BigInt(row.amount) * (row.section === "Dr" ? 1n : -1n)).toString() };
      }),
    }));
    const stepId = stableId("aster-history-combined", `${tenant}/${periodEnd}/${inputs.map((input) => input.snapshotId).join("/")}`);
    const { step } = await service.recordReportingStep(tenant, owner, { stepId, groupId, periodEnd, inputs });
    assert.equal(step.output.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n), 0n);
    assert.ok((await service.reportingStep(tenant, stepId))?.verified);
    return stepId;
  };

  const historical = [];
  for (const { end } of months(from, to).filter((month) => month.end.endsWith("-03-31"))) {
    const official = (await cell.periodClose.closes(tenant, book)).find((record) => record.periodEnd === end && record.status === "certified");
    assert.ok(official, `Complete the local fiscal close for ${end} first.`);
    historical.push({ periodEnd: end, stepId: await combined(end, [{ sourceId: "aster-systems", snapshot: await snapshot(tenant, end, false) }]) });
  }

  const versions = [];
  for (const date of [...new Set([quarter.to, to])].sort()) {
    const [parent, sub] = await Promise.all([snapshot(tenant, date, true), snapshot(child, date, true)]);
    const published = await service.links.latestPack(tenant, "aster-field", date);
    const ref = published?.available ? published.pack.ref.snapshot as { snapshotId?: string } | undefined : undefined;
    if (ref?.snapshotId !== sub.snapshotId) await service.links.publish(child, owner, link.linkId, {
      bookId: book, periodEnd: date, icParties: { "ic-parent": "aster-systems" },
    });
    const calculation = await service.compute(tenant, group, date, { certifiedOnly: true });
    assert.deepEqual(calculation.missing, []);
    assert.deepEqual(calculation.result.problems, []);
    let records = (await service.closes(tenant, groupId)).filter((record) => record.period_end === date);
    const previous = records.at(-1);
    const previousBody = previous ? await service.close(tenant, previous.snapshot_id) : null;
    if (previousBody?.body.inputHash !== calculation.result.inputHash) {
      const active = (await service.runs(tenant, groupId)).find((run) => run.status === "active");
      if (!(active?.periodEnd === date && active.inputHash === calculation.result.inputHash))
        await commit(groupBook, "consolidate", { periodEnd: date });
      await commit(groupBook, "certify_group", { periodEnd: date });
      records = (await service.closes(tenant, groupId)).filter((record) => record.period_end === date);
    }
    assert.ok(records.length, `${date}: missing group close`);
    for (const item of records) {
      const reproduced = await service.reproduce(tenant, item.snapshot_id);
      assert.ok(reproduced.matches, `${date}: group close version ${item.version} did not reproduce`);
    }
    const stepId = await combined(date, [{ sourceId: "aster-systems", snapshot: parent }, { sourceId: "aster-field", snapshot: sub }]);
    versions.push({ periodEnd: date, versions: records.map((item) => item.version), snapshotId: records.at(-1)!.snapshot_id, stepId });
    log(`${date}: group close and every archived version reproduced`);
  }
  return { historical, versions };
}

export async function finishHistory(cell: Cell, o: Options) {
  const a = await approver(cell, o.tenant);
  try {
    const final = o.phase !== "reports" ? await yearEnds(cell, o, a.commit) : [];
    const group = o.phase !== "close" ? await groupReports(cell, o, a.commit) : undefined;
    console.log(JSON.stringify({ tenant: o.tenant, from: o.from, to: o.to, annualCloses: final, group }, null, 2));
  } finally { await a.revoke(); }
}
