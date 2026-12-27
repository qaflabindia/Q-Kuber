# Tenant workspace isolation

**Decision status:** contract and guarded provider/runtime seams implemented; physical deployment remains open
**Priority:** P0 / Core
**Owner:** unassigned — platform architecture and security

## Requirement

Each tenant must have a physically separate Kuber workspace created as part of the onboarding
request. Tenant accounting, evidence, credentials, projections and event history must not live in
shared business tables keyed only by `tenant_id`. A control-plane directory may contain minimal
routing and lifecycle metadata, but it must not contain tenant financial facts or source documents.

## Verified current state

The current repository uses one PostgreSQL database with one schema per module. Business tables
carry `tenant_id`; the application sets `kuber.tenant`; PostgreSQL row-level security and per-tenant
encryption provide defence in depth. Onboarding currently claims an empty workspace name in that
shared database; it does not provision a physical tenant workspace. This is a shared-table/RLS model,
not a separate workspace per tenant. The implementation is visible in `packages/eventstore`,
`tenantRlsFor(...)`, module migrations and the HLD in `docs/Kuber-Implementation-Design.md`.

This mismatch is a release blocker. Do not describe current RLS as satisfying the separate-workspace
requirement, and do not migrate or delete shared data until the target boundary and rollback plan
are approved.

The first contract slice is implemented in `packages/workspaces`: it validates opaque onboarding
identities, derives non-PII infrastructure names, produces a stable idempotency digest, checks
workspace access scope and enforces lifecycle transitions. The T01 orchestration boundary is now
implemented in `packages/workspaces/src/provisioner.ts`: retries serialize by digest, resources and
references are checked, failures roll back and ready workspaces produce short-lived access bindings.
The PostgreSQL control-plane registry adapter is available in
`packages/workspaces/src/postgres-registry.ts`; it stores routing metadata only and locks retries
transactionally. T01 now also exposes fail-closed provider composition plus workspace-bound volume,
database, credential, KMS and migration adapters in `packages/workspaces/src/infrastructure.ts`.
Template identity is checked at clone and migration boundaries. The workspace resolver in
`packages/workspaces/src/routing.ts` rejects cross-tenant hints, ambiguous environments, non-ready
workspaces and expired access bindings before access is issued. `WorkspaceConnectionRouter` verifies
returned handles, and `WorkspaceConnectionPool` bounds concurrent workspace handles, shares concurrent
opens, evicts idle leases and refuses stale database/credential bindings after rotation.
`postgresWorkspaceConnectionProvider` resolves only a control-plane credential reference, requires the
URL database name to match and enforces `sslmode=verify-full` by default. `startWorkspaceCell` provides
an opt-in Cell constructor that accepts matching application/system handles without taking ownership of
their pools. The default HTTP startup still uses the shared `Cell.start` path and no production secret
manager/KMS is connected. Concrete provider deployment, startup routing, production telemetry,
migration-wave execution and fleet-level canary evidence remain required before this is production-ready.
The deterministic Docker rehearsal in
`tests/workspace-physical-isolation.test.ts` proves cloning/isolation and runs a PostgreSQL 16
`pg_dump`/`pg_restore` case that restores one workspace without importing another workspace's marker.
This remains synthetic acceptance evidence, not production restore sign-off: production backup/restore
ownership, RPO/RTO, scheduling, encryption-key handling and witnessed recovery remain open.

## Target contract

1. **Control plane only:** tenant id, workspace id, deployment cell, region, lifecycle state,
   schema/migration revision, encryption-key reference and connection-secret reference.
2. **Dedicated tenant workspace:** onboarding clones a versioned template database into one
   physically separate PostgreSQL database, storage volume and credential set per tenant. The clone
   contains that tenant's event store, module tables, projections, evidence and sealed source
   documents. A schema-per-tenant implementation does not meet this requirement; a common business
   table is not acceptable.
3. **No ambient cross-tenant connection:** request code resolves a tenant workspace before opening
   a transaction. A tenant connection cannot select another tenant's workspace. System operations
   use an explicitly privileged control-plane path and record purpose, principal and tenant set.
4. **Stable contracts:** modules keep their event and API contracts, but `EventStore` and projection
   rebuild APIs receive a workspace handle rather than relying on `tenant_id` plus a shared pool.
5. **Cross-tenant reporting:** consolidation reads approved, versioned tenant snapshots or exports;
   it does not issue ad-hoc joins across tenant workspaces. A consolidation result is a **logical
   combined view**, not a new source entity: source journals and evidence remain owned by the
   originating entity/workspace.
6. **Lifecycle:** provision, migrate, backup, restore, rotate keys, suspend, export and retire a
   workspace independently. Every lifecycle action is idempotent and auditable.

## Onboarding flow

1. Receive an onboarding request with the legal tenant identity, region, data-residency choice,
   requested owner and approved plan.
2. Create a pending control-plane record with an idempotency key; do not create a usable tenant
   session or accept financial data yet.
3. Clone the approved template database into the tenant's database/volume, create credentials,
   encryption root and workspace certificate, apply the complete migration set and run health/
   integrity checks.
4. Create the first-owner invitation bound to the new workspace. The owner claims the workspace only
   after provisioning succeeds; a workspace name alone never creates a shared tenant partition.
5. Activate the workspace and issue Web/iOS routing metadata. Every request resolves the workspace
   from authenticated control-plane state; a client-supplied tenant id is not authority.
6. If any step fails, keep the request pending/failed with a resumable checkpoint and cleanly remove
   only the incomplete workspace resources according to the recovery policy.

## Implementation sequence

| Step | Priority | Dependency | Exit evidence |
|---|---:|---|---|
| Define the control-plane/workspace contract and threat model | P0 | None | Approved ADR, data classification and owner |
| Build workspace registry and provisioner | P0 | Contract | Idempotent provision/revoke tests; no financial data in registry |
| Connect onboarding request to physical workspace provisioning | P0 | Registry/provisioner | Repeated request returns one workspace; failed provisioning cannot accept data |
| Add workspace-aware connection routing | P0 | Provisioner | Tenant request cannot reach another workspace; negative tests |
| Make migrations and key lifecycle workspace-scoped | P0 | Routing | Fresh workspace reaches the same migration revision and key checks |
| Migrate one synthetic tenant with checksums and rollback | P0 | Routing, migrations | `VerifiedWorkspaceBackupResolver` plus `AuditedWorkspaceMigrationRollback` prove retained/completed backup, checksum/key/workspace binding, exact database/schema checks and durable rollback receipts; cloud restore/key handling and witnessed recovery remain open |
| Migrate remaining tenants in controlled waves | P1 | Pilot migration | `WorkspaceMigrationWaveController`, `PostgresMigrationWaveStore`, `AuditedWorkspaceMigrationRunner` and `ThresholdMigrationHealthGate` prove explicit targets, compare-and-set state, durable audit, connection/lag/schema health policy and pause/resume; cloud executor/telemetry and incident runbook remain open |
| Enable consolidation through approved snapshots only | P1 | Wave migration | Cross-workspace aggregation tests and lineage evidence |
| Retire shared business tables | P0 gate | All migration waves | No application references; backup retained per retention policy |

## DevOps contract

The current repository can run one local cell with Docker Compose, a one-shot `migrate` service,
encrypted backup/restore scripts and Prometheus-style alert rules. The following is the required
DevOps design for physically cloned tenant databases; it is not yet implemented.

### Naming and identity

- The logical tenant id is an opaque, immutable identifier such as `ten_01...`; never put a legal
  name, email, phone number or GSTIN in a database, volume, hostname or secret name.
- The workspace id is an opaque immutable id such as `ws_01...`. Tenant id and workspace id are
  separate so a tenant can be moved between cells without renaming its identity.
- Database names follow `kbr_<environment>_<region>_<workspace-short-id>` and stay lowercase within
  PostgreSQL's identifier limit. Storage volumes, certificates, backup prefixes and metrics use the
  same workspace id. Names are generated once and never recycled.
- The control plane stores the mapping `tenant_id → workspace_id → cell/region → database endpoint
  reference → schema revision → lifecycle state`. It stores no tenant journals, documents or
  credentials in the mapping record.

### Access and routing

- Web, iOS, agent and connector requests authenticate a principal first, then resolve its workspace
  from the control plane. A client-supplied tenant id is only a lookup key and is never authority.
- The runtime receives a short-lived, workspace-scoped database credential from the secret manager.
  It never receives a credential that can enumerate all tenant databases.
- Provisioning, migration, backup/restore and break-glass support use separate service identities,
  explicit tenant scope, reason codes and audit receipts. Normal request workers cannot provision or
  drop databases.
- Databases stay on private networks. Administrative SQL is disabled by default; emergency access
  requires approval, time-bounded credentials, recorded commands and automatic expiry.

### Schema versioning and upgrades

- A versioned template database is the source for new onboarding clones. The template revision is
  recorded in the workspace registry and in the first workspace evidence record.
- Every tenant database carries its own `public.schema_migrations` ledger. The one-shot migration
  runner is idempotent, records the release and migration checksum, and refuses an unknown or
  partially applied revision.
- Changes use expand → backfill → dual-read/dual-write where required → cutover → contract. A
  migration must remain compatible with the previous application during the rollout window; destructive
  drops and irreversible data transforms require a separate approved change.
- Event schema upcasting and projection rebuilds are versioned independently of relational migrations.
  A tenant can be paused and rebuilt without reading another tenant's database.
- There are no ad-hoc production SQL edits. A migration PR includes forward SQL/code, a fresh-clone
  test, an upgrade-from-previous-fixture test, a rollback/restore procedure and an evidence artifact.

### Change management and rollout

1. A change records scope, owner, risk, affected template/migration versions, data classification,
   dependency graph, backup requirement and rollback decision.
2. CI applies it to a fresh template and upgrades a representative previous tenant fixture. Isolation,
   authorization, replay, restore and performance checks are mandatory gates.
3. Release the template and application as a versioned pair. Provisioning uses only approved pairs;
   existing tenants do not change until their migration wave is scheduled.
4. Upgrade a disposable sandbox, then one internal tenant, then a small canary wave. Pause on failed
   health checks, migration drift, connection exhaustion, lag, backup failure or financial-control
   regression.
5. Record per-tenant start/end revision, checksum, operator, outcome, duration and rollback status.
   Keep the previous application version available until every affected workspace is healthy.

### Backups, recovery and observability

- Backups are encrypted and addressed by workspace id, database revision and timestamp; restore drills
  operate on one tenant clone and verify event counts, hash chain, projections, evidence and keys.
- The control plane alerts on provisioning failure, workspace unavailable, schema drift, overdue
  migration, stale backup, restore failure, connection-pool exhaustion, storage growth, event lag
  and repeated authorization denial. Alerts contain workspace id, never financial data.
- Per-tenant metrics include request/error/latency percentiles, active connections, queue depth,
  replay lag, backup age and storage. Aggregates are used for fleet capacity; tenant details remain
  access-controlled.
- Retirement is a workflow: suspend writes, export/retain the required evidence, verify backup and
  legal hold, revoke credentials, destroy the database/volume only after approval, and retain a
  destruction receipt.

### DevOps ownership gap

The repository now proves the control-plane seams, a synthetic clone/restore rehearsal, a deterministic
migration-wave controller, a PostgreSQL compare-and-set store, durable audited migration/rollback
boundaries, threshold health policy, a verified backup catalog, persisted RPO/RTO assessments, a
no-plaintext key-recovery boundary, active operational ownership enforcement, fleet thresholds and a
shell-safe PostgreSQL restore executor. It still has no production artifact proving the control-plane
provisioner, cloud object storage/secret-manager/KMS wiring, production telemetry or canary execution.
These remain explicit P0/P1 deliverables, not implied by Docker Compose.

## Acceptance gates

- A credential for tenant A cannot read, write or enumerate tenant B's workspace, even if a request
  supplies a different tenant id.
- A compromised projection worker is scoped to one workspace unless it uses an explicit, audited
  system operation.
- Backup and restore work per tenant; restoring tenant A never creates tenant B data.
- A noisy tenant cannot consume another tenant's connection, queue or storage budget without an
  alert and a bounded cell policy.
- All Web, iOS, agent, bank, reporting and close flows resolve the same workspace handle; no client
  accepts a tenant id as authority.
- Migration is repeatable, checksummed, idempotent and reversible until cutover approval.
- Performance evidence records tenant size, concurrent tenants, p50/p95/p99 latency, connection
  usage, replay lag and restore time.

## Non-goals

This document does not authorize a live migration, destructive cleanup, provider change or data
copy. Those require the P0 design, named owners, a synthetic rehearsal and an approved cutover plan.
