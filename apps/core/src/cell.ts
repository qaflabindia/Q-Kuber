import { BLOG_MIGRATION } from "./blog.ts";
import { ValuationService, ValuationError } from "@kuber/valuation";
import { featureAccess } from "@kuber/contracts";
import {ORCHESTRATOR_MIGRATIONS} from './orchestrator/index.ts';
import {COLLAB_MIGRATIONS} from './agent/collab.ts';
import {SCHEDULE_MIGRATIONS} from './agent/schedules.ts';
import {CHANGE_MIGRATIONS} from './agent/changes.ts';
import {TRIGGER_MIGRATIONS} from './agent/triggers.ts';
import {CONVERSATION_MIGRATIONS} from './agent/conversations.ts';
import {NOTIFICATION_MIGRATIONS} from './agent/notifications.ts';
import {TASK_THREAD_MIGRATIONS} from './agent/task-thread.ts';
import {CAPABILITY_MIGRATIONS} from './agent/capabilities.ts';
import {EVOLUTION_MIGRATIONS} from './agent/evolution.ts';
import {USAGE_MIGRATIONS} from './agent/usage.ts';
import {WORKSPACE_SKILL_MIGRATIONS} from './agent/workspace-skills.ts';
import {SKILL_RUNTIME_MIGRATIONS} from './agent/skill-runtime.ts';
import {instanceClientFromEnv,type InstanceClient} from './capabilities/instance-client.ts';
import {centreExtension, centreOperation, validateCentrePosting} from './capabilities/centres.ts';
import {masterExtension, masterOperations} from './capabilities/master-plans.ts';
import {codingExecutorFromEnv,type CodingExecutor} from './capabilities/executor.ts';
/**
 * A cell: one complete, independent Q-Kuber stack for a set of tenants (design section 16.6).
 * In phase 0 every module runs in this one process, but modules talk only through events on
 * the bus and never read each other's tables.
 */
import postgres, { type Sql } from "postgres";
import type { Anchorer, GastiRecorder } from "@kuber/anchor";
import { DeadLetterStore, EVENTSTORE_MIGRATIONS, EventStore, LIFECYCLE_MIGRATIONS, OutboxRelay, SYSTEM_SCOPE_ROLE, appGrants, migrate, openEnvelope, systemGrants, type LegacyPolicy } from "@kuber/eventstore";
import { Keyring, type Kms } from "@kuber/crypto";
import { accountingToday, type Envelope } from "@kuber/contracts";
import { MemoryBus, NatsBus, busPartitions, type Bus } from "@kuber/bus";
import { GeneralLedger, PARTY_MIGRATIONS, PartyMaster } from "@kuber/gl";
import { PolicyEngine } from "@kuber/policy";
import { CHANNELS_MIGRATIONS, Channels, channelsGrants } from "@kuber/channels";
import { AGENT_MIGRATIONS, Agent, type DocumentExtractor, type LlmClassifier } from "@kuber/agent";
import { REPORTING_MIGRATIONS, Reporting } from "@kuber/reporting";
import { Incidents, OPS_MIGRATIONS, Operations, REPORT_OPERATIONS, type Services } from "@kuber/ops";
import { EVIDENCE_MIGRATIONS, EvidenceService } from "@kuber/evidence";
import { IDENTITY_MIGRATIONS, IDENTITY_SEAL_MIGRATION, Identity, backfillEmailDirectory, emailVerificationCtx, memberEmailCtx, type IdentityOptions } from "@kuber/identity";
import { DREAM_MIGRATIONS, DreamService } from "@kuber/dream-rsi";
import { join, resolve } from "node:path";
import { Branches, CONSOLIDATION_MIGRATIONS, Consolidation, LinkedTenants, branchOperations, consolidationOperations } from "@kuber/consolidation";
import { CLOSE_MIGRATIONS, CloseCertificationSource, CloseService, closeOperations } from "@kuber/close";
import { BANK_MIGRATIONS, BankService, bankExtension, bankOperations } from "@kuber/bank";
import { SubledgerService, subledgerExtension, subledgerOperations } from "@kuber/subledger";
import { TaxService, taxExtension, taxOperations } from "@kuber/tax";
import { AssetService, assetExtension, assetOperations } from "@kuber/assets";
import { RatesService, lookup as ratesLookup } from "@kuber/rates";
import { PlanningService } from "@kuber/planning";
import { COGS, STOCK_ACCOUNTS, StockService, stockExtension, stockOperations } from "@kuber/stock";
import { FundsService, fundOperations, fundsExtension, validateFundPosting } from "@kuber/funds";
import { LoansService, loanOperations, loansExtension } from "@kuber/loans";
import { InvestmentsService, investmentOperations, investmentsExtension } from "@kuber/investments";
import { PurchasingService, purchasingExtension, purchasingOperations, requisitionUse } from "@kuber/purchasing";
import { SalesService, salesExtension, salesOperations } from "@kuber/sales";
import { CashService } from "@kuber/cash";
import { MIGRATION_MIGRATIONS, Migration } from "@kuber/migration";
import { sealIdentityColumns } from "./keys-admin.ts";
import { TenantModels, platformPolicyFromEnv } from "./tenant-ai.ts";
import { Portal } from "./portal.ts";
import { STANDING_RULE_OPERATIONS } from "./standing-rule-ops.ts";
import { AGENT_GOVERNANCE_MIGRATIONS } from "./copilot/governance/recorder.ts";
import { SNAPSHOT_MIGRATIONS, snapshotGrants } from "./workspace-snapshot.ts";
import { UIWIKI_MIGRATIONS } from "./ui-wiki.ts";

export interface CellOptions {
  baselineComponents?:boolean;
  codingExecutor?: CodingExecutor | null;
  instanceClient?:InstanceClient|null;
  instanceOperators?:{tenant:string;principal:string}[];
  /** ORG-04: people (tenant and principal) who run the platform console: every workspace's licence. */
  platformOperators?:{tenant:string;principal:string}[];
  /** Application connection URL: must be a role without SUPERUSER or BYPASSRLS, or tenant isolation does not apply. */
  databaseUrl?: string;
  /** Pre-opened workspace-scoped application pool. Used only by the physical-workspace runtime seam. */
  databaseSql?: Sql;
  /**
   * Owner connection, used only to apply migrations and grants before starting (tests, operator
   * tools). Absent in the deployed core (F14): migrations run in the one-shot migrate step
   * (`pnpm migrate`, the `migrate` Compose service) and the core, with its own role, only checks
   * that every migration is applied, refusing to start otherwise.
   */
  migrationUrl?: string;
  /** Application role name to grant privileges to after migrating (with migrationUrl). */
  appRole?: string;
  /**
   * System connection (outbox relay, catch-up reads): a role in kuber_system_scope that sees every
   * tenant. Tenant requests never use it. Defaults to the owner connection (development only).
   */
  systemDatabaseUrl?: string;
  /** Pre-opened workspace-scoped system pool. Must resolve to the same workspace database. */
  systemSql?: Sql;
  /** System login role to create or update while migrating, and grant system scope to (with migrationUrl). */
  systemRole?: { name: string; password?: string };
  cellId?: string;
  bus?: "memory" | { natsUrl: string; caFile?: string; retentionDays?: number; token?: string; maxDeliver?: number };
  /** Tenant partitions (lanes) per module consumer; default KUBER_BUS_PARTITIONS or 8 (F09). */
  busPartitions?: number;
  policyDir: string;
  /** Key management service holding the master key(s). Required: there is no unencrypted mode. */
  kms: Kms;
  /** Rows written before encryption: "reject" (default) or "allow" while migrating. */
  legacy?: LegacyPolicy;
  clock?: () => string;
  /** FIN-FX-03: the HTTP client the rates table fetches feeds with (tests pass a stub). */
  fetch?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  poolSize?: number;
  /** Optional LLM step in classification; without it unmatched transactions go to suspense. */
  classifier?: LlmClassifier;
  /** Optional document-understanding extractor (design 13.10); without it a scanned document is kept but never read. */
  documentExtractor?: DocumentExtractor;
  /** Passkey relying party and development sign-in (identity module). Defaults suit local development. */
  identity?: Partial<IdentityOptions>;
  /** Dream-RSI output: evidence reports (default <repo>/requirements/evidence) and routing artifacts (default <repo>/agent/artifacts). */
  dream?: { evidenceDir?: string; artifactsDir?: string };
}

const SCHEMAS = ["es", "agent", "reporting", "ops", "keys", "evidence", "channels", "identity", "mdm", "dream", "consolidation", "close", "bank", "migration", "backup", "ui"];
const ident = (role: string) => { if (!/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error(`invalid role name ${role}`); return role; };

/** Every SQL migration of the cell, in order. */
export const CELL_MIGRATIONS = [...EVENTSTORE_MIGRATIONS, ...LIFECYCLE_MIGRATIONS, ...AGENT_MIGRATIONS, ...REPORTING_MIGRATIONS, ...OPS_MIGRATIONS, ...EVIDENCE_MIGRATIONS, ...CHANNELS_MIGRATIONS, ...IDENTITY_MIGRATIONS, ...PARTY_MIGRATIONS,
  // Copilot governance (TAGOF TOL-05, AGT-07): the turn index next to the sealed AgentTurnRecorded events.
  ...AGENT_GOVERNANCE_MIGRATIONS,
  ...ORCHESTRATOR_MIGRATIONS,
  // Hand-offs and agent memory (AGT-19, AGT-12).
  ...COLLAB_MIGRATIONS,
  // Due-date triggers for agent work (AGT-20).
  ...SCHEDULE_MIGRATIONS,
  ...CHANGE_MIGRATIONS,
  ...TRIGGER_MIGRATIONS,
  ...CONVERSATION_MIGRATIONS,
  ...NOTIFICATION_MIGRATIONS,
  ...TASK_THREAD_MIGRATIONS,
  ...CAPABILITY_MIGRATIONS,
  // Learning from experience and agent-written skills (AGT-32..AGT-36).
  ...EVOLUTION_MIGRATIONS,
  // Interface words and their translations, shared by every workspace (the UI wiki).
  ...UIWIKI_MIGRATIONS,
  ...USAGE_MIGRATIONS,
  ...WORKSPACE_SKILL_MIGRATIONS,
  ...SKILL_RUNTIME_MIGRATIONS,
  // Dream-RSI (design 7.2): autonomy tuning, outcomes, proposals.
  ...DREAM_MIGRATIONS,
  // Group consolidation (FIN-GRP-01..04).
  ...CONSOLIDATION_MIGRATIONS,
  // Period close (FIN-CLS-01..04).
  ...CLOSE_MIGRATIONS,
  // Cash and banks (FIN-CASH-01..03).
  ...BANK_MIGRATIONS,
  // Legacy migration (FIN-MIG-01..03).
  ...MIGRATION_MIGRATIONS,
  // Workspace snapshot, export and restore (ORG-13); replaces es.guard_change to allow a restore's rollback.
  ...SNAPSHOT_MIGRATIONS, BLOG_MIGRATION];

/** Migration ids a started cell requires: the SQL migrations and the data migrations run after them. */
export const requiredMigrationIds = (): string[] => [...CELL_MIGRATIONS.map((m) => m.id), IDENTITY_SEAL_MIGRATION];

/**
 * Check, with the runtime role, that every migration is applied (F14: the core holds no owner
 * credentials and cannot migrate). Throws with the pending ids and how to apply them.
 */
export async function assertMigrated(sql: Sql): Promise<void> {
  const [t] = await sql<{ exists: boolean }[]>`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`;
  const done = t?.exists ? new Set((await sql<{ id: string }[]>`SELECT id FROM public.schema_migrations`).map((r) => r.id)) : new Set<string>();
  const pending = requiredMigrationIds().filter((id) => !done.has(id));
  if (pending.length) {
    throw new Error(`database migrations are pending (${pending.length}: ${pending.slice(0, 5).join(", ")}${pending.length > 5 ? ", ..." : ""}); `
      + "this process has no migration credentials: run the migrate step as the owner first "
      + "(`./kuber up migrate`, or MIGRATION_URL=<owner url> pnpm migrate), or pass migrationUrl");
  }
}

/**
 * Apply every module's migrations as the owner, then grant the application role its privileges
 * and, if given, create or update the system role and grant it system scope.
 */
export async function migrateCell(ownerUrl: string, appRole?: string, systemRole?: CellOptions["systemRole"]) {
  const owner = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
  try {
    await migrate(owner, CELL_MIGRATIONS);
    if (appRole) {
      await owner.unsafe(appGrants(ident(appRole), SCHEMAS));
      // Interface words are shared by every workspace: tenant requests read them, only operators and the system role write.
      await owner.unsafe(`REVOKE INSERT, UPDATE ON ui.uiwiki FROM ${ident(appRole)}`);
      await owner.unsafe(`GRANT DELETE ON agent.speech_admission TO ${ident(appRole)}`);
      await owner.unsafe(`GRANT DELETE ON agent.notification_deliveries TO ${ident(appRole)}`);
      // ORG-14: expired and used sign-up links are deleted; row security keeps this to the platform's own sign-up scope.
      await owner.unsafe(`GRANT DELETE ON identity.signup_requests TO ${ident(appRole)}`);
      // Demo requests whose code was never entered are deleted, in the same platform scope.
      await owner.unsafe(`GRANT DELETE ON identity.demo_contacts TO ${ident(appRole)}`);
      await owner.unsafe(channelsGrants(ident(appRole)));
      await owner.unsafe(snapshotGrants(ident(appRole)));
      // A tenant request role that could see every tenant would defeat row-level security.
      await owner.unsafe(`REVOKE ${SYSTEM_SCOPE_ROLE} FROM ${appRole}`);
    }
    if (systemRole) {
      const name = ident(systemRole.name);
      if (name === appRole) throw new Error("the system role must differ from the application role");
      const [exists] = await owner`SELECT 1 FROM pg_roles WHERE rolname = ${name}`;
      if (!exists) await owner.unsafe(`CREATE ROLE ${name} LOGIN NOSUPERUSER NOBYPASSRLS`);
      if (systemRole.password) {
        await owner`SET password_encryption = 'scram-sha-256'`;
        await owner.unsafe(`ALTER ROLE ${name} PASSWORD '${systemRole.password.replace(/'/g, "''")}'`);
      }
      await owner.unsafe(systemGrants(name, SCHEMAS));
      // The notification pump forgets delivery records below its low-water mark.
      await owner.unsafe(`GRANT DELETE ON agent.notification_deliveries TO ${name}`);
      // The evolution worker purges agent traces past their expiry.
      await owner.unsafe(`GRANT DELETE ON agent.turn_traces TO ${name}`);
      await owner.unsafe(channelsGrants(name));
    }
  } finally { await owner.end(); }
}

/** Data migrations that need keys, run as the owner after the SQL migrations. */
export async function sealWithOwner(ownerUrl: string, keyring: Keyring): Promise<void> {
  const owner = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
  try {
    await sealIdentityColumns(owner, keyring);
    await backfillEmailDirectory(owner, keyring, { member: memberEmailCtx, verification: emailVerificationCtx });
  } finally { await owner.end(); }
}

export class Cell {
  baselineComponents=true;
  codingExecutor: CodingExecutor | null = null;
  instanceClient:InstanceClient|null=null;
  instanceOperators:{tenant:string;principal:string}[]=[];
  platformOperators:{tenant:string;principal:string}[]=[];
  /** Module handlers by consumer name (plaintext envelopes), for dead-letter retry. */
  consumers: Record<string, (e: Envelope) => Promise<void>> = {};
  deadLetters!: DeadLetterStore;
  /** FIN-OPS-02: the financial incident register. */
  incidents!: Incidents;
  /** Ledger anchoring of chain heads (INT-ANCHOR-01); null when KUBER_ANCHOR is off. Set by the entry point. */
  anchorer: Anchorer | null = null;
  /** GASTI agent trust receipts (the LENS design): one signed receipt per event on the ledger; null when anchoring is off. Set by the entry point. */
  gasti: GastiRecorder | null = null;
  /** Party master (FIN-MDM-03): vendors and customers, bank-detail changes and payment holds. */
  parties!: PartyMaster;
  /** Role model v2: what customers, suppliers, investors and guests may read, filtered at this boundary. */
  portal!: Portal;
  /** Dream-RSI (design 7.2): offline policy runs, proposals and their approval. */
  dream!: DreamService;
  /** Group consolidation (FIN-GRP-01..04): register, intercompany, eliminations, group close, linked tenants. */
  consolidation!: Consolidation;
  /** HO and branch accounting (design 6.5, FIN-GRP-01). */
  branches!: Branches;
  /** Period close (FIN-CLS-01..04): checklist, substantiation, certified close, reopen and restatement. */
  periodClose!: CloseService;
  /** Cash and banks (FIN-CASH-01..03): bank-account register, statement integrity, settlement clearing, certified bank reconciliations. */
  bank!: BankService;
  /** Payables and receivables (FIN-AP-01..04, AP-06, FIN-REV-04..06): open items, disputes, party statements, payment batches, receipts, write-offs. */
  subledger!: SubledgerService;
  /** GST and TDS (FIN-TAX-01..04): rule register, GSTR-2B reconciliation, TDS, input-credit reversal, returns. */
  tax!: TaxService;
  /** Fixed assets (FIN-FA-01/02): the register, depreciation, impairment, changes in estimate, disposals. */
  assets!: AssetService;
  /** Cash position and 13-week forecast (FIN-CASH-04/05). */
  cash!: CashService;
  planning!: PlanningService;
  stock!: StockService;
  funds!: FundsService;
  loans!: LoansService;
  investments!: InvestmentsService;
  valuation!: ValuationService;
  purchasing!: PurchasingService;
  sales!: SalesService;
  /** Exchange rates table (FIN-FX-02/03): rates by pair, date and type, approvals, feeds, gaps; the ledger's rate lookup. */
  rates!: RatesService;
  /** Legacy migration (FIN-MIG-01..03): Tally/Zoho/CSV imports, mapping, rehearsal, delta, parallel run, go-live, rollback. */
  migration!: Migration;

  /** The connection that may write the shared interface words (ui.uiwiki): tenant request roles cannot. */
  wikiWriter(): Sql { return this.systemSql; }

  private constructor(
    public readonly cellId: string, public readonly sql: Sql, private readonly systemSql: Sql, public readonly store: EventStore, public readonly bus: Bus,
    public readonly relay: OutboxRelay, public readonly gl: GeneralLedger, public readonly channels: Channels,
    public readonly agent: Agent, public readonly reporting: Reporting, public readonly policies: PolicyEngine,
    public readonly ops: Operations, public readonly keyring: Keyring, public readonly evidence: EvidenceService,
    public readonly identity: Identity, private readonly ownsSql = true, private readonly ownsSystemSql = true,
  ) {}

  static async start(o: CellOptions): Promise<Cell> {
    const cellId = o.cellId ?? "local";
    if (o.migrationUrl) await migrateCell(o.migrationUrl, o.appRole, o.systemRole);
    else if (o.systemRole) console.warn("WARNING: systemRole is ignored without migrationUrl; the migrate step creates the system role");
    if (!o.databaseSql && !o.databaseUrl) throw new Error("Cell.start requires databaseUrl or a workspace-scoped databaseSql");
    const ownsSql = !o.databaseSql;
    const sql = o.databaseSql ?? postgres(o.databaseUrl!, { max: o.poolSize ?? 10, onnotice: () => undefined });
    const [r] = await sql<{ bypass: boolean; system: boolean }[]>`
      SELECT (rolsuper OR rolbypassrls) AS bypass, pg_has_role(current_user, ${SYSTEM_SCOPE_ROLE}, 'MEMBER') AS system
      FROM pg_roles WHERE rolname = current_user`;
    if (r?.bypass) console.warn("WARNING: the application role bypasses row-level security; tenant isolation is not enforced by the database");
    else if (r?.system) { await sql.end(); throw new Error(`the application role is a member of ${SYSTEM_SCOPE_ROLE}: tenant requests could read every tenant`); }
    if (!o.migrationUrl) {
      try { await assertMigrated(sql); } catch (e) { if (ownsSql) await sql.end(); throw e; }
    }
    if (!o.systemDatabaseUrl && !o.systemSql) console.warn("WARNING: no systemDatabaseUrl; system work (relay, catch-up reads) runs as the owner or application connection");
    if (!o.systemSql && !o.systemDatabaseUrl && !o.migrationUrl && !o.databaseUrl) {
      if (ownsSql) await sql.end();
      throw new Error("Cell.start requires systemSql or a system/database URL");
    }
    const ownsSystemSql = !o.systemSql;
    const systemSql = o.systemSql ?? postgres(o.systemDatabaseUrl ?? o.migrationUrl ?? o.databaseUrl!, { max: 3, onnotice: () => undefined });
    const keyring = new Keyring(sql, o.kms);
    // Data migrations that need keys: seal identity display names stored before they were encrypted.
    if (o.migrationUrl) await sealWithOwner(o.migrationUrl, keyring);
    const store = new EventStore(sql, cellId, { keyring, legacy: o.legacy ?? "reject", signCheckpoints: true }, systemSql);
    const partitions = o.busPartitions ?? busPartitions();
    // Exhausted deliveries (on any lane) are recorded in es.dead_letters under the module's name (see `ops dead-letters`).
    const deadLetters = new DeadLetterStore(store);
    const onDeadLetter = (d: { consumer: string; env: Envelope; error: unknown; attempts: number }) => deadLetters.record(d.consumer, d.env, d.attempts, d.error);
    const bus: Bus = !o.bus || o.bus === "memory" ? new MemoryBus(3, partitions, onDeadLetter)
      : await NatsBus.connect(o.bus.natsUrl, cellId, { caFile: o.bus.caFile, retentionDays: o.bus.retentionDays, token: o.bus.token, partitions, maxDeliver: o.bus.maxDeliver, onDeadLetter });
    // Every outbox row is published under this cell, whichever process wrote it (operator CLIs write with their own cell id).
    const relay = new OutboxRelay(systemSql, (subject, env) => bus.publish(subject, env), 200, { cellId });
    const policies = PolicyEngine.fromDir(o.policyDir);
    // Memberships, passkeys and the authorization guard every operation passes through (F01/F02).
    // It also guards the agent's decisions and channel submissions at the module boundary.
    const identity = new Identity(store, policies, { rpId: "localhost", origins: ["http://localhost:3000"], ...o.identity });
    // Parties are master data of the GL: a journal may not name another legal entity's party (FIN-MDM-01).
    const parties = new PartyMaster(store, identity, policies, o.clock);
    // FIN-OPS-03: the kill switch stops queued autonomous postings at the GL, too.
    // FIN-FX-02: every new journal's rates come from the tenant's rates table, kept on its lines.
    const rates = new RatesService({ store, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)), ...(o.fetch ? { fetch: o.fetch } : {}) });
    const gl = new GeneralLedger(store, { fxRates: (t, b, d, l, tx) => rates.enrich(t, b, d, l, tx), dimensionCheck: async (t, b, d, l, tx, accounts) => { await validateCentrePosting(store, t, b, d, l, tx, accounts); await validateFundPosting(store, t, b, d, l, tx, accounts); }, policyExecutionHold:(t,hashes,tx)=>identity.policyExecutionHold(t,hashes,(o.clock??accountingToday)(),tx), partyEntities: (t, ids, tx) => parties.entities(t, ids, tx), autonomyGate: (t, b) => identity.autonomyHalted(t, b) });
    const channels = new Channels(store, identity);
    const agent = new Agent(sql, store, policies, o.clock, o.classifier, identity, o.documentExtractor);
    const reporting = new Reporting(sql, store);
    // Payments to a party with an unreleased bank-detail change are held (POL-501), in plans and in drafts.
    agent.paymentHolds = (t, ids, tx) => parties.holds(t, ids, tx);
    agent.partyDirectory = (t, date, tx) => parties.directory(t, date, tx);
    // Document understanding (design 13.10): the sealed original (channels), and which of a book's
    // accounts are control accounts (the GL's own flag) so a document draft's control line can be
    // checked for a party before approval, same rule book.ts enforces on every posting.
    agent.documentOriginal = (t, docId) => channels.documentOriginal(t, docId);
    agent.controlAccounts = async (t, b) => { const s = await gl.state(t, b); return new Set([...s.accounts].filter(([, a]) => a.isControl).map(([id]) => id)); };
    // ORG-08: a workspace's own provider (Settings → Admin) reads its documents and classifies its lines;
    // the deployment's env-configured clients (o.classifier, o.documentExtractor) only under the platform fallback.
    const tenantModels = new TenantModels({ identity }, { middleware: null, platform: null, policy: platformPolicyFromEnv() });
    agent.resolveDocumentExtractor = (t) => tenantModels.extractorFor(t);
    agent.resolveLlm = (t) => tenantModels.classifierFor(t);
    const opsServices: Services = { gl, reporting, agent, policies, parties, singlePasskeyPeople: (t) => identity.singlePasskeyPeople(t),
      fxRate: async (t, from, to, type, date) => ratesLookup(await rates.state(t), from, to, type, date) };
    const ops = new Operations(sql, store, opsServices, o.clock, identity);
    // Evidence records re-verify the approval's device signature offline (design 14.4/16.4).
    const evidence = new EvidenceService(store, (t, env, sig) => identity.verifyStoredSignature(t, env, sig));
    // FIN-MDM-04: an authority change invalidates approvals that relied on it, in the same transaction.
    identity.onAuthorityChange((t, change, tx) => ops.invalidateApprovals(t, change, tx).then(() => undefined));

    const s = (module: string, type: string) => `kuber.${cellId}.${module}.${type}.*`;
    // The broker carries sealed payloads; decrypt just before the module's handler runs.
    const opened = (h: (e: Envelope) => Promise<void>) => async (e: Envelope) => h(await openEnvelope(keyring, e, o.legacy ?? "reject"));
    await bus.subscribe({ name: "gl", filter: [s("agent", "PostingRequested"), s("agent", "CorrectionRequested"), s("agent", "ProvisionalConfirmed")], handler: opened(gl.handler) });
    await bus.subscribe({ name: "agent", filter: [s("channels", "TransactionExtracted"), s("channels", "DocumentReceived"), s("gl", "BookOpened"), s("gl", "AccountAdded"),
      s("gl", "JournalPosted"), s("gl", "JournalReversed"), s("gl", "PostingRejected")], handler: opened(agent.handler) });
    await bus.subscribe({ name: "evidence", filter: [s("gl", "JournalPosted"), s("gl", "PeriodLocked")], handler: opened(evidence.handler) });
    await bus.subscribe({ name: "reporting", filter: [s("gl", "BookOpened"), s("gl", "AccountAdded"), s("gl", "AccountControlsChanged"), s("gl", "JournalPosted"), s("gl", "JournalConfirmed")], handler: opened(reporting.handler) });
    const cell = new Cell(cellId, sql, systemSql, store, bus, relay, gl, channels, agent, reporting, policies, ops, keyring, evidence, identity, ownsSql, ownsSystemSql);
    ops.register([centreOperation(cell), ...masterOperations(cell)]);
    ops.registerExtension("centres", centreExtension(cell));
    ops.registerExtension("masters", masterExtension(cell));
    cell.consumers = { gl: gl.handler, agent: agent.handler, evidence: evidence.handler, reporting: reporting.handler };
    cell.deadLetters = deadLetters;
    cell.instanceOperators=o.instanceOperators??JSON.parse(process.env.KUBER_INSTANCE_OPERATORS??"[]");
    identity.isSystemTenant = (t) => cell.instanceOperators.some((x) => x.tenant === t);
    cell.platformOperators=o.platformOperators??JSON.parse(process.env.KUBER_PLATFORM_OPERATORS??"[]");
    cell.instanceClient=o.instanceClient===undefined?instanceClientFromEnv():o.instanceClient;
    cell.baselineComponents=o.baselineComponents??true;
    cell.codingExecutor = o.codingExecutor === undefined ? codingExecutorFromEnv() : o.codingExecutor;
    cell.incidents = new Incidents(store, identity);
    cell.parties = parties;
    cell.portal = new Portal(cell);
    // Role model v2: legacy role values (owner, approver, preparer, member) become the new roles, once
    // (idempotent; each change is a MemberRoleChanged event with the reason "role model v2").
    await identity.migrateRoleModel();
    const repo = resolve(o.policyDir, "..");
    cell.dream = new DreamService({ store, policies, guard: identity, agent, optIn: (t, tx) => identity.optimisationOptIn(t, tx),
      clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      evidenceDir: o.dream?.evidenceDir ?? join(repo, "requirements", "evidence"), artifactsDir: o.dream?.artifactsDir ?? join(repo, "agent", "artifacts") });
    // Group consolidation: its operations and their register/close actions go through the ops service.
    const consolidation = new Consolidation({ store, gl, reporting, ops, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      rates: async (t) => { const st = await rates.state(t); return (from, to, type, date) => ratesLookup(st, from, to, type, date); },
      partyEntities: (t, ids) => parties.entities(t, ids),
      guard: { authorize: (t, p, a, sc, tx) => identity.authorize(t, p, a as never, sc, tx), member: (t, p) => identity.member(t, p) } });
    consolidation.links = new LinkedTenants(consolidation);
    ops.register(consolidationOperations(consolidation));
    ops.registerExtension("consolidation", consolidation.extension);
    cell.consolidation = consolidation;
    // HO and branch accounting (design 6.5): branch books of one legal entity, transfers sent and confirmed at each end.
    const branches = new Branches({ store, gl, guard: { authorize: (t, p, a, sc, tx) => identity.authorize(t, p, a as never, sc, tx), member: (t, p) => identity.member(t, p) } });
    ops.register(branchOperations(branches));
    ops.registerExtension("branch", branches.extension);
    cell.branches = branches;
    // Period close: its operations and checklist/substantiation/close actions go through the ops service;
    // the `close` operation's hard close waits for a certified close in books that keep a checklist.
    const close = new CloseService({ store, gl, reporting, ops, agent, policies, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      guard: { authorize: (t, p, a, sc, tx) => identity.authorize(t, p, a as never, sc, tx), member: (t, p) => identity.member(t, p) },
      intercompanyActive: async (t, b) => {
        for (const g of await consolidation.groups(t)) {
          const st = await consolidation.group(t, g.groupId);
          const entity = st.entities.find((e) => e.bookId === b);
          if (entity && st.icLinks.some((l) => l.entityId === entity.entityId || l.counterpartyEntityId === entity.entityId)) return true;
        }
        return false;
      } });
    ops.register(closeOperations(close));
    ops.registerExtension("close", close.extension);
    opsServices.closeGate = (t, b, periodEnd) => close.gate(t, b, periodEnd);
    cell.periodClose = close;
    // Cash and banks: the agent matches registered accounts' statement lines through it (FIN-CASH-02); its
    // operations and certification step go through the ops service; its consumer withdraws certifications.
    const bank = new BankService({ store, gl, channels, reporting, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      samePerson: (t, a, b) => identity.isSamePerson(t, a, b), partyName: async (t, id) => (await parties.get(t, id))?.name ?? null });
    agent.clearing = bank;
    agent.fxRate = async (t, from, to, date) => ratesLookup(await rates.state(t), from, to, "spot", date);
    ops.register(bankOperations(bank));
    ops.registerExtension("bank", bankExtension(bank));
    await bus.subscribe({ name: "bank", filter: [s("gl", "JournalPosted")], handler: opened(bank.handler) });
    cell.consumers.bank = bank.handler;
    cell.bank = bank;
    // Payables and receivables: open items are the GL's control-account lines; disputes, statements and payment
    // batches are the subledger's own stream; its operations and batch steps go through the ops service.
    const subledger = new SubledgerService({ store, gl, parties, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    ops.register(subledgerOperations(subledger));
    ops.registerExtension("subledger", subledgerExtension(subledger));
    cell.subledger = subledger;
    // GST and TDS: rules, reconciliation and returns in the tax module's streams; deductions, deposits and credit
    // reversals are operations (their journals go through the ops service, the challan through its ext step).
    const tax = new TaxService({ store, gl, parties, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      samePerson: (t, a, b) => identity.isSamePerson(t, a, b) });
    ops.register(taxOperations(tax));
    ops.registerExtension("tax", taxExtension(tax));
    cell.tax = tax;
    // Fixed assets: the register in its own stream; capitalisation, depreciation, impairment, estimates and disposals
    // are operations whose journals carry the asset's id, so the register always ties to the ledger.
    const assets = new AssetService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    ops.register(assetOperations(assets));
    ops.registerExtension("assets", assetExtension(assets));
    cell.assets = assets;
    // Cash position and forecast: restrictions, facilities and forecast assumptions in the cash stream; balances from the
    // GL and bank statements, open items from the subledger. Payment proposals are limited by the bank evidence.
    const cash = new CashService({ store, gl, bank, subledger, tax, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    subledger.cashLimit = (t, b, acc, on) => cash.payable(t, b, acc, on);
    // FIN-AP-05: a supplier payment settles only from the bank statement of a registered account.
    subledger.evidence = {
      registered: (t, b, acc) => bank.registeredGl(t, b, acc),
      cleared: (t, b, acc, j, tx) => bank.clearedOf(t, b, acc, j, tx),
      line: (t, b, id, tx) => bank.lineOf(t, b, id, tx),
      clear: (tx, t, c) => bank.record(tx, t, { bookId: c.bookId, instrument: c.glAccountId, txnId: c.txnId, txnDate: c.txnDate, kind: "return", basis: "user",
        legs: [{ journalId: c.journalId, amount: c.amount }], by: c.by }),
    };
    cash.captureSources = (t, b, ids) => agent.captureSources(t, b, ids);
    cell.cash = cash;
    // Stock: items, locations and movements in the stock stream; receipts, issues, returns, count differences,
    // write-downs and recosting are operations whose journals carry the item and movement ids, so stock ties to the GL.
    const stock = new StockService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    ops.register(stockOperations(stock));
    ops.registerExtension("stock", stockExtension(stock));
    cell.stock = stock;
    // Funds: the fund register and donation receipts in the funds stream; every line names its fund by the dimension
    // fund=<id> (none: the general fund), checked at the ledger. Transfers and grant recognition are operations.
    const funds = new FundsService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    ops.register(fundOperations(funds));
    ops.registerExtension("funds", fundsExtension(funds));
    cell.funds = funds;
    // Borrowings (FIN-CASH-06): loan contracts, rate resets, covenant tests and breach actions in the loans stream; drawdowns,
    // interest accruals, repayments, fees and current maturities are operations whose journals carry loan=<id>.
    const loans = new LoansService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      kpi: async (t, b, id, from, to) => {
        const r = await reporting.fin.kpis(t, b, { from, to, comparative: false, ids: [id] }, { freshness: "any" }).catch(() => null);
        const c = r?.metrics.find((m) => m.id === id)?.current;
        return c?.available ? c.value : null;
      } });
    ops.register(loanOperations(loans));
    ops.registerExtension("loans", loansExtension(loans));
    cell.loans = loans;
    // Investments (FIN-INS-01): instruments, prices and custodian reconciliations in the investments stream; purchases (lots),
    // sales (the lots they consume), income and revaluations are operations whose journals carry instrument=<id>.
    const investments = new InvestmentsService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)) });
    ops.register(investmentOperations(investments));
    ops.registerExtension("investments", investmentsExtension(investments));
    cell.investments = investments;
    // AVM-001: read-only financial boundary; valuation owns preparation, never ledger postings.
    cell.valuation = new ValuationService({ store, guard: identity,
      assertPremium: (t, tx) => identity.assertFeature(t, "valuation", tx),
      access: async (t, tx) => featureAccess(await identity.licence(t, tx), "valuation",
        new Date(o.identity?.now?.() ?? Date.now()).toISOString().slice(0, 10)),
      requireBook: async (t, b) => {
        if (!(await gl.state(t, b)).exists) throw new ValuationError("no_book", "This book does not exist.", 404);
      },
    });
    // Purchasing (FIN-PRC-02/04/05): orders, cancellations and credit notes in the purchasing stream; receipts, three-way
    // matched invoices, releases of held portions and returns are operations whose journals carry po=<order> and poline=<line>.
    const purchasing = new PurchasingService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      items: async (t, b) => new Map([...(await stock.state(t, b)).items.values()].map((i) => [i.itemId, i.inventoryAccount])),
      fxRate: async (t, from, to, date) => ratesLookup(await rates.state(t), from, to, "spot", date),
      requisition: async (t, b, id) => { const r = (await cell.planning.state(t, b)).requests.get(id); return r ? { requestId: r.requestId, status: r.status, accountId: r.accountId, amount: r.amount, description: r.description } : null; } });
    ops.register(purchasingOperations(purchasing, stock));
    ops.registerExtension("purchasing", purchasingExtension(purchasing));
    cell.purchasing = purchasing;
    // Sales invoicing with GST (FIN-REV-03): settings and e-invoice acknowledgements in the sales stream; invoices, credit
    // notes and cancellations are operations whose journals carry salesinv=<invoice>, with stock leaving or returning at cost.
    const sales = new SalesService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      party: async (t, id, date) => { const p = await cell.parties.get(t, id, date); return p ? { name: p.name ?? id, kind: p.kind, gstin: p.taxStatus?.gstin ?? null, creditDays: p.terms?.creditDays ?? null } : null; },
      itemNames: async (t, b) => new Map([...(await stock.state(t, b)).items.values()].map((i) => [i.itemId, i.name])) });
    ops.register(salesOperations(sales, stock));
    ops.registerExtension("sales", salesExtension(sales));
    cell.sales = sales;
    cell.rates = rates;
    // Budgets, spending control and cost allocation: plan versions, requests, transfers and allocation runs in the
    // planning stream; every actual is read from the GL.
    // FIN-PRC-01: purchase order quantity cancelled against a requisition releases that much of its commitment.
    cell.planning = new PlanningService({ store, gl, guard: identity, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      released: async (t, b) => new Map([...requisitionUse(await purchasing.state(t, b)).entries()].map(([id, x]) => [id, x.cancelled])) });
    // Close ↔ bank (FIN-CLS-01/02/04 × FIN-CASH-03): a certified bank reconciliation is the close's bank
    // evidence (task and substantiation), and reopening a period withdraws the reconciliations it cited.
    close.evidence.registerResolver("bank_reconciliation", (ref, q) => bank.closeEvidence(ref, q));
    close.evidence.registerWithdrawer("bank_reconciliation", (tx, q) => bank.withdrawForReopen(tx, q));
    // Mapped statements and KPIs (FIN-RPT-01/02): the book's framework, basis and fiscal year come from the GL's book state.
    reporting.fin.bookInfo = async (t, b) => { const st = await gl.state(t, b); return st.exists ? { ...st.config } : null; };
    reporting.fin.rateTable = async (t) => { const st = await rates.state(t); return (from, to, type, date) => ratesLookup(st, from, to, type, date); };
    ops.register(REPORT_OPERATIONS);
    // Context integrity: standing rules stated in chat become governed proposals (classification rule, POL-900 note), applied by the agent module on a person's commit.
    ops.register(STANDING_RULE_OPERATIONS);
    ops.registerExtension("agent", agent.standingRuleExtension);
    // Context integrity: rejections, corrections and discards above the tenant's SoD limit carry a structured reason.
    const aboveLimit = async (t: string, amount: bigint | null, tx?: Parameters<typeof identity.settings>[1]) => {
      const lim = (await identity.settings(t, tx)).sodLimitPaise;
      if (lim === null) return null;
      if (amount === null) return "an approval limit is set and the amount is not known yet";
      return amount > 0n && amount >= BigInt(lim) ? `the amount is at or above the approval limit of ₹${(BigInt(lim) / 100n).toLocaleString("en-IN")}` : null;
    };
    agent.reasonRequiredAbove = (t, amount, tx) => aboveLimit(t, amount, tx);
    ops.reasonRequiredAbove = (t, amount) => aboveLimit(t, amount);
    // Report ↔ close (FIN-RPT-01 × FIN-CLS-03/04): a period the close workflow has certified is what makes
    // its statements "certified", and a reopen withdraws that; other periods keep the snapshot source.
    reporting.fin.certification = new CloseCertificationSource(close, reporting.fin.certification);
    // Legacy migration: loads go through the GL and the party master under the identity guard; a
    // rehearsal book is load-only, so the ops service refuses every write operation in it (FIN-MIG-03).
    // Migration ↔ bank (FIN-MIG-02 × FIN-CASH-01): go-live bank coverage uses the bank module's verified statement
    // periods for accounts registered there, and the channels' statement-line dates for the others.
    cell.migration = new Migration({ store, gl, parties, guard: identity, stock: { cogsAccount: STOCK_ACCOUNTS[COGS]!, opening: (tx, c, o) => stock.openingStock(tx, c, o), voidOpening: (tx, c, o) => stock.voidOpeningStock(tx, c, o), position: (t, b, pr, d) => stock.position(t, b, pr, d),
  delta: (tx, c, o) => stock.deltaStock(tx, c, o), voidDelta: (tx, c, o) => stock.voidDeltaStock(tx, c, o) }, clock: o.clock ?? (() => new Date().toISOString().slice(0, 10)),
      bankCoverage: async (t, b, accountId, from, to) => {
        const acct = (await bank.accounts(t, b)).find((a) => a.glAccountId === accountId && a.status === "active");
        if (!acct) return null;
        const c = await bank.coverage(t, b, acct.bankAccountId, { from, to });
        return { bankAccountId: acct.bankAccountId, complete: c.complete, gaps: c.gaps, statements: c.statements.length, held: c.held.length };
      } });
    ops.addBookGate(cell.migration.rehearsalGate);
    return cell;
  }

  /** In-process runs: publish everything pending and wait until every module has caught up. */
  /** Workspaces with an approved, live mailbox connector (system connection: sees every workspace; returns names only). */
  async mailboxTenants(): Promise<string[]> {
    const rows = await this.systemSql<{ tenant_id: string }[]>`SELECT tenant_id FROM identity.integrations
      WHERE kind = 'mailbox' AND provider = 'imap' AND removed_at IS NULL AND secret IS NOT NULL
        AND tenant_id NOT IN (SELECT tenant_id FROM keys.shredded) ORDER BY 1`;
    return rows.map((r) => r.tenant_id);
  }

  async settle(): Promise<void> {
    if (!(this.bus instanceof MemoryBus)) throw new Error("settle() is for the in-memory bus; use the relay loop with NATS");
    for (let i = 0; i < 100; i++) {
      const n = await this.relay.drainAll();
      await this.bus.idle();
      if (n === 0) {
        if (this.bus.deadLetters.length) throw new Error(`dead letters: ${this.bus.deadLetters.map((d) => `${d.sub}: ${String(d.error)}`).join("; ")}`);
        return;
      }
    }
    throw new Error("cell did not settle");
  }

  async close() {
    this.relay.stop();
    await this.gl.flushSnapshots();
    await this.bus.close();
    if (this.ownsSystemSql && this.systemSql !== this.sql) await this.systemSql.end({ timeout: 5 });
    if (this.ownsSql) await this.sql.end({ timeout: 5 });
  }
}
