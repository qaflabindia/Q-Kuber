/** Read-only verification and credential-free audit export for a seeded demo group. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonical, isIsoDate, sha256, type EventData } from "@kuber/contracts";
import { LocalFileKms } from "@kuber/crypto";
import { Cell } from "../apps/core/src/cell.ts";
import { Conversations } from "../apps/core/src/agent/conversations.ts";
import type { seedDemoReview } from "./demo-review.ts";

type Source = {
  from: string; to: string; tenants: { parent: string; subsidiary: string }; books: { company: string; consolidated: string };
  group: string; snapshots: { parent: string; subsidiary: string }; pack: { packId: string; packHash: string };
  groupClose: { snapshot_id: string };
  approvalProfile?: "demo-webauthn";
  review?: Awaited<ReturnType<typeof seedDemoReview>>;
  risks: { id: string; journalId?: string; evidenceId?: string; planId?: string }[];
};

const source = JSON.parse(readFileSync(0, "utf8")) as Source;
const { from, to, tenants, books } = source;
assert.ok(isIsoDate(from) && isIsoDate(to) && from <= to, "Invalid seed report dates");
const id = /^demo-aster-([0-9a-f]{12})$/.exec(tenants.parent)?.[1];
assert.ok(id && tenants.subsidiary === `demo-aster-field-${id}`, "Only paired Aster demo workspaces can be exported");
const env = (key: string) => {
  const value = process.env[key];
  assert.ok(value, `Missing ${key}`);
  return value;
};

const cell = await Cell.start({
  databaseUrl: env("DATABASE_URL"), systemDatabaseUrl: env("SYSTEM_DATABASE_URL"), cellId: env("CELL_ID"),
  kms: LocalFileKms.load(env("KUBER_MASTER_KEY_FILE")), policyDir: env("POLICY_DIR"), clock: () => to,
});
const owner = "superuser:maya";
const problems: string[] = [];
const check = (ok: boolean, message: string) => { if (!ok) problems.push(message); };

try {
  const tenantReports = [];
  for (const [entity, tenant] of Object.entries(tenants) as [keyof Source["tenants"], string][]) {
    const storage = await cell.store.verifyStorage({ tenantId: tenant, deep: true, record: false });
    for (const problem of storage.problems) problems.push(`${tenant}: ${problem}`);
    const commandSignatures = await cell.identity.verifySignatures(tenant);
    const signedDemo = source.approvalProfile === "demo-webauthn";
    check(commandSignatures.failures.length === 0, `${tenant}: invalid command signatures`);
    if (signedDemo) {
      check(commandSignatures.checked > 0 && !commandSignatures.devStepUps.length && !commandSignatures.unsignedPeriodOps.length,
        `${tenant}: missing passkey evidence for period operations or development confirmation present`);
    }
    const metadata = await cell.store.tenantTx(tenant, (sql) => sql<{
      event_id: string; stream_id: string; stream_version: number; type: string; recorded_at: Date; principal: string;
      occurred_at: string; command_id: string | null; correlation_id: string; causation_id: string | null; link: string;
    }[]>`
      SELECT event_id, stream_id, stream_version, type, recorded_at, meta->>'principal' AS principal,
        meta->>'occurredAt' AS occurred_at, meta->>'commandId' AS command_id, meta->>'correlationId' AS correlation_id,
        meta->>'causationId' AS causation_id, link
      FROM es.events WHERE tenant_id = ${tenant} ORDER BY global_position`);
    const [queue] = await cell.store.tenantTx(tenant, (sql) => sql<{ pending: number; dead: number }[]>`
      SELECT (SELECT count(*)::int FROM es.outbox WHERE tenant_id = ${tenant} AND published_at IS NULL) AS pending,
        (SELECT count(*)::int FROM es.dead_letters WHERE tenant_id = ${tenant} AND status = 'open') AS dead`);
    check(queue?.pending === 0 && queue?.dead === 0, `${tenant}: outbox is pending or has open dead letters`);
    const journalReviews = [];
    for (const book of entity === "parent" ? [books.company, books.consolidated] : [books.company]) {
      const events = await cell.store.readStream(tenant, `${tenant}/book/${book}`);
      const projected = await cell.store.tenantTx(tenant, (sql) => sql<{ journal_id: string; line_no: number; account_id: string; amount: string; party_id: string | null }[]>`
        SELECT journal_id, line_no, account_id, amount::text, party_id FROM reporting.lines
        WHERE tenant_id = ${tenant} AND book_id = ${book} AND txn_date BETWEEN ${from} AND ${to} ORDER BY line_no`);
      const linesByJournal = new Map<string, (typeof projected)[number][]>();
      for (const row of projected) {
        const lines = linesByJournal.get(row.journal_id) ?? [];
        lines.push(row);
        linesByJournal.set(row.journal_id, lines);
      }
      for (const event of events.filter((e) => e.type === "JournalPosted")) {
        const journal = event.data as EventData<"JournalPosted">;
        if (journal.txnDate < from || journal.txnDate > to) continue;
        const rows = linesByJournal.get(journal.journalId);
        const projectionMatches = JSON.stringify(rows?.map((r) => [r.account_id, r.amount, r.party_id]))
          === JSON.stringify(journal.lines.map((line) => [line.accountId, line.amount, line.partyId ?? null]));
        check(projectionMatches, `${tenant}/${book}/${journal.journalId}: reporting lines differ from source event`);
        linesByJournal.delete(journal.journalId);
        const net = journal.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n);
        check(net === 0n, `${journal.journalId}: journal does not balance`);
        const evidence = (await cell.evidence.find(tenant, journal.journalId))
          .find((item) => item.record.subject.id === journal.journalId &&
            item.record.cites.some((cite) => cite.eventId === event.eventId));
        check(!!evidence?.verified.recordHash && !!evidence?.verified.citations, `${journal.journalId}: missing or invalid evidence`);
        check(evidence?.verified.signature !== false, `${journal.journalId}: invalid stored approval signature`);
        const unsignedFixture = !event.meta.commandId && (journal.voucherType === "opening" ? "opening balance fixture"
          : journal.lines.some((line) => line.accountId === "SUSPENSE") ? "direct suspense fixture" : null);
        if (signedDemo) check(evidence?.verified.signature === true || !!unsignedFixture, `${journal.journalId}: missing required demo approval signature`);
        journalReviews.push({ book, businessDate: journal.txnDate, journalId: journal.journalId, sourceEventId: event.eventId,
          recordedAt: event.recordedAt, principal: event.meta.principal, commandId: event.meta.commandId,
          journalHash: journal.hash, narration: journal.narration, lines: journal.lines, projectionMatches, balanced: net === 0n,
          ...(unsignedFixture ? { unsignedFixture } : {}),
          evidence: evidence ? { id: evidence.evidenceId, hash: evidence.recordHash, verified: evidence.verified,
            citationEventIds: evidence.record.cites.map((cite) => cite.eventId), approval: {
              kind: evidence.record.approval.kind, by: evidence.record.approval.by, checker: evidence.record.approval.checker, sod: evidence.record.approval.sod,
            } } : null });
      }
      check(linesByJournal.size === 0, `${tenant}/${book}: reports contain rows without source journals in the date range`);
    }
    const certified = await cell.reporting.reproduceSnapshot(tenant, source.snapshots[entity]);
    check(certified.matches, `${tenant}: certified trial balance cannot be reproduced`);
    const devices = await cell.identity.devices(tenant);
    tenantReports.push({ tenant, role: entity, verifiedStorage: storage, commandSignatures, queue, events: metadata, devices, journals: journalReviews,
      summaries: { journals: journalReviews.length, projected: journalReviews.filter((j) => j.projectionMatches).length,
        evidenceVerified: journalReviews.filter((j) => j.evidence?.verified.recordHash && j.evidence.verified.citations).length,
        verifiedApprovalSignatures: journalReviews.filter((j) => j.evidence?.verified.signature === true).length,
        absentApprovalSignatures: journalReviews.filter((j) => j.evidence?.verified.signature === null).length },
      certifiedTrialBalance: { id: certified.snapshot.snapshotId, hash: certified.contentHash, reproduced: certified.matches } });
  }

  const consolidated = await cell.consolidation.reproduce(tenants.parent, source.groupClose.snapshot_id);
  const linked = await cell.consolidation.links.open(tenants.parent, source.pack.packId);
  check(consolidated.matches, "Group close cannot be reproduced");
  check(linked.available, "Linked subsidiary pack failed verification");

  const conversations = new Conversations(cell);
  const savedConversations = [];
  for (const review of source.review?.monthly ?? []) {
    const conversation = await conversations.get(tenants.parent, owner, review.conversationId);
    const context = await conversations.context(tenants.parent, books.company, owner, review.conversationId);
    check(conversation.items.length === 4 && context.manifest.summarisedTurns === 1, `${review.month}: missing conversation context`);
    for (const turn of conversation.items) {
      for (const planId of turn.refs.plans ?? []) {
        const plan = await cell.ops.get(tenants.parent, planId);
        check(plan.bookId === books.company && plan.status === "committed", `${planId}: chat references a missing or uncommitted same-book plan`);
      }
    }
    const [debtor] = await cell.store.tenantTx(tenants.parent, (sql) => sql<{ balance: string }[]>`
      SELECT coalesce(sum(amount), 0)::text AS balance FROM reporting.lines
      WHERE tenant_id = ${tenants.parent} AND book_id = ${books.company}
      AND txn_date <= ${review.through} AND account_id = 'DEBTORS' AND party_id <> 'ic-field'`);
    const creditRisk = review.risks.find((risk) => risk.id === "RISK-002");
    check(debtor?.balance === creditRisk?.exposurePaise, `${review.month}: risk exposure differs from third-party receivables`);
    const supplierRisk = review.risks.find((risk) => risk.id === "RISK-004");
    assert.ok(supplierRisk?.source.planId, "Supplier risk has no plan reference");
    const match = await cell.ops.get(tenants.parent, supplierRisk.source.planId);
    const matchData = match.data as { held: string; journalId: string | null };
    check(match.status === "committed" && matchData.held === supplierRisk.exposurePaise &&
      matchData.journalId === supplierRisk.source.journalId, `${review.month}: supplier risk differs from the matching plan`);
    await assert.rejects(conversations.get(tenants.parent, "controller:arjun", review.conversationId), { statusCode: 404 });
    savedConversations.push({ businessMonth: review.month, ...conversation, context: context.manifest });
  }
  for (const risk of source.risks) {
    if (risk.journalId)
      check(tenantReports[0]?.journals.some((journal) => journal.journalId === risk.journalId &&
        (!risk.evidenceId || journal.evidence?.id === risk.evidenceId)) ?? false, `${risk.id}: underlying journal/evidence missing`);
    if (risk.planId) check((await cell.ops.get(tenants.parent, risk.planId)).status === "committed", `${risk.id}: underlying plan missing`);
  }
  for (const entry of source.review?.mobileActivity ?? []) {
    const statement = await cell.reporting.trialBalance(tenants.parent, books.company, entry.effectiveAsOf, { freshness: "require" });
    check(entry.httpStatus === 200 && entry.rows === statement.rows.length &&
      entry.responseRowsHash === sha256(canonical(statement.rows.map((row) => ({ ...row, amount: row.amount.toString() })))) &&
      entry.totalDebitsPaise === statement.totals["Total debits"]!.toString() &&
      entry.totalCreditsPaise === statement.totals["Total credits"]!.toString(),
    `${entry.effectiveAsOf}: recorded mobile read differs from current canonical report`);
  }
  for (const event of source.review?.deviceLifecycle ?? []) {
    check(tenantReports[0]?.events.some((row) => row.event_id === event.eventId && row.type === event.type) ?? false, `${event.eventId}: device lifecycle event missing`);
  }

  console.log(JSON.stringify({
    schema: "kuber-demo-integrity/1", exportedAt: new Date().toISOString(), businessFrom: from, businessThrough: to, synthetic: true,
    provenance: {
      audit: "Core event metadata, verified evidence and live reporting rows from the Aster demo workspaces.",
      riskRegister: "Synthetic review entries backed by cited Core records; generated as an operator artifact.",
      chat: "Deterministic synthetic conversations persisted in the app. Business dates are included in the turns; server write times are actual execution times.",
      mobile: "Actual signed HTTPS API reads from a paired software simulator; lifecycle events from the Core. This export contains no iOS handset telemetry.",
    },
    problems, approvalProfile: source.approvalProfile ?? "legacy", tenantReports, riskRegister: source.risks,
    monthlyRiskReviews: source.review?.monthly ?? [], savedConversations,
    mobileActivity: source.review?.mobileActivity ?? [], mobileLifecycle: source.review?.deviceLifecycle ?? [],
    group: { id: source.group, snapshotId: source.groupClose.snapshot_id, reproduced: consolidated.matches,
      hash: consolidated.contentHash, linkedPackId: source.pack.packId, linkedPackVerified: linked.available },
  }, null, 2));
  if (problems.length) process.exitCode = 1;
} finally {
  await cell.close();
}
