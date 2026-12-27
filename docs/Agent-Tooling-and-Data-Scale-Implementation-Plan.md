# Kuber agent tooling and data scale implementation plan

Draft for review · 16 November 2026

## Outcomes

- Workspace administrators can find, inspect, and control the tools that agents use. Environment operators can control availability across their deployments.
- The Skills Hub groups reusable instructions and exposes their existing approval controls. Every tool call made while using a skill passes the same checks as a direct call.
- Kuber can validate and migrate large workspaces while preserving ledger integrity. Routine reports use bounded queries and expose their data cutoff. Standalone Apache Spark can analyze versioned exports independently of Kuber.
- Application modules use storage contracts with PostgreSQL as the first supported implementation. Each additional backend qualifies against the same behavioral tests.

## 1. Tools Hub and Skills Hub

Extend `/settings/tools` and `/settings/skills`. Reuse the existing governed register, workspace switches, agent authorization, catalogue, and approval actions. Put search and filters in URL parameters and preserve them through pagination. Apply filters to the complete catalogue before pagination. Show result counts, an empty state, and a way to clear filters. Order groups and items consistently. Keep pending skill approvals visible alongside the catalogue.

| Surface | Groups and filters |
| --- | --- |
| Tools Hub | Group by capability family. Filter by tool or provider name, family, installation or configuration status, effective availability, and action type. |
| Skills Hub | Group by business area, such as Ledger, Reporting, or Administration. Filter by text, group, source, review status, and approval mode. Assign an explicit uncategorized group to skills awaiting classification. |

Tool rows show installation and configuration status, environment policy, workspace setting, and resulting availability. Include the reason for a block and the last change. Use stable tool IDs and metadata for family, provider, operation, and required permissions. Register each operation independently. Show a planned integration as unavailable with its actual reason, such as missing configuration or implementation.

| Family | Operations and boundaries |
| --- | --- |
| Documents and files | Excel read, create and edit. PDF read and generate. File read and write as independent switches, each scoped to approved paths inside the workspace or sandbox. |
| Data and analytics | Data import with staging, preview and validation. Data export with dataset and destination scope. Superset access to approved datasets. Standalone Spark access through approved job definitions with bounded resources. |
| Web and connectors | Internet search and web fetch or browsing as separate permissions. MCP connections with server and individual tool allowlists, scoped credentials, and the same authorization checks as built-in tools. |
| Database operations | Read-only SQL, migration planning, and migration execution as separate operations. Execute an explicitly approved migration plan against the named environment and database using an operator workflow. |
| Finance operations | Check preview and check printing as separate operations. Bind print approval to the specific check and record its outcome. Use a stable request ID and reconcile ambiguous printer outcomes before retrying. |

**Effective access.** Evaluate the approved register, live capability, environment policy, workspace switch, and caller’s role, book, and resource scope. Apply operation approvals where required. Use a denial from any applicable layer to block execution. Let the existing platform operator manage environment switches and the workspace System Owner manage workspace switches. Preserve existing essential agent controls and the copilot halt mechanism. Store environment policy in the deployment control plane and workspace switches in the existing identity store. Require a reason and record actor, timestamp, previous state, new state, and policy revision. Use revision checks for concurrent edits and fresh passkey confirmation for environment changes. Audit metadata should omit credentials, file contents, and sensitive arguments.

**Enforcement.** Reuse the governance check for discovery and re-evaluate current policy immediately before dispatch. Inventory all entry points first, including copilot, MCP, scheduled tasks, resumed work, and workers. A switch turned off blocks new dispatches and queued work at its next check. In-flight cancellation depends on the integration and must be visible to the operator. Preserve finance and operator approval boundaries for actions with side effects.

**Acceptance.** An existing tool can be found by group and text. Each permission layer produces the expected availability and reason. A disabled tool is omitted from agent discovery and denied if invoked by ID. Test policy changes during a running session, workspace isolation, scheduled and MCP invocations, stale revisions, audit records, and each connector’s allowed data and destinations.

## 2. Transaction storage, partitioning, and retrieval

First profile the existing PostgreSQL system. Record event and journal-line counts separately, bytes per row including indexes, data skew, peak concurrent operations, retention, and typical report date windows. Size for both a billion rows across many workspaces and a single workspace approaching that size. The repository's recorded 100,000-journal run provides a baseline. Use mixed load to establish capacity on the target deployment hardware.

| Concern | Starting design |
| --- | --- |
| Physical placement | Route by workspace through the existing control-plane design. Place high-volume workspaces in dedicated cells as needed. Test monthly posting-date partitions for high-volume reporting lines and quarterly partitions for lower volumes. Compare them with the existing layout before changing the write path. |
| Event identity and ordering | Preserve event IDs, stream versions, original positions, and sealed payload bytes. Keep event identity unique and enforce one event per stream version. PostgreSQL requires partition columns in parent-level unique and primary keys. If partitioning the event store proves necessary, prototype a transactional identity registry or another layout that preserves uniqueness across partitions. |
| Relational keys and constraints | Keep stable journal, line, and account identifiers. Use workspace- and book-scoped keys and foreign keys within a transactional database, with physical keys adjusted for the partition scheme. Use `NOT NULL`, exact numeric types, and checks for valid states and amounts. Enforce balanced journals, append-only history, expected stream versions, request deduplication, and atomic event/outbox writes across each transaction. |
| Indexing and retrieval | Start with the existing account drill-down index `(tenant_id, book_id, account_id, txn_date, seq, line_no)` and stable cursor pagination. Confirm partition pruning. Add indexes for measured filters and joins, including journal lookup, then measure write cost and disk usage. Use compact range indexes only where data ordering and plans justify them. |
| Report latency and consistency | Extend the existing daily balances with monthly summaries for common reports and certified close snapshots for closed periods. Key results by workspace, book, period, reporting basis, and data cutoff. Use projection checkpoints to report freshness and handle read-after-write. Run broad exports and historical analytics asynchronously. Reconcile each projection version to ledger totals. |
| Backend portability | Define interfaces for atomic ledger and outbox writes, ordered replay, projection checkpoints, and report queries. Put SQL, migrations, locking, partitioning, and engine-specific index choices behind adapters. Start by wrapping existing PostgreSQL code. Qualify another engine only after it passes the same concurrency, money precision, tenant isolation, crash recovery, and replay tests. |

Benchmark synthetic datasets at 1 million, 10 million, 100 million, and 1 billion rows. Model skewed workspaces, long streams, concurrent posting, imports, month-end closes, exports, and cold and warm query paths. Report p50/p95/p99 latency, throughput, projection lag, storage growth, query plans, and restore time. Use the existing provisional targets of posting p95 under 300 ms, routine reads p95 under 200 ms, and projection lag p99 under 2 seconds as starting points for the benchmark. Confirm performance, retention, and recovery targets before production sizing.

## 3. Standalone Spark and data exchange

Use a separate Docker Compose project for the pilot, with a Spark master, one worker, and a job submission entry point. Start with a synthetic workspace and verify that Spark can run independently against its export. Bind local administrative interfaces to loopback. For a shared deployment, keep Spark services private, set workload limits, and use shared object storage so workers can scale independently.

Publish versioned Parquet datasets with a manifest that records workspace, schema version, commit-aware source checkpoint, row counts, and checksums. Preserve stable IDs, posting dates, and exact currency totals. Start with journal lines and account balances. Scope access at the storage and job layers and exclude raw documents and credentials. Evaluate Iceberg for incremental snapshots and partition or schema evolution once the Parquet path reconciles. A pilot passes when Spark can reproduce Kuber’s trial balance at the same cutoff and rerunning an export does not duplicate records.

## 4. Migration and rollout

1. Take a consistent workspace snapshot paired with a commit-aware change position. Inventory IDs, sealed payloads, key references, evidence, outbox state, and projection checkpoints. Rehearse restoration before moving a live workspace.
2. Backfill in resumable batches with checkpoints and checksums. Replay committed changes from the snapshot boundary and deduplicate by stable ID. Rebuild derived views where practical. Track lag and throttle migration traffic against live posting.
3. Compare event identities and stream hashes, journal totals by book, period, and currency, and representative reports. Verify account access, passkey continuity where the deployment origin is preserved, and evidence retrieval. Treat mismatches as cutover blockers.
4. Switch report reads first and compare against the original during a shadow period. Fence writes before changing the authoritative writer, drain lag, and verify the final checkpoint. Retain the original under a recovery plan and rehearse replay of any writes accepted after cutover before reversing the switch.

## Build order and decisions

1. **Existing hubs and control plane.** Inventory the runtime entry points, then deliver grouped hubs, filters, effective policy, audited switches, and enforcement tests for registered tools.
2. **Integration and analytics pilot.** Add tool adapters in waves. First prove basic file and document access, imports and exports, and one synthetic Spark trial balance. Validate Superset, MCP, and privileged operations against their own acceptance checks before exposing them.
3. **Storage interfaces and scale pilot.** Establish the measured baseline, add the storage interfaces around the tested paths, and compare report partitions and summaries under mixed loads. Rehearse one workspace migration before adding another transactional backend or migrating additional workspaces.

Before production sizing, confirm the largest expected workspace, retention and deployment regions, peak traffic, target recovery time and recovery point, and the next transactional backend to qualify. Those inputs determine the partition interval, infrastructure, and migration window.

### Related setup follow-ups

Company setup has a country-driven entity form and requests bank details for a nonzero opening bank balance. Verify the authenticated onboarding flow end to end. The current bank register accepts Indian accounts with IFSC, so additional bank identifiers and currencies need their own design and test cases. MSG91 recovery email remains a deployment configuration task requiring an authorized auth key, verified sender, and template ID. Verify passkey and account continuity during workspace migration independently of email delivery.

### References

- [Kuber MCP endpoint, provisioning, and generic connection design](Kuber-MCP.md)
- [Agent tool register](../agent/tools.register.json), [tool governance](../apps/core/src/copilot/governance/index.ts), and [workspace administration routes](../apps/core/src/admin-routes.ts)
- [Workspace isolation](Tenant-Workspace-Isolation.md), [Kuber implementation design](Kuber-Implementation-Design.md), and 100,000-journal benchmark (not published)
- [PostgreSQL partitioning](https://www.postgresql.org/docs/16/ddl-partitioning.html) and [logical replication](https://www.postgresql.org/docs/16/logical-replication.html)
- [Spark Standalone](https://spark.apache.org/docs/latest/spark-standalone.html), [Spark Parquet](https://spark.apache.org/docs/latest/sql-data-sources-parquet.html), and [Iceberg evolution](https://iceberg.apache.org/docs/latest/evolution/)
