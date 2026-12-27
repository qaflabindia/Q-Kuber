/** Production entry point: one cell process with the NATS bus and the outbox relay. */
import { Dropbox } from "@kuber/migration";
import { mailerFromEnv } from "./mailer.ts";
import { TenantModels, platformPolicyFromEnv } from "./tenant-ai.ts";
import { Evolution } from "./agent/evolution.ts";
import {Orchestrator} from './orchestrator/index.ts';
import { accountingToday } from "@kuber/contracts";
import { readFileSync } from "node:fs";
import { Cell } from "./cell.ts";
import { ensureSystemBooks } from "./system-book.ts";
import { SYSTEM_BOOK } from "@kuber/identity";
import { LocalFileKms } from "@kuber/crypto";
import { Anchorer, anchorFromEnv, type TrustLedger } from "@kuber/anchor";
import { gastiRecorder, startGastiWatchdog } from "./gasti.ts";
import postgres from "postgres";
import { buildServer } from "./server.ts";
import { Copilot } from "./copilot/index.ts";
import { ExternalTools, parseServers } from "./copilot/external.ts";
import { providerFromEnv } from "./copilot/provider.ts";
import { PROCESSING_ENV, countersFromEnv, createGovernance, processingFromEnv } from "./copilot/governance/index.ts";
import { MiddlewareReasoner, reasonerFromEnv } from "./copilot/reasoner.ts";
import { bridgeReasoner } from "./copilot/reasoner-bridge.ts";
import { parseGrants } from "./mcp.ts";
import { classifierFromEnv } from "./llm-classifier.ts";
import { documentExtractorFromEnv } from "./document-extractor.ts";
import { replayStoreFromEnv } from "@kuber/auth/valkey";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing environment variable ${k}`);
  return v;
};

/**
 * Transport security. With KUBER_REQUIRE_TLS=true the core refuses to start unless every link it
 * opens or serves is TLS with certificate verification: fail closed, not warn.
 */
const requireTls = process.env.KUBER_REQUIRE_TLS === "true";
const httpsCfg = process.env.TLS_CERT_FILE && process.env.TLS_KEY_FILE
  ? { cert: readFileSync(process.env.TLS_CERT_FILE), key: readFileSync(process.env.TLS_KEY_FILE) } : undefined;
if (requireTls) {
  const problems = [
    !/[?&]sslmode=verify-full\b/.test(env("DATABASE_URL")) && "DATABASE_URL must use sslmode=verify-full",
    !/[?&]sslmode=verify-full\b/.test(process.env.MIGRATION_URL ?? "?sslmode=verify-full") && "MIGRATION_URL must use sslmode=verify-full",
    !/[?&]sslmode=verify-full\b/.test(process.env.SYSTEM_DATABASE_URL ?? "?sslmode=verify-full") && "SYSTEM_DATABASE_URL must use sslmode=verify-full",
    !env("NATS_URL", "").startsWith("tls://") && "NATS_URL must be tls://",
    !!process.env.VALKEY_URL && !/^(rediss|valkeys):\/\//.test(process.env.VALKEY_URL) && "VALKEY_URL must be rediss:// (TLS)",
    !httpsCfg && "TLS_CERT_FILE and TLS_KEY_FILE are required to serve HTTPS",
  ].filter(Boolean);
  if (problems.length) { console.error(`KUBER_REQUIRE_TLS: refusing to start:\n  ${problems.join("\n  ")}`); process.exit(1); }
}

/**
 * Identity (F01). The BFF signs every request with CORE_AUTH_SECRET (or the file named by
 * CORE_AUTH_SECRET_FILE); without it the core would authenticate nobody, so it does not start.
 * Development sign-in needs KUBER_DEV_SIGNIN=true and is refused when NODE_ENV=production.
 */
const coreAuthSecret = process.env.CORE_AUTH_SECRET_FILE ? readFileSync(process.env.CORE_AUTH_SECRET_FILE, "utf8").trim() : process.env.CORE_AUTH_SECRET;
if (!coreAuthSecret || coreAuthSecret.length < 32) {
  console.error("refusing to start: CORE_AUTH_SECRET (or CORE_AUTH_SECRET_FILE) must hold a secret of at least 32 characters shared with the web tier; run ./scripts/secure-setup.sh");
  process.exit(1);
}
const devSignIn = process.env.KUBER_DEV_SIGNIN === "true";
/** Demo workspaces open to the shared guest Superuser (no passkey): "<tenant>[=<label>],...". */
const guestWorkspaces = (process.env.KUBER_GUEST_WORKSPACES ?? "").split(",").map((w) => w.split("=")[0]!.trim()).filter(Boolean);
if (devSignIn && process.env.NODE_ENV === "production") {
  console.error("refusing to start: KUBER_DEV_SIGNIN=true is for development only and is not allowed with NODE_ENV=production");
  process.exit(1);
}
const origins = env("WEBAUTHN_ORIGIN", "http://localhost:3000").split(",").map((o) => o.trim()).filter(Boolean);
const rpId = env("WEBAUTHN_RP_ID", new URL(origins[0]!).hostname);

/**
 * TAGOF Domain 12 / GEN-04: sending book data to a model needs a recorded processing decision
 * (KUBER_LLM_PROCESSING_APPROVED=<approver>:<YYYY-MM-DD>:<data-location>). A malformed record is a
 * configuration error: refuse to start rather than guess. Absent, every model path stays off.
 */
const processing = processingFromEnv();
if (!processing.ok && processing.configured) { console.error(`refusing to start: ${processing.reason}`); process.exit(1); }

// ORG-08: the deployment's own model key serves a workspace only when the operator switches the platform
// fallback on (KUBER_LLM_PLATFORM_FALLBACK=on); otherwise each workspace uses its own provider (Settings → Admin).
const platformPolicy = platformPolicyFromEnv();
const classifier = platformPolicy.llmFallback ? classifierFromEnv() : undefined;
const documentExtractor = platformPolicy.llmFallback ? documentExtractorFromEnv() : undefined;
const cell = await Cell.start({
  databaseUrl: env("DATABASE_URL"),
  migrationUrl: process.env.MIGRATION_URL,
  appRole: process.env.APP_ROLE,
  systemDatabaseUrl: process.env.SYSTEM_DATABASE_URL,
  systemRole: process.env.SYSTEM_ROLE ? { name: process.env.SYSTEM_ROLE, password: process.env.SYSTEM_DB_PASSWORD } : undefined,
  cellId: env("CELL_ID", "local"),
  bus: { natsUrl: env("NATS_URL", "nats://localhost:4222"), caFile: process.env.NATS_TLS_CA, token: process.env.NATS_TOKEN, retentionDays: Number(env("KUBER_BUS_RETENTION_DAYS", "7")) },
  policyDir: env("POLICY_DIR", "./policies"),
  // No unencrypted mode: without a master key the core does not start.
  kms: LocalFileKms.load(env("KUBER_MASTER_KEY_FILE"), { strictPermissions: process.env.KUBER_KEY_FILE_STRICT !== "false" }),
  legacy: process.env.KUBER_LEGACY_PLAINTEXT === "allow" ? "allow" : "reject",
  poolSize: Number(env("DB_POOL", "20")),
  classifier,
  documentExtractor,
  identity: { rpId, origins, rpName: env("WEBAUTHN_RP_NAME", "Q-Kuber"), devSignIn, guestWorkspaces },
});
const relay = cell.relay.run();
// INT-ANCHOR-01: anchor every tenant's chain heads on the distributed ledger (KUBER_ANCHOR=fabric).
const anchorCfg = await anchorFromEnv(cell.cellId);
const anchorSql = anchorCfg ? postgres(env("SYSTEM_DATABASE_URL"), { max: 2, onnotice: () => undefined }) : null;
if (anchorCfg && anchorSql) {
  cell.anchorer = new Anchorer({ sql: anchorSql, provider: anchorCfg.provider, namespace: anchorCfg.namespace, log: (l) => console.log(JSON.stringify(l)) });
  cell.anchorer.start(anchorCfg.intervalMs);
}
// GASTI (the LENS agentic trust layer): every event becomes a signed agent trust receipt on the same ledger.
if (anchorCfg && anchorSql && process.env.KUBER_GASTI !== "off") {
  const gastiSql = postgres(env("SYSTEM_DATABASE_URL"), { max: 3, onnotice: () => undefined });
  const log = (l: Record<string, unknown>) => console.log(JSON.stringify(l));
  cell.gasti = gastiRecorder(cell.store, gastiSql, anchorCfg.provider as unknown as TrustLedger, log);
  cell.gasti.start(Number(process.env.KUBER_GASTI_INTERVAL_SECONDS ?? "5") * 1000);
  startGastiWatchdog(cell.gasti, gastiSql, Number(process.env.KUBER_GASTI_WATCHDOG_SECONDS ?? "300") * 1000, log);
}
console.log(`GASTI trust receipts: ${cell.gasti ? "on (one signed receipt per event; watchdog every " + (process.env.KUBER_GASTI_WATCHDOG_SECONDS ?? "300") + "s)" : "off"}`);
console.log(`ledger anchoring: ${anchorCfg ? `${anchorCfg.provider.name}, namespace ${anchorCfg.namespace}, every ${anchorCfg.intervalMs / 1000}s` : "off (run scripts/ledger-setup.sh, or set KUBER_ANCHOR=fabric)"}`);
const clock = () => accountingToday();
const external = new ExternalTools(parseServers(process.env.KUBER_MCP_SERVERS), (tenant, credential, endpoint, book) => processing.ok
  ? cell.identity.resolveConnectorCredential(tenant, credential, { endpoint, book, modelLocation: processing.approval.location }) : Promise.resolve(null));

const mcpGrants = parseGrants(process.env.KUBER_MCP_TOKENS);
// Replay protection shared by every core instance (Valkey) when VALKEY_URL is set; otherwise in-process.
const replay = replayStoreFromEnv();
// The governance layer loads only hash-locked prompts, register and patterns (agent/prompts.lock.json): refuse to start otherwise.
const governance = createGovernance(cell, { counters: countersFromEnv() });
// Model steps go to the Python DSPy middleware (AGENT_MW_URL); a direct provider only outside production (agent design 7.1).
// The operator's record (KUBER_LLM_PROCESSING_APPROVED) switches on the PLATFORM's model; a workspace's own provider runs
// under that workspace's own processing approval (Settings → Admin), sent with each call (ORG-08). Workspace providers can
// be forbidden for the whole deployment with KUBER_LLM_TENANT_PROVIDERS=off.
const mw = reasonerFromEnv();
const platformReasoner = mw && process.env[PROCESSING_ENV] ? bridgeReasoner(mw) : null;   // no operator record: no platform model (TAGOF Domain 12)
// AGT-34: each workspace's approved compiled programs travel with its middleware calls (set before any per-workspace copy).
const evolution = new Evolution(cell, { optimizerFor: async (tenant) => {
  const m = await tenantModels.middlewareFor(tenant);
  if (!m) return null;
  const ctx = (t: string) => ({ tenant: t, principal: "agent:copilot" });
  return { start: (t, payload) => m.optimizeStart(ctx(t), payload as never), status: async (t, job) => (await m.optimizeStatus(ctx(t), job)) as never };
} });
if (mw instanceof MiddlewareReasoner) mw.useArtifacts({ for: (t, p) => evolution.activeArtifact(t, p) as never });
const tenantModels = new TenantModels(cell, { middleware: mw instanceof MiddlewareReasoner ? mw : null, platform: platformReasoner, policy: platformPolicy });
cell.agent.resolveLlm = (t) => tenantModels.classifierFor(t);
cell.agent.resolveDocumentExtractor = (t) => tenantModels.extractorFor(t);
const copilot = new Copilot(cell, platformReasoner, external, clock, governance, { reasonerFor: (t) => tenantModels.reasonerFor(t) });
console.log(`copilot: ${platformPolicy.tenantProviders === false ? "workspace providers off (KUBER_LLM_TENANT_PROVIDERS=off)" : mw instanceof MiddlewareReasoner ? `each workspace's own provider through ${mw.name}, under its own processing approval` : "rules only for workspace providers (no AGENT_MW_URL)"}; platform model for workspaces without one: ${platformPolicy.llmFallback ? (platformReasoner ? "on (KUBER_LLM_PLATFORM_FALLBACK=on)" : "on but no KUBER_LLM_PROCESSING_APPROVED, so none") : "off"}`);
const orchestrator=new Orchestrator(cell,async(task,signal,onProgress,context)=>copilot.ask(
  {tenant:task.row.tenant_id,book:task.row.book_id,principal:task.row.principal},
  task.input.source === "voice" ? task.input.goal : task.input.goal+"\n\nCurrent persistent project: "+task.row.project,task.input.history,
  {accounting:task.input.accounting,mode:task.input.mode,source:task.input.source,sessionId:task.row.task_id,project:task.row.project,signal,onProgress,budget:task.input.mode==="administration"?"job":"task",resume:context.resume,stopRequested:context.stopRequested,canSpawn:context.canSpawn,messages:context.messages,retry:context.retry}),Number(env('KUBER_ORCHESTRATOR_CONCURRENCY','4')));
copilot.useExperience(evolution);
const app = buildServer(cell, { evolution, orchestrator,copilot, mcpGrants, clock, https: httpsCfg, auth: { secret: coreAuthSecret, replay }, governance, tenantModels, platformPolicy });
console.log(`classifier: ${classifier ? classifier.name : "rules, history and keywords (set KUBER_LLM_CLASSIFY=on for the LLM step)"}`);
console.log(`document understanding: ${documentExtractor ? "on (KUBER_LLM_DOCUMENTS=on)" : "off (scanned documents are kept, not read; set KUBER_LLM_DOCUMENTS=on)"}`);
console.log(`replay protection: ${replay.kind === "valkey" ? "shared (Valkey)" : "in-process (single instance)"}`);
console.log(`copilot rate limits (TOL-07): ${process.env.VALKEY_URL || process.env.REDIS_URL ? "shared across instances (Valkey), per-process while Valkey is unreachable" : "in-process (single instance)"}`);
{ const mailer = (() => { try { return mailerFromEnv(process.env, rpId); } catch { return null; } })();
  console.log(`mail (ORG-07/09): each workspace's own service (Settings → Admin); platform service for workspaces without one: ${!platformPolicy.mailFallback ? "off (KUBER_MAIL_PLATFORM_FALLBACK=off)" : mailer ? mailer.name : "none configured (KUBER_MSG91_* or KUBER_SMTP_URL)"}; links to ${process.env.KUBER_PUBLIC_URL || origins[0]}`); }
console.log(`sign-in: passkeys (relying party ${rpId}, origins ${origins.join(", ")})${devSignIn ? "; DEVELOPMENT SIGN-IN ENABLED (KUBER_DEV_SIGNIN=true): anyone can claim an empty workspace by name" : ""}`);
if (guestWorkspaces.length) console.log(`demo guest sign-in: ${guestWorkspaces.join(", ")} (anyone may enter these workspaces as superuser:guest, without a passkey)`);
console.log(`model processing (${PROCESSING_ENV}): ${processing.ok ? `approved by ${processing.approval.approver} on ${processing.approval.date}, data location ${processing.approval.location}` : "not approved; no book data is sent to a model"}`);
console.log(`copilot: ${copilot.engine}; MCP server: ${mcpGrants.size ? `/mcp (${mcpGrants.size} token(s))` : "off (set KUBER_MCP_TOKENS)"}`);
{ const opened = await ensureSystemBooks(cell);   // the System Owner's "Q-Kuber" book in each instance-operator workspace
  console.log(`system book "${SYSTEM_BOOK}": ${cell.instanceOperators.length ? (opened.length ? `opened in ${opened.join(", ")}` : "present") : "no instance operators"}`); }
await orchestrator.start();
evolution.start();
// The SFTP drop (customers whose IT will not allow the Tally connector): a watcher imports completed, hash-checked files from the drop folder.
if (process.env.KUBER_DROP_DIR) {
  const drop = new Dropbox(cell.migration, process.env.KUBER_DROP_DIR, { quietMs: Number(env("KUBER_DROP_QUIET_SECONDS", "60")) * 1000 });
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { for (const r of await drop.scanOnce()) if (r.outcome === "imported" || r.outcome === "quarantined") console.log(JSON.stringify({ drop: r.outcome, tenant: r.tenant, project: r.project, reason: r.reason ?? null })); }
    catch (e) { console.error("drop scan failed:", e instanceof Error ? e.message : "error"); } finally { busy = false; }
  }, Number(env("KUBER_DROP_INTERVAL_SECONDS", "30")) * 1000).unref();
  console.log(`SFTP drop: watching ${process.env.KUBER_DROP_DIR}`);
}
await app.listen({ port: Number(env("PORT", "8080")), host: "0.0.0.0" });
console.log(`kuber core: cell ${cell.cellId} listening (${httpsCfg ? "https" : "http"}; data encrypted with ${cell.keyring.kms.name} KMS)`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.log("shutting down");
  orchestrator.stop();
  evolution.stop();
  await app.close();
  cell.relay.stop();
  await relay;
  await cell.anchorer?.stop();
  await cell.anchorer?.provider.close();
  await anchorSql?.end({ timeout: 5 });
  await cell.close();
  await replay.close?.();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
