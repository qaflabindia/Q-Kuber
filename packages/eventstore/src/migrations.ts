import { KEYS_MIGRATION_SQL } from "@kuber/crypto";
/** Event store schema. Each module contributes its own migrations in its own schema. */
export interface Migration { id: string; sql: string }

/** NOLOGIN role whose members see every tenant's rows (relay, catch-up reads, key maintenance). */
export const SYSTEM_SCOPE_ROLE = "kuber_system_scope";

const TENANT_CHECK = "tenant_id = current_setting('kuber.tenant', true)";

/**
 * Rewrites every policy that still grants system scope by session setting into the role-scoped
 * form, in whichever schemas exist. Idempotent; module migrations applied before es-003 are covered.
 */
export const ROLE_SCOPED_POLICIES_SQL = `
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT schemaname, tablename, policyname FROM pg_policies WHERE qual LIKE '%kuber.role%' LOOP
    EXECUTE format($f$ALTER POLICY %I ON %I.%I USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK})$f$,
                   p.policyname, p.schemaname, p.tablename);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = p.schemaname AND tablename = p.tablename AND policyname = 'system_scope') THEN
      EXECUTE format('CREATE POLICY system_scope ON %I.%I TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true)', p.schemaname, p.tablename);
    END IF;
  END LOOP;
END $$;`;

export const EVENTSTORE_MIGRATIONS: Migration[] = [
  {
    id: "es-001-events",
    sql: `
CREATE SCHEMA IF NOT EXISTS es;

CREATE TABLE es.events (
  global_position BIGSERIAL PRIMARY KEY,
  event_id        UUID NOT NULL UNIQUE,
  tenant_id       TEXT NOT NULL,
  stream_id       TEXT NOT NULL,
  stream_version  INTEGER NOT NULL CHECK (stream_version > 0),
  type            TEXT NOT NULL,
  schema_version  INTEGER NOT NULL,
  module          TEXT NOT NULL,
  data            JSONB NOT NULL,
  meta            JSONB NOT NULL,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (stream_id, stream_version)
);
CREATE INDEX events_tenant_stream ON es.events (tenant_id, stream_id, stream_version);
CREATE INDEX events_type ON es.events (type, global_position);

CREATE TABLE es.outbox (
  id              BIGSERIAL PRIMARY KEY,
  global_position BIGINT NOT NULL REFERENCES es.events(global_position),
  tenant_id       TEXT NOT NULL,
  subject         TEXT NOT NULL,
  envelope        JSONB NOT NULL,
  published_at    TIMESTAMPTZ
);
CREATE INDEX outbox_pending ON es.outbox (id) WHERE published_at IS NULL;

CREATE TABLE es.inbox (
  consumer     TEXT NOT NULL,
  event_id     UUID NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE es.snapshots (
  stream_id      TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  stream_version INTEGER NOT NULL,
  state          JSONB NOT NULL,
  taken_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Events are facts: no updates, no deletes.
CREATE FUNCTION es.reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'es.events is append-only'; END $$;
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON es.events
  FOR EACH ROW EXECUTE FUNCTION es.reject_change();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON es.events
  FOR EACH STATEMENT EXECUTE FUNCTION es.reject_change();

-- Tenant isolation inside a cell: a session sees only its tenant unless it runs as the system.
ALTER TABLE es.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.events FORCE ROW LEVEL SECURITY;
CREATE POLICY events_tenant ON es.events
  USING (current_setting('kuber.role', true) = 'system' OR tenant_id = current_setting('kuber.tenant', true))
  WITH CHECK (current_setting('kuber.role', true) = 'system' OR tenant_id = current_setting('kuber.tenant', true));
ALTER TABLE es.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_tenant ON es.outbox
  USING (current_setting('kuber.role', true) = 'system' OR tenant_id = current_setting('kuber.tenant', true))
  WITH CHECK (current_setting('kuber.role', true) = 'system' OR tenant_id = current_setting('kuber.tenant', true));
`,
  },
  {
    id: "es-002-sealed-events",
    // Payloads are stored sealed ({"$c": token}); digest/link form a per-stream hash chain over
    // salted plaintext digests that stays verifiable without keys (after re-encryption or shredding).
    sql: `
ALTER TABLE es.events ADD COLUMN digest TEXT;
ALTER TABLE es.events ADD COLUMN link TEXT;

-- Events stay facts: never deleted, never changed in meaning. The only permitted update is a
-- maintenance reseal (legacy encryption, key rotation) run by the owner role with
-- kuber.maintenance = 'reseal': it may replace the ciphertext, set a missing digest and rebuild
-- links, and nothing else. The application role has no UPDATE privilege at all.
CREATE FUNCTION es.guard_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('kuber.maintenance', true) = 'reseal'
     AND NEW.global_position = OLD.global_position AND NEW.event_id = OLD.event_id
     AND NEW.tenant_id = OLD.tenant_id AND NEW.stream_id = OLD.stream_id AND NEW.stream_version = OLD.stream_version
     AND NEW.type = OLD.type AND NEW.schema_version = OLD.schema_version AND NEW.module = OLD.module
     AND NEW.meta = OLD.meta AND NEW.recorded_at IS NOT DISTINCT FROM OLD.recorded_at
     AND (OLD.digest IS NULL OR NEW.digest = OLD.digest) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'es.events is append-only';
END $$;
DROP TRIGGER events_append_only ON es.events;
CREATE TRIGGER events_append_only BEFORE UPDATE OR DELETE ON es.events
  FOR EACH ROW EXECUTE FUNCTION es.guard_change();
` + KEYS_MIGRATION_SQL + tenantRlsFor("keys"),
  },
  {
    id: "es-003-system-scope-role",
    // System scope used to be a session setting (kuber.role = 'system') that any connection could
    // set, so the application role could read every tenant. It is now membership of a database
    // role: tenant policies check only kuber.tenant, and a second policy, granted to
    // kuber_system_scope, opens every row. The tenant request role is never a member. The owner
    // running migrations becomes one so key maintenance keeps working without superuser.
    sql: `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SYSTEM_SCOPE_ROLE}') THEN CREATE ROLE ${SYSTEM_SCOPE_ROLE} NOLOGIN; END IF;
END $$;
GRANT ${SYSTEM_SCOPE_ROLE} TO CURRENT_USER;
` + ROLE_SCOPED_POLICIES_SQL,
  },
  {
    id: "es-004-command-results",
    // Idempotent commands (F04): a client-chosen command id, scoped to the tenant and the action,
    // with a keyed hash of the request and the outcome. Written in the same transaction as the
    // financial effect, so "recorded" and "applied" cannot disagree.
    sql: `
CREATE TABLE es.commands (
  tenant_id    TEXT NOT NULL,
  scope        TEXT NOT NULL,
  command_id   TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result       JSONB NOT NULL,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, command_id)
);
ALTER TABLE es.commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.commands FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.commands USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.commands TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);
`,
  },
  {
    id: "es-scale-001-snapshots",
    // Aggregate snapshots (F10): sealed state plus the schema that wrote it, so a code change makes
    // old rows a miss instead of a misread. Tenant rows like every other table: RLS on.
    sql: `
ALTER TABLE es.snapshots ADD COLUMN IF NOT EXISTS schema TEXT;
CREATE INDEX IF NOT EXISTS snapshots_tenant ON es.snapshots (tenant_id);
ALTER TABLE es.snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.snapshots USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.snapshots TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);
`,
  },
  {
    id: "es-scale-002-verify-checkpoints",
    // Verified chain positions: every event of the stream up to stream_version was checked (link
    // chain, digests) and the stored link there was `link`. Balance checks verify only what follows
    // (and that the link at the checkpoint is unchanged); a full verification re-checks all history.
    // Written by the owner (keys verify) or the system role only: the application role may read them
    // (see appGrants), so a request path cannot vouch for history it did not check.
    sql: `
CREATE TABLE es.verify_checkpoints (
  stream_id      TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  stream_version INTEGER NOT NULL CHECK (stream_version > 0),
  link           TEXT NOT NULL,
  verified_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_by    TEXT NOT NULL DEFAULT current_user
);
CREATE INDEX verify_checkpoints_tenant ON es.verify_checkpoints (tenant_id);
ALTER TABLE es.verify_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.verify_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.verify_checkpoints USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.verify_checkpoints TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);
`,
  },
  {
    id: "es-008-signed-checkpoints",
    sql: `ALTER TABLE es.verify_checkpoints
      ADD COLUMN IF NOT EXISTS signature TEXT,
      ADD COLUMN IF NOT EXISTS signing_key_id TEXT;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'es.verify_checkpoints'::regclass AND conname = 'signed_checkpoint_pair') THEN
        ALTER TABLE es.verify_checkpoints ADD CONSTRAINT signed_checkpoint_pair CHECK ((signature IS NULL) = (signing_key_id IS NULL));
      END IF;
    END $$;`,
  },
  {
    // INT-ANCHOR-01: chain heads anchored outside the database. A batch is a Merkle root over the
    // (stream, version, link) heads that moved since the tenant's previous batch; each batch names
    // the previous root, so the batches form a per-tenant chain that the distributed ledger enforces.
    id: "es-009-ledger-anchors",
    sql: `
CREATE TABLE es.anchor_batches (
  tenant_id   TEXT NOT NULL,
  seq         INTEGER NOT NULL CHECK (seq > 0),
  root        TEXT NOT NULL CHECK (root ~ '^[0-9a-f]{64}$'),
  prev_root   TEXT NOT NULL CHECK (prev_root ~ '^[0-9a-f]{64}$'),
  leaf_count  INTEGER NOT NULL CHECK (leaf_count > 0),
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'anchored')),
  provider    TEXT,
  tx_id       TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  anchored_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, seq),
  CHECK ((state = 'anchored') = (tx_id IS NOT NULL))
);
CREATE INDEX anchor_batches_pending ON es.anchor_batches (tenant_id, seq) WHERE state = 'pending';
CREATE TABLE es.anchor_leaves (
  tenant_id      TEXT NOT NULL,
  seq            INTEGER NOT NULL,
  leaf_index     INTEGER NOT NULL CHECK (leaf_index >= 0),
  stream_id      TEXT NOT NULL,
  stream_version INTEGER NOT NULL CHECK (stream_version > 0),
  link           TEXT NOT NULL CHECK (link ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, seq, leaf_index),
  UNIQUE (stream_id, stream_version),
  FOREIGN KEY (tenant_id, seq) REFERENCES es.anchor_batches (tenant_id, seq)
);
CREATE INDEX anchor_leaves_stream ON es.anchor_leaves (stream_id, stream_version DESC);
ALTER TABLE es.anchor_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.anchor_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.anchor_batches USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.anchor_batches TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);
ALTER TABLE es.anchor_leaves ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.anchor_leaves FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.anchor_leaves USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.anchor_leaves TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);`,
  },
  {
    // INT-ANCHOR-01: when the ledger loses anchors (its volumes were wiped), the anchorer records the
    // batches again after checking them against the event store. The first transaction and the time
    // of each re-recording are kept, so the loss stays visible in the audit trail.
    id: "es-010-anchor-restores",
    sql: `
ALTER TABLE es.anchor_batches
  ADD COLUMN IF NOT EXISTS first_tx_id    TEXT,
  ADD COLUMN IF NOT EXISTS reanchored_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reanchor_count INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    // Design 16.9: operator checks that run outside the core (chain and digest verification, signature
    // re-verification, the nightly backup) leave their last outcome here, so /metrics can alert on a failure
    // or on a check that has stopped running. Cell-wide, no tenant column: written only by the owner.
    id: "es-011-check-status",
    sql: `
CREATE TABLE IF NOT EXISTS es.check_status (
  check_name     TEXT PRIMARY KEY CHECK (check_name ~ '^[a-z][a-z0-9-]{0,39}$'),
  last_ok_at     TIMESTAMPTZ,
  last_failed_at TIMESTAMPTZ,
  last_detail    TEXT NOT NULL DEFAULT '' CHECK (length(last_detail) <= 500),
  updated_by     TEXT NOT NULL DEFAULT current_user
);`,
  },
  {
    // GASTI (the LENS agentic trust layer): one agent trust receipt per event, recorded on the distributed
    // ledger by the system connection. A receipt is written once; only its ledger outcome may be filled in
    // while it is pending, and an anchored receipt is frozen. Receipts of one task form the chain the
    // ledger enforces (parent_hash = the previous receipt's hash). Agent identities (Veramo did:key) keep
    // their seed sealed under the tenant's data key; an identity is never changed or removed.
    id: "es-012-gasti-receipts",
    sql: `
CREATE TABLE es.gasti_receipts (
  ord             BIGSERIAL UNIQUE,
  receipt_id      TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  task_id         TEXT NOT NULL,
  seq             INTEGER NOT NULL CHECK (seq > 0),
  global_position BIGINT NOT NULL UNIQUE,
  event_type      TEXT NOT NULL,
  receipt_type    TEXT NOT NULL,
  args            JSONB NOT NULL CHECK (jsonb_typeof(args) = 'array' AND jsonb_array_length(args) = 23),
  receipt_hash    TEXT NOT NULL CHECK (receipt_hash ~ '^[0-9a-f]{64}$'),
  parent_hash     TEXT NOT NULL CHECK (parent_hash = '' OR parent_hash ~ '^[0-9a-f]{64}$'),
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'anchored')),
  tx_id           TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  anchored_at     TIMESTAMPTZ,
  UNIQUE (task_id, seq),
  CHECK ((state = 'anchored') = (tx_id IS NOT NULL))
);
CREATE INDEX gasti_receipts_pending ON es.gasti_receipts (ord) WHERE state = 'pending';
CREATE INDEX gasti_receipts_tenant_task ON es.gasti_receipts (tenant_id, task_id, seq);
CREATE FUNCTION es.gasti_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.state = 'pending'
     AND NEW.ord = OLD.ord AND NEW.receipt_id = OLD.receipt_id AND NEW.tenant_id = OLD.tenant_id AND NEW.task_id = OLD.task_id
     AND NEW.seq = OLD.seq AND NEW.global_position = OLD.global_position AND NEW.event_type = OLD.event_type
     AND NEW.receipt_type = OLD.receipt_type AND NEW.args = OLD.args AND NEW.receipt_hash = OLD.receipt_hash
     AND NEW.parent_hash = OLD.parent_hash AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'es.gasti_receipts is append-only: a receipt is never changed after it reaches the ledger';
END $$;
CREATE TRIGGER gasti_receipts_append_only BEFORE UPDATE OR DELETE ON es.gasti_receipts
  FOR EACH ROW EXECUTE FUNCTION es.gasti_guard();
CREATE TRIGGER gasti_receipts_no_truncate BEFORE TRUNCATE ON es.gasti_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION es.reject_change();

CREATE TABLE es.gasti_cursor (
  id       SMALLINT PRIMARY KEY CHECK (id = 1),
  position BIGINT NOT NULL CHECK (position >= 0),
  started  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE es.gasti_identities (
  tenant_id  TEXT NOT NULL,
  subject    TEXT NOT NULL,
  did        TEXT NOT NULL CHECK (did LIKE 'did:key:z%'),
  seed       JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, subject),
  UNIQUE (did)
);
CREATE TRIGGER gasti_identities_append_only BEFORE UPDATE OR DELETE ON es.gasti_identities
  FOR EACH ROW EXECUTE FUNCTION es.reject_change();
CREATE TRIGGER gasti_identities_no_truncate BEFORE TRUNCATE ON es.gasti_identities
  FOR EACH STATEMENT EXECUTE FUNCTION es.reject_change();

ALTER TABLE es.gasti_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.gasti_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.gasti_receipts USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.gasti_receipts TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);
ALTER TABLE es.gasti_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE es.gasti_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON es.gasti_identities USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK});
CREATE POLICY system_scope ON es.gasti_identities TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true);

-- The core's GASTI watchdog records its outcome through this function alone: it can write the "gasti" check
-- and nothing else in es.check_status (the other checks stay the operator tools').
CREATE FUNCTION es.record_gasti_check(ok BOOLEAN, detail TEXT) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, es AS $$
  INSERT INTO es.check_status (check_name, last_ok_at, last_failed_at, last_detail, updated_by)
  VALUES ('gasti', CASE WHEN ok THEN clock_timestamp() END, CASE WHEN NOT ok THEN clock_timestamp() END, left(coalesce(detail, ''), 500), session_user)
  ON CONFLICT (check_name) DO UPDATE SET last_detail = EXCLUDED.last_detail, updated_by = EXCLUDED.updated_by,
    last_ok_at = COALESCE(EXCLUDED.last_ok_at, es.check_status.last_ok_at),
    last_failed_at = COALESCE(EXCLUDED.last_failed_at, es.check_status.last_failed_at);
$$;
REVOKE ALL ON FUNCTION es.record_gasti_check(BOOLEAN, TEXT) FROM PUBLIC;`,
  },
];

/**
 * SQL that enables tenant row-level security on every table in a module schema (defence in depth).
 * Module migrations applied before es-003 created the old setting-based policies; es-003 and
 * ROLE_SCOPED_POLICIES_SQL rewrite those.
 */
export function tenantRlsFor(schema: string): string {
  return `
DO $$
DECLARE t record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SYSTEM_SCOPE_ROLE}') THEN CREATE ROLE ${SYSTEM_SCOPE_ROLE} NOLOGIN; END IF;
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' LOOP
    EXECUTE format('ALTER TABLE ${schema}.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('ALTER TABLE ${schema}.%I FORCE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON ${schema}.%I USING (${TENANT_CHECK}) WITH CHECK (${TENANT_CHECK})$p$, t.tablename);
    EXECUTE format($p$CREATE POLICY system_scope ON ${schema}.%I TO ${SYSTEM_SCOPE_ROLE} USING (true) WITH CHECK (true)$p$, t.tablename);
  END LOOP;
END $$;`;
}

/**
 * Grants for the application role. The application must connect as a role that is neither a
 * superuser nor BYPASSRLS, or row-level security does not apply. Migrations run as the owner.
 */
export const appGrants = (role: string, schemas: string[]) => schemas.map((s) => `
GRANT USAGE ON SCHEMA ${s} TO ${role};
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${s} TO ${role};
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${role};`).join("\n") + `
REVOKE UPDATE ON es.events FROM ${role};
-- Verification checkpoints vouch for history: readable, written only by the owner or the system role.
REVOKE INSERT, UPDATE ON es.verify_checkpoints FROM ${role};
-- Ledger anchors vouch for history the same way: tenant requests may read their proofs, never write them.
REVOKE INSERT, UPDATE ON es.anchor_batches, es.anchor_leaves FROM ${role};
-- GASTI receipts vouch for every event: tenant requests may read them, never write them. The receipt cursor
-- and the agents' signing identities belong to the system connection alone.
REVOKE INSERT, UPDATE, DELETE ON es.gasti_receipts FROM ${role};
REVOKE ALL ON es.gasti_cursor, es.gasti_identities FROM ${role};
-- Check outcomes are written by operator tools on the owner connection; the core only reads them for /metrics.
REVOKE INSERT, UPDATE ON es.check_status FROM ${role};
-- Key records: the application may create a tenant's first keys and read them; rotation,
-- re-wrapping and shredding are operator actions that run with the owner role.
REVOKE UPDATE ON keys.tenant_keys FROM ${role};
REVOKE INSERT, UPDATE ON keys.shredded FROM ${role};
-- The migration ledger is written only by the owner (the one-shot migrate step); runtime roles
-- read it to check that every migration is applied (F14).
REVOKE ALL ON public.schema_migrations FROM ${role};
GRANT SELECT ON public.schema_migrations TO ${role};`;

/**
 * The system role: the same privileges as the application role (no event updates, no key
 * rotation), plus membership of kuber_system_scope so it sees every tenant. Used only by the
 * outbox relay and system reads, never to serve a tenant request.
 */
export const systemGrants = (role: string, schemas: string[]) => appGrants(role, schemas) + `
GRANT INSERT, UPDATE ON es.verify_checkpoints TO ${role};
GRANT INSERT, UPDATE ON es.anchor_batches, es.anchor_leaves TO ${role};
GRANT INSERT, UPDATE ON es.gasti_receipts TO ${role};
GRANT SELECT, INSERT, UPDATE ON es.gasti_cursor TO ${role};
GRANT SELECT, INSERT ON es.gasti_identities TO ${role};
GRANT EXECUTE ON FUNCTION es.record_gasti_check(BOOLEAN, TEXT) TO ${role};
GRANT ${SYSTEM_SCOPE_ROLE} TO ${role};`;
