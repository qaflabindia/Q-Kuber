import { tenantRlsFor, type Migration } from "@kuber/eventstore";

/**
 * Query side of the consolidation module. The facts are in sealed event streams (group register,
 * group closes, disputes, links); these tables are what the module reads and lists, written in the
 * same transaction as those events. Every table is tenant-scoped with row-level security.
 * Free text and figures are sealed with the tenant's key (`detail`, `body`, `note`, `name`).
 */
export const CONSOLIDATION_MIGRATIONS: Migration[] = [{
  id: "consolidation-001",
  sql: `
CREATE SCHEMA IF NOT EXISTS consolidation;
CREATE TABLE consolidation.groups (
  tenant_id TEXT NOT NULL, group_id TEXT NOT NULL, book_id TEXT NOT NULL, parent_entity_id TEXT NOT NULL,
  name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id));
CREATE UNIQUE INDEX groups_book ON consolidation.groups (tenant_id, book_id);
-- FIN-GRP-01: a party of entity_id's party master is the group entity counterparty_entity_id.
CREATE TABLE consolidation.ic_links (
  tenant_id TEXT NOT NULL, group_id TEXT NOT NULL, entity_id TEXT NOT NULL, party_id TEXT NOT NULL,
  counterparty_entity_id TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY (tenant_id, group_id, entity_id, party_id));
-- FIN-GRP-02: disputes need both sides' positions (bilateral resolution).
CREATE TABLE consolidation.disputes (
  tenant_id TEXT NOT NULL, dispute_id TEXT NOT NULL, group_id TEXT NOT NULL, item_key TEXT NOT NULL,
  sender_entity_id TEXT NOT NULL, receiver_entity_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','resolved')), agreed_paise NUMERIC(22,0),
  detail TEXT NOT NULL, opened_by TEXT NOT NULL, opened_at TIMESTAMPTZ NOT NULL DEFAULT now(), resolved_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, dispute_id));
CREATE UNIQUE INDEX disputes_one_open ON consolidation.disputes (tenant_id, group_id, item_key) WHERE status = 'open';
CREATE TABLE consolidation.dispute_positions (
  tenant_id TEXT NOT NULL, dispute_id TEXT NOT NULL, entity_id TEXT NOT NULL, principal TEXT NOT NULL,
  agreed_paise NUMERIC(22,0) NOT NULL, note TEXT NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, dispute_id, entity_id));
-- FIN-GRP-03: committed consolidation runs; the active run per group is the one the consolidation book holds.
CREATE TABLE consolidation.runs (
  tenant_id TEXT NOT NULL, run_id TEXT NOT NULL, group_id TEXT NOT NULL, period_end DATE NOT NULL, version INT NOT NULL,
  input_hash TEXT NOT NULL, register_version INT NOT NULL, plan_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','superseded')), journals JSONB NOT NULL, stock TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, run_id));
CREATE UNIQUE INDEX runs_version ON consolidation.runs (tenant_id, group_id, period_end, version);
-- FIN-GRP-04: certified group closes; a correction is a new version linked to the previous one.
CREATE TABLE consolidation.snapshots (
  tenant_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, group_id TEXT NOT NULL, period_end DATE NOT NULL, version INT NOT NULL,
  content_hash TEXT NOT NULL, previous_snapshot_id TEXT, run_id TEXT NOT NULL, body TEXT NOT NULL,
  taken_by TEXT NOT NULL, taken_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, snapshot_id));
CREATE UNIQUE INDEX snapshots_version ON consolidation.snapshots (tenant_id, group_id, period_end, version);
-- Linked tenants (design 6.4): the consent record, one row in each tenant.
CREATE TABLE consolidation.links (
  tenant_id TEXT NOT NULL, link_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('group','subsidiary')),
  group_tenant TEXT NOT NULL, subsidiary_tenant TEXT NOT NULL, group_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested','active','revoked')),
  requested_by TEXT NOT NULL, accepted_by TEXT, revoked_by TEXT, revoke_reason TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(), accepted_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, link_id));
-- Certified packs a linked subsidiary published to this (group) tenant. body: sealed with the group's
-- key, around a token sealed with a key derived from the subsidiary's keyring (unreadable once it is shredded).
CREATE TABLE consolidation.linked_packs (
  tenant_id TEXT NOT NULL, pack_id TEXT NOT NULL, link_id TEXT NOT NULL, entity_id TEXT NOT NULL, source_tenant TEXT NOT NULL,
  period_end DATE NOT NULL, pack_hash TEXT NOT NULL, prev_pack_hash TEXT NOT NULL, body TEXT NOT NULL,
  published_by TEXT NOT NULL, published_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, pack_id));
CREATE INDEX linked_packs_entity ON consolidation.linked_packs (tenant_id, entity_id, period_end, published_at DESC);
` + tenantRlsFor("consolidation"),
}, {
  // HO and branch accounting (design 6.5, FIN-GRP-01): the branch register and transfers between books of one legal entity.
  id: "consolidation-002",
  sql: `
CREATE TABLE consolidation.branches (
  tenant_id TEXT NOT NULL, branch_book_id TEXT NOT NULL, legal_entity_id TEXT NOT NULL, ho_book_id TEXT NOT NULL,
  name TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY (tenant_id, branch_book_id));
CREATE TABLE consolidation.book_gstins (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, legal_entity_id TEXT NOT NULL, gstin TEXT NOT NULL, plan_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, book_id));
CREATE TABLE consolidation.branch_transfers (
  tenant_id TEXT NOT NULL, transfer_id TEXT NOT NULL, legal_entity_id TEXT NOT NULL, from_book_id TEXT NOT NULL, to_book_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cash','charge','goods')), sent_on DATE NOT NULL,
  value_paise NUMERIC(22,0) NOT NULL, received_paise NUMERIC(22,0) NOT NULL DEFAULT 0, loading_paise NUMERIC(22,0) NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('in_transit','received')), invoice_no TEXT, detail TEXT NOT NULL,
  sender_journal_id TEXT NOT NULL, plan_id TEXT NOT NULL, PRIMARY KEY (tenant_id, transfer_id));
CREATE INDEX branch_transfers_to ON consolidation.branch_transfers (tenant_id, to_book_id, status);
CREATE UNIQUE INDEX branch_transfers_invoice ON consolidation.branch_transfers (tenant_id, from_book_id, invoice_no) WHERE invoice_no IS NOT NULL;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['branches', 'book_gstins', 'branch_transfers'] LOOP
    EXECUTE format('ALTER TABLE consolidation.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE consolidation.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON consolidation.%I USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true))$p$, t);
    EXECUTE format($p$CREATE POLICY system_scope ON consolidation.%I TO kuber_system_scope USING (true) WITH CHECK (true)$p$, t);
  END LOOP;
END $$;`,
}, {
  // Branch follow-ups: transfers between two branches routed by HO, and write-off of what never arrived.
  id: "consolidation-003",
  sql: `
ALTER TABLE consolidation.branch_transfers ADD COLUMN written_off_paise NUMERIC(22,0) NOT NULL DEFAULT 0;
ALTER TABLE consolidation.branch_transfers ADD COLUMN routed_plan_id TEXT;
ALTER TABLE consolidation.branch_transfers DROP CONSTRAINT branch_transfers_status_check;
ALTER TABLE consolidation.branch_transfers ADD CONSTRAINT branch_transfers_status_check CHECK (status IN ('in_transit','received','written_off'));`,
}, {
  // Reporting-only combined views: immutable logical steps, never source-ledger postings.
  id: "consolidation-004",
  sql: `
CREATE TABLE consolidation.reporting_steps (
  tenant_id TEXT NOT NULL, step_id TEXT NOT NULL, group_id TEXT NOT NULL, parent_group_id TEXT,
  period_end DATE NOT NULL, version INT NOT NULL, content_hash TEXT NOT NULL,
  previous_step_id TEXT, status TEXT NOT NULL CHECK (status IN ('active','superseded')),
  body TEXT NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, step_id));
CREATE UNIQUE INDEX reporting_steps_version ON consolidation.reporting_steps (tenant_id, group_id, period_end, version);
CREATE INDEX reporting_steps_group_period ON consolidation.reporting_steps (tenant_id, group_id, period_end, version DESC);
DO $$
BEGIN
  EXECUTE 'ALTER TABLE consolidation.reporting_steps ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE consolidation.reporting_steps FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY tenant_isolation ON consolidation.reporting_steps USING (tenant_id = current_setting(''kuber.tenant'', true)) WITH CHECK (tenant_id = current_setting(''kuber.tenant'', true))';
  EXECUTE 'CREATE POLICY system_scope ON consolidation.reporting_steps TO kuber_system_scope USING (true) WITH CHECK (true)';
END $$;`,
}];

/** Retention (apps/core keys-admin): every consolidation table is purged on crypto-shred; history is in sealed streams. */
export const CONSOLIDATION_TABLES = ["consolidation.groups", "consolidation.ic_links", "consolidation.disputes", "consolidation.dispute_positions",
  "consolidation.runs", "consolidation.snapshots", "consolidation.links", "consolidation.linked_packs",
  "consolidation.reporting_steps", "consolidation.branches", "consolidation.book_gstins", "consolidation.branch_transfers"] as const;

export const groupNameCtx = (groupId: string) => `consolidation.groups.name|${groupId}`;
export const disputeDetailCtx = (disputeId: string) => `consolidation.disputes.detail|${disputeId}`;
export const positionNoteCtx = (disputeId: string, entityId: string) => `consolidation.dispute_positions.note|${disputeId}|${entityId}`;
export const runStockCtx = (runId: string) => `consolidation.runs.stock|${runId}`;
export const groupSnapshotCtx = (snapshotId: string) => `consolidation.snapshots.body|${snapshotId}`;
export const reportingStepCtx = (stepId: string) => `consolidation.reporting_steps.body|${stepId}`;
export const linkedPackCtx = (packId: string) => `consolidation.linked_packs.body|${packId}`;
export const branchNameCtx = (branchBookId: string) => `consolidation.branches.name|${branchBookId}`;
export const branchTransferCtx = (transferId: string) => `consolidation.branch_transfers.detail|${transferId}`;
