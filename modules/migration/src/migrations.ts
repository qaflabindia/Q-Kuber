import { tenantRlsFor, type Migration } from "@kuber/eventstore";

/**
 * Query side of the migration module (FIN-MIG-01..03). The facts are in the sealed project stream
 * `<tenant>/migration/<projectId>`; these tables are written in the same transaction as those events.
 * Every table is tenant-scoped with row-level security. Anything that can name a person or carry
 * bank details is sealed with the tenant's key: source originals and parsed extracts, source names
 * in the mapping and provenance, decisions, comparisons. Amounts, dates, account ids and document
 * numbers stay readable for reconciliation.
 */
export const MIGRATION_MIGRATIONS: Migration[] = [{
  id: "migration-001",
  sql: `
CREATE SCHEMA IF NOT EXISTS migration;
CREATE TABLE migration.projects (
  tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, book_id TEXT NOT NULL,
  source_system TEXT NOT NULL CHECK (source_system IN ('tally','zoho','csv')), cutoff DATE NOT NULL, scope JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','live','closed')),
  -- which system is the book of record (authority switch, FIN-MIG-02): the source until the signed go-live
  book_of_record TEXT NOT NULL DEFAULT 'source' CHECK (book_of_record IN ('source','kuber')), go_live DATE,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, project_id));
CREATE UNIQUE INDEX projects_one_open ON migration.projects (tenant_id, book_id) WHERE status = 'open';
-- original: the uploaded text, sealed; extract: the parsed records (names, bank details), sealed.
CREATE TABLE migration.files (
  tenant_id TEXT NOT NULL, file_id TEXT NOT NULL, project_id TEXT NOT NULL, file_hash TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('source','delta','comparison')), as_of DATE, byte_length INT NOT NULL,
  counts JSONB NOT NULL, problems INT NOT NULL, name TEXT NOT NULL, original TEXT NOT NULL, extract TEXT NOT NULL,
  uploaded_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, file_id));
CREATE UNIQUE INDEX files_once ON migration.files (tenant_id, project_id, file_hash, purpose);
-- source_idx: keyed index of the source ledger id; detail: sealed source name, group, nature, suggestion.
CREATE TABLE migration.mappings (
  tenant_id TEXT NOT NULL, project_id TEXT NOT NULL, source_idx TEXT NOT NULL, detail TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('suggested','approved')), account_id TEXT, party_id TEXT, new_account JSONB,
  suggested_account_id TEXT, score NUMERIC(4,2), approved_by TEXT, approved_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, project_id, source_idx));
CREATE TABLE migration.loads (
  tenant_id TEXT NOT NULL, load_id TEXT NOT NULL, project_id TEXT NOT NULL, book_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rehearsal','target')), seq INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','voided')), journal_ids JSONB NOT NULL, content_hash TEXT NOT NULL, reconciled BOOLEAN NOT NULL,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  void_method TEXT CHECK (void_method IN ('discard_book','reversing_entries')), voided_by TEXT, voided_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, load_id));
CREATE UNIQUE INDEX loads_one_target ON migration.loads (tenant_id, book_id) WHERE status = 'active' AND kind = 'target';
CREATE UNIQUE INDEX loads_seq ON migration.loads (tenant_id, project_id, seq);
-- Rehearsal books: load-only (FIN-MIG-03): no operation with an effect outside Q-Kuber runs in them.
CREATE TABLE migration.rehearsal_books (
  tenant_id TEXT NOT NULL, book_id TEXT NOT NULL, project_id TEXT NOT NULL, load_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','discarded')), PRIMARY KEY (tenant_id, book_id));
-- Provenance of every loaded record: source system, file hash, source id (sealed; source_idx keyed), row.
CREATE TABLE migration.records (
  tenant_id TEXT NOT NULL, record_id TEXT NOT NULL, project_id TEXT NOT NULL, load_id TEXT NOT NULL, book_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('account','party','opening_line','open_item','voucher','schedule')),
  target_id TEXT NOT NULL, source_system TEXT NOT NULL, file_hash TEXT NOT NULL, source_row INT NOT NULL,
  source_idx TEXT NOT NULL, source TEXT NOT NULL, content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','voided')), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, record_id));
CREATE UNIQUE INDEX records_once ON migration.records (tenant_id, load_id, kind, source_idx, target_id);
CREATE INDEX records_load ON migration.records (tenant_id, load_id, kind);
-- The migrated subledger: open receivables and payables at the cut-off. Never posted to the GL.
CREATE TABLE migration.open_items (
  tenant_id TEXT NOT NULL, item_id TEXT NOT NULL, project_id TEXT NOT NULL, load_id TEXT NOT NULL, book_id TEXT NOT NULL,
  party_id TEXT NOT NULL, account_id TEXT NOT NULL, doc_no TEXT NOT NULL, doc_date DATE NOT NULL, due_date DATE,
  amount_paise NUMERIC(22,0) NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('receivable','payable')), on_account BOOLEAN NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','voided')), PRIMARY KEY (tenant_id, item_id));
CREATE INDEX open_items_load ON migration.open_items (tenant_id, load_id, status);
-- Documents and payments the source system already issued outside (FIN-MIG-03): Q-Kuber records them
-- and never issues them again.
CREATE TABLE migration.external_documents (
  tenant_id TEXT NOT NULL, source_system TEXT NOT NULL, doc_kind TEXT NOT NULL CHECK (doc_kind IN ('invoice','bill','payment','receipt')),
  doc_no TEXT NOT NULL, project_id TEXT NOT NULL, doc_date DATE NOT NULL, amount_paise NUMERIC(22,0) NOT NULL, source_idx TEXT NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, source_system, doc_kind, doc_no));
CREATE TABLE migration.decisions (
  tenant_id TEXT NOT NULL, decision_id TEXT NOT NULL, project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('authority','fallback','golive')), detail TEXT NOT NULL,
  principal TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, decision_id));
CREATE TABLE migration.comparisons (
  tenant_id TEXT NOT NULL, comparison_id TEXT NOT NULL, project_id TEXT NOT NULL, load_id TEXT NOT NULL,
  period_from DATE NOT NULL, period_to DATE NOT NULL, content_hash TEXT NOT NULL, body TEXT NOT NULL, explanations TEXT NOT NULL,
  differences INT NOT NULL, open_differences INT NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, comparison_id));
` + tenantRlsFor("migration"),
}, {
  id: "migration-002-uploads",
  sql: `
-- Big files: the original is kept gzip-compressed (then sealed); an upload arrives in numbered parts and is spooled before it is read.
ALTER TABLE migration.files ADD COLUMN original_encoding TEXT NOT NULL DEFAULT 'plain' CHECK (original_encoding IN ('plain','gzip'));
CREATE TABLE migration.uploads (
  tenant_id TEXT NOT NULL, upload_id TEXT NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('source','delta','comparison')), as_of DATE,
  total_bytes BIGINT NOT NULL CHECK (total_bytes > 0), sha256 TEXT NOT NULL, part_size INT NOT NULL, parts JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('open','complete','aborted')), file_id TEXT, created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, upload_id));
DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuber_system_scope') THEN CREATE ROLE kuber_system_scope NOLOGIN; END IF;
  ALTER TABLE migration.uploads ENABLE ROW LEVEL SECURITY;
  ALTER TABLE migration.uploads FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON migration.uploads USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON migration.uploads TO kuber_system_scope USING (true) WITH CHECK (true);
END $$;`,
}, {
  id: "migration-003-connectors",
  sql: `
-- The Tally connector (CN3/CN4): a one-time pairing code, issued by a person who manages the project, is exchanged for a
-- connector keypair generated on the customer's PC. Only the public half is stored (raw Ed25519, 32 bytes); the name is sealed.
CREATE TABLE migration.connector_codes (
  tenant_id TEXT NOT NULL, code_hash TEXT NOT NULL, project_id TEXT NOT NULL, created_by TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code_hash));
CREATE TABLE migration.connectors (
  tenant_id TEXT NOT NULL, connector_id TEXT NOT NULL, project_id TEXT NOT NULL, public_key BYTEA NOT NULL, name TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ, revoked_by TEXT,
  status JSONB, status_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, connector_id));
DO $$
DECLARE t TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuber_system_scope') THEN CREATE ROLE kuber_system_scope NOLOGIN; END IF;
  FOREACH t IN ARRAY ARRAY['migration.connector_codes','migration.connectors'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = current_setting(''kuber.tenant'', true)) WITH CHECK (tenant_id = current_setting(''kuber.tenant'', true))', t);
    EXECUTE format('CREATE POLICY system_scope ON %s TO kuber_system_scope USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;`,
}, {
  id: "migration-004-settlements",
  sql: `
-- Payments, receipts and notes dated after the cut-off that name an opening bill (Tally "Agst Ref"): each reduces or closes that open item.
-- The item keeps its amount at the cut-off (the load reconciles to it); the change is kept here, signed like the item (receivable +, payable -).
CREATE TABLE migration.open_item_settlements (
  tenant_id TEXT NOT NULL, settlement_id TEXT NOT NULL, item_id TEXT NOT NULL, project_id TEXT NOT NULL, load_id TEXT NOT NULL,
  journal_id TEXT NOT NULL, applied_on DATE NOT NULL, amount_paise NUMERIC(22,0) NOT NULL, doc_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('applied','voided')), PRIMARY KEY (tenant_id, settlement_id));
CREATE INDEX open_item_settlements_item ON migration.open_item_settlements (tenant_id, item_id, status);
DO $$
DECLARE t TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kuber_system_scope') THEN CREATE ROLE kuber_system_scope NOLOGIN; END IF;
  FOREACH t IN ARRAY ARRAY['migration.open_item_settlements'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %s USING (tenant_id = current_setting(''kuber.tenant'', true)) WITH CHECK (tenant_id = current_setting(''kuber.tenant'', true))', t);
    EXECUTE format('CREATE POLICY system_scope ON %s TO kuber_system_scope USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;`,
}, {
  id: "migration-005-ca-decisions",
  sql: `
-- The designated chartered accountant and their co-signature are decisions of the project, kept like the others.
DO $$ DECLARE c TEXT;
BEGIN
  SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'migration.decisions'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%kind%';
  IF c IS NOT NULL THEN EXECUTE format('ALTER TABLE migration.decisions DROP CONSTRAINT %I', c); END IF;
END $$;
ALTER TABLE migration.decisions ADD CONSTRAINT decisions_kind_check CHECK (kind IN ('authority','fallback','golive','ca_designation','ca_cosign'));`,
}];

/** Retention (apps/core keys-admin): every migration table is purged on crypto-shred; history is in the sealed stream. */
export const MIGRATION_TABLES = ["migration.projects", "migration.files", "migration.mappings", "migration.loads", "migration.rehearsal_books", "migration.records",
  "migration.open_items", "migration.external_documents", "migration.decisions", "migration.comparisons", "migration.uploads", "migration.connector_codes", "migration.connectors", "migration.open_item_settlements"] as const;
export const connectorNameCtx = (connectorId: string) => `migration.connectors.name|${connectorId}`;

export const fileOriginalCtx = (fileId: string) => `migration.files.original|${fileId}`;
export const fileExtractCtx = (fileId: string) => `migration.files.extract|${fileId}`;
export const fileNameCtx = (fileId: string) => `migration.files.name|${fileId}`;
export const mappingDetailCtx = (projectId: string, sourceIdx: string) => `migration.mappings.detail|${projectId}|${sourceIdx}`;
export const recordSourceCtx = (recordId: string) => `migration.records.source|${recordId}`;
export const decisionDetailCtx = (decisionId: string) => `migration.decisions.detail|${decisionId}`;
export const comparisonBodyCtx = (comparisonId: string) => `migration.comparisons.body|${comparisonId}`;
export const comparisonExplanationsCtx = (comparisonId: string) => `migration.comparisons.explanations|${comparisonId}`;