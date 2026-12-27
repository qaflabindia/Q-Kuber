import { ValuationError } from "@kuber/valuation";
import { EngineWorkMemory } from "./agent/work-memory.ts";
import { registerValuationRoutes } from "./valuation-routes.ts";
import {randomBytes,randomUUID} from 'node:crypto';
/** AGT-38: header of an in-process read by the skill runtime (a one-use ticket; see buildServer). */
const INTERNAL_READ_HEADER = "x-kuber-internal-read";
import {Orchestrator,TaskInput} from './orchestrator/index.ts';
import { Usage } from './agent/usage.ts';
import {InlineGate,continueSuggestion,goalOf,offerBackground,routeChat,type ChatRoute} from './agent/chat-routing.ts';
import {Collaboration} from './agent/collab.ts';
import {inbox} from './agent/inbox.ts';
import {Changes} from './agent/changes.ts';
import {Schedules} from './agent/schedules.ts';
import {Triggers} from './agent/triggers.ts';
import {Conversations} from './agent/conversations.ts';
import {Notifications} from './agent/notifications.ts';
import {TaskThread} from './agent/task-thread.ts';
import {Capabilities} from './agent/capabilities.ts';
import {Evolution,PROGRAMS} from './agent/evolution.ts';
import {WorkspaceSkills} from './agent/workspace-skills.ts';
import {ScheduleInput} from './agent/runtime-tools.ts';
import {resolveAgentMode} from './capabilities/agent-mode.ts';
import {instanceStatus,prepareInstanceAction,decideInstanceAction} from './capabilities/instance.ts';
import {centreCatalogue,configureCentre,centreReport,CentreKind} from './capabilities/centres.ts';
import {capabilityCommand} from './capabilities/intent.ts';
import {developmentStatus} from './capabilities/development.ts';
/**
 * Core HTTP API. Commands are validated at the edge with Zod, then handed to the owning module.
 * Ingestion is asynchronous (202 Accepted): results arrive as events and read models.
 *
 * Authentication (F01): identity headers are not trusted. The backend-for-frontend signs every
 * request with a short-lived assertion (@kuber/auth: HMAC over method, path, body hash, tenant,
 * principal, time and nonce, keyed by CORE_AUTH_SECRET); requests that are unsigned, altered,
 * stale or replayed are refused with 401 before any handler runs. The asserted principal must
 * then be an active member of the tenant (identity module), and each route names the action it
 * performs, checked against the member's role and book scope (F02); operations additionally pass
 * the ops guard (maker-checker). Passkey ceremonies run here too: the core holds the credentials.
 *
 * Sessions: an assertion that names a principal must carry its web session id (sid); a session
 * revoked at sign-out (POST /v1/tenants/:tenant/sessions/revoke), or bound at sign-in to a passkey
 * that has since been revoked, is refused with 401. Nonces are claimed in the ReplayStore given
 * (shared Valkey with several instances; in-process by default).
 */
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { AUTH_HEADER, AuthError, ReplayCache, ReplayStoreUnavailable, authKey, stepUpFresh, verifyRequestAsync, type Claims, type ReplayStore } from "@kuber/auth";
import { RateLimiter, type Limit } from "@kuber/auth/rate-limit";
import { DEVICE_AUTH_HEADER, verifyDeviceRequest } from "@kuber/auth/device";
import { registerDeviceRoutes } from "./device-routes.ts";
import { registerConnectorRoutes } from "./connector-routes.ts";
import { registerRecoveryRoutes } from "./recovery-routes.ts";
import { registerDemoContactRoutes } from "./demo-contact-routes.ts";
import { whatsappFromEnv, type WhatsAppSender } from "./whatsapp.ts";
import { mailerFromEnv, type Mailer } from "./mailer.ts";
import { TenantMail } from "./tenant-mail.ts";
import { TenantModels, platformPolicyFromEnv, type PlatformAiPolicy } from "./tenant-ai.ts";
import { registerTenantKeyRoutes } from "./tenant-key-routes.ts";
import { registerSnapshotRoutes } from "./snapshot-routes.ts";
import { registerIntegrationRoutes } from "./integration-routes.ts";
import { TenantOtp } from "./tenant-otp.ts";
import { MailboxConnector, type MailboxOpener } from "./mailbox.ts";
import { registerBlogRoutes } from "./blog.ts";
import { isPlatformOperator, registerAdminRoutes } from "./admin-routes.ts";
import { ACTIONS, AccessDenied, IdentityError, LEGACY_ALIASES, PERSON_ROLES, can, inScope, readsBook, type Action, type Member, type SigningIntent } from "@kuber/identity";
import type { CommandSignature, SignedAction } from "@kuber/contracts";
import type { TransactionSql } from "postgres";
import { z, ZodError } from "zod";
import { ExtractedDocument, accountingPeriod, accountingToday, filterFromParams, normaliseViewQuery, fiscalCalendarOf, Account, BankDetails, BookPurpose, DecisionReason, Id, IsoDate, PartyKind, PartyTerms, Principal, TaxStatus, parseAmount, stableId, uuid, type Line } from "@kuber/contracts";
import { CommandConflict, ConcurrencyError, GuardDenied } from "@kuber/eventstore";
import { DomainError, type BookCommand, type BookState } from "@kuber/gl";
import { AgentError, VoiceConsentError, VoiceInterruptionError, VoiceProviderError, voiceServiceFromEnv, type VoiceService } from "@kuber/agent";
import { IncidentError, OpsError, ScheduleError, financialYear, fiscalStart } from "@kuber/ops";
import { DAYBOOK_MAX_PAGE, StaleReportError, type ReportBasis, type ReportOptions } from "@kuber/reporting";
import { ModelExtraction, toExtractedDocument } from "./document-extractor.ts";
import { DOCUMENT_CONTENT_TYPES, IngestionError, isDocumentContentType } from "@kuber/channels";
import type { Cell } from "./cell.ts";
import { registerUiWikiRoutes } from "./ui-wiki.ts";
import { canSeedLanguages, registerUiSeedRoutes } from "./ui-seed.ts";
import { Copilot } from "./copilot/index.ts";
import { registerVoiceRoutes } from "./voice-routes.ts";
import { financeReview } from "./finance-review.ts";
import { registerSkillRoutes } from "./skills/routes.ts";
import { collectMetrics, metricsAuthorized, renderPrometheus } from "./metrics.ts";
import { auditCertificate } from "@kuber/anchor";
import { HELP, HELP_GROUPS, suppliedExample } from "./copilot/router.ts";
import { attentionCounts, journalLifecycle } from "./agent-tools.ts";
import { authenticate as mcpAuthenticate, registerMcp } from "./mcp.ts";
import { PAYWALL, personalRoute, premiumActive, premiumRequest, upgradeReply } from "./community.ts";
import { razorpayFromEnv, registerSubscriptionRoutes, type PaymentGateway } from "./subscription-routes.ts";
import { registerFinRoutes } from "./fin-routes.ts";
import { registerPortalRoutes } from "./portal-routes.ts";
import { createGovernance, type KuberGovernance } from "./copilot/governance/index.ts";
import { registerAgentRoutes } from "./copilot/governance/routes.ts";
import { registerGroupRoutes } from "./group-routes.ts";
import { zteRoutes } from "./zte/routes.ts";
import { registerReportRoutes } from "./report-routes.ts";
import { ConsolidationError } from "@kuber/consolidation";
import { CloseError } from "@kuber/close";
import { registerCloseRoutes } from "./close-routes.ts";
import { BankError } from "@kuber/bank";
import { registerBankRoutes } from "./bank-routes.ts";
import { SubledgerError } from "@kuber/subledger";
import { registerSubledgerRoutes } from "./subledger-routes.ts";
import { TaxError } from "@kuber/tax";
import { registerTaxRoutes } from "./tax-routes.ts";
import { AssetError } from "@kuber/assets";
import { registerAssetRoutes } from "./asset-routes.ts";
import { CashError } from "@kuber/cash";
import { registerCashRoutes } from "./cash-routes.ts";
import { PlanningError } from "@kuber/planning";
import { registerPlanningRoutes } from "./planning-routes.ts";
import { StockError } from "@kuber/stock";
import { registerStockRoutes } from "./stock-routes.ts";
import { FundError } from "@kuber/funds";
import { registerFundRoutes } from "./fund-routes.ts";
import { LoanError } from "@kuber/loans";
import { registerLoanRoutes } from "./loan-routes.ts";
import { InvestmentError } from "@kuber/investments";
import { registerInvestmentRoutes } from "./investment-routes.ts";
import { PurchasingError } from "@kuber/purchasing";
import { registerPurchasingRoutes } from "./purchasing-routes.ts";
import { registerQuantumRoutes } from "./quantum-routes.ts";
import { SalesError } from "@kuber/sales";
import { registerSalesRoutes } from "./sales-routes.ts";
import { registerRatesRoutes } from "./rates-routes.ts";
import { RatesError } from "@kuber/rates";
import { MigrationError } from "@kuber/migration";
import { registerMigrationRoutes } from "./migration-routes.ts";
import { SigningRequest, actionLabel, amountReason, draftIntent, goLiveIntent, lockIntent, planIntent, ratifyIntent } from "./signing.ts";
import type { Who } from "./tools.ts";

export interface ServerOptions {
  orchestrator?:Orchestrator;
  /** AGT-36: admission for inline chat answers (default: from KUBER_INLINE_CHAT_* and the machine's load). */
  inlineGate?:InlineGate;
  copilot?: Copilot; mcpGrants?: Map<string, Who>; clock?: () => string; https?: { key: Buffer; cert: Buffer };
  /** Governed speech-to-text/text-to-speech boundary. Defaults to the configured OpenAI/Sarvam service. */
  voice?: VoiceService;
  /** The copilot's governance layer (TAGOF); created from the repository's agent/ directory when absent. */
  governance?: KuberGovernance;
  /** Community and Premium editions: refuse Premium work to unlicensed workspaces (default KUBER_COMMUNITY_EDITION=on). */
  community?: boolean;
  /** Subscription payments (default: Razorpay from the environment; null: enquiries only). */
  payments?: PaymentGateway | null;
  /** Shared secret with the BFF (CORE_AUTH_SECRET). Without it every /v1 request is refused. */
  auth?: { secret: string | Buffer; issuers?: string[]; replay?: ReplayStore };
  /**
   * Rate limits (security review 1.2): per signed-in person for model-spending and writing calls, and per client address
   * for floods and repeated authentication failures. On unless `false`. `trustProxy` (default KUBER_TRUST_PROXY, CIDRs)
   * lets the client address come from X-Forwarded-For when the request arrives through that reverse proxy.
   */
  rateLimits?: false | { limiter?: RateLimiter; limits?: Partial<typeof CORE_LIMITS> };
  trustProxy?: string;
  /** Bearer token for GET /metrics (default: KUBER_METRICS_TOKEN, at least 16 characters). Without one the route does not exist. */
  metricsToken?: string;
  /** ORG-07: outbound email for account reset (default: KUBER_SMTP_URL; null: reset by email is not offered). */
  mailer?: Mailer | null;
  /** WhatsApp for the demo organisations' code (default: from KUBER_MSG91_WA_*); null: email only. */
  demoWhatsApp?: WhatsAppSender | null;
  /** Where emailed links point (default: KUBER_PUBLIC_URL, else the first passkey origin). */
  publicUrl?: string;
  /** ORG-14: self sign-up starts with an emailed link (default: whenever there is platform mail; KUBER_SIGNUP_EMAIL_FIRST=off switches it off). */
  signupEmailFirst?: boolean;
  /** ORG-08: per-workspace model clients (default: from the copilot's platform reasoner and KUBER_LLM_PLATFORM_FALLBACK). */
  tenantModels?: TenantModels;
  /** ORG-08/09: platform fallback policy (default: from the environment). */
  platformPolicy?: PlatformAiPolicy;
  /** ORG-08/09: outbound calls for the connection checks, and DNS (tests). */
  integrationFetch?: typeof fetch;
  /** The workspaces' OTP service (tests pass one to read what was sent). */
  tenantOtp?: TenantOtp;
  integrationResolve?: (host: string) => Promise<string[]>;
  /** The approved mailbox connector (tests pass their own, or replace how a mailbox is opened). */
  mailbox?: MailboxConnector;
  mailboxOpener?: MailboxOpener;
  /** Minutes between mailbox reads; 0 switches the timer off. Default KUBER_MAILBOX_POLL_MINUTES or 15. */
  mailboxPollMinutes?: number;
  /** AGT-32..36: learning from experience (default: capture and curation only, no optimiser). */
  evolution?: Evolution;
}

/** A client's idempotency key: opaque, bounded, printable. */
const CommandKey = z.string().min(1).max(200).regex(/^[\x21-\x7e]+$/, "printable ASCII, no spaces");

const today = () => new Date().toISOString().slice(0, 10);

const ApiLine = z.object({
  accountId: z.string(), debit: z.string().optional(), credit: z.string().optional(),
  partyId: z.string().optional(), dimensions: z.record(z.string(), z.string()).optional(),
}).refine((l) => !!l.debit !== !!l.credit, "each line needs exactly one of debit or credit");

const toLine = (l: z.infer<typeof ApiLine>): Line => ({
  accountId: l.accountId, amount: (l.debit ? parseAmount(l.debit) : -parseAmount(l.credit!)).toString(),
  ...(l.partyId ? { partyId: l.partyId } : {}), dimensions: l.dimensions ?? {},
});

/** Core rate limits. Model calls cost money per call; writes are generous; the address limits guard the public /v1 edge. */
export const CORE_LIMITS = {
  model: { max: 30, windowMs: 60_000 },
  write: { max: 300, windowMs: 60_000 },
  address: { max: 1200, windowMs: 60_000 },
  authFailures: { max: 60, windowMs: 10 * 60_000 },
} satisfies Record<string, Limit>;
/** Routes whose calls go to a model (the copilot, tasks, voice, document reading). */
const MODEL_ROUTE = /^\/v1\/tenants\/:tenant\/books\/:book\/(copilot|orchestrator|documents|voice\/)/;

export function buildServer(cell: Cell, opts: ServerOptions = {}): FastifyInstance {
  const trustProxy = (opts.trustProxy ?? process.env.KUBER_TRUST_PROXY) || false;
  // Fastify's overloads differ for http and https; the instance API used below is the same.
  const app = (opts.https
    ? Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, trustProxy, https: { ...opts.https, minVersion: "TLSv1.2" } })
    : Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024, trustProxy })) as unknown as FastifyInstance;
  const clock = opts.clock ?? (() => accountingToday());
  const copilot = opts.copilot ?? new Copilot(cell, null, null, clock);
  const evolution = opts.evolution ?? new Evolution(cell);
  copilot.useExperience(evolution);
  const voice = opts.voice ?? voiceServiceFromEnv();
  // AGT-38: the skill runtime reads Q-Kuber's own GET routes as the person, in process. Each internal read carries a
  // one-use ticket from this process's memory (never on the network); the route then authorizes the person as usual.
  const readRoutes: string[] = [];
  app.addHook("onRoute", (r) => { const m = Array.isArray(r.method) ? r.method : [r.method]; if (m.includes("GET") && r.url.startsWith("/v1/tenants/:tenant/")) readRoutes.push(r.url); });
  const internalSecret = randomBytes(32).toString("base64url");
  const internalReads = new Map<string, { tenant: string; principal: string; path: string; method: string }>();
  copilot.useApiReader(async ({ tenant, principal, path }) => {
    const ticket = randomBytes(18).toString("base64url");
    internalReads.set(ticket, { tenant, principal, path, method: "GET" });
    try {
      const r = await app.inject({ method: "GET", url: path, headers: { [INTERNAL_READ_HEADER]: `${internalSecret}.${ticket}` } });
      return { status: r.statusCode, body: r.body.slice(0, 2_000_000) };
    } finally { internalReads.delete(ticket); }
  }, () => [...new Set(readRoutes)].sort());
  // AGT-39: drafts the agent prepares as the person (agent/draft-actions.md): one-use ticket bound to method and path.
  // AGT-40: work memory (Agent Memory Core engine over stdio); off unless provisioned.
  copilot.useWorkMemory(EngineWorkMemory.fromEnv());
  copilot.useApiWriter(async ({ tenant, principal, method, path, body }) => {
    const ticket = randomBytes(18).toString("base64url");
    internalReads.set(ticket, { tenant, principal, path, method });
    try {
      const r = await app.inject({ method, url: path, payload: JSON.stringify(body ?? {}), headers: { "content-type": "application/json", [INTERNAL_READ_HEADER]: `${internalSecret}.${ticket}` } });
      return { status: r.statusCode, body: r.body.slice(0, 200_000) };
    } finally { internalReads.delete(ticket); }
  });
  app.addContentTypeParser("text/csv", { parseAs: "string" }, (_req, body, done) => done(null, body));

  // ---------------------------------------------------------------- authentication (F01)
  const key = opts.auth ? authKey(opts.auth.secret) : null;
  const replay: ReplayStore = opts.auth?.replay ?? new ReplayCache();
  const rawBodies = new WeakMap<FastifyRequest, Buffer>(), claimsOf = new WeakMap<FastifyRequest, Claims>();
  /** The paired device that signed this request, when one did (@kuber/auth/device). */
  const deviceOf = new WeakMap<FastifyRequest, string>();
  const signed = (url: string) => url.startsWith("/v1/");
  // Keep the exact body bytes: the assertion covers their hash, not a re-serialization.
  app.addHook("preParsing", async (req, _reply, payload) => {
    if (!signed(req.url)) return payload;
    const chunks: Buffer[] = [];
    const limit = req.routeOptions.bodyLimit;
    let length = 0;
    const tooLarge = () => new IdentityError("payload_too_large", "Request body exceeds the route size limit", 413);
    if (Number(req.headers["content-length"]) > limit) throw tooLarge();
    // Bound the copy used for authentication before Fastify's parser sees the replay stream.
    for await (const chunk of payload.iterator({ destroyOnReturn: false })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > limit) throw tooLarge();
      chunks.push(bytes);
    }
    const raw = Buffer.concat(chunks, length);
    rawBodies.set(req, raw);
    const again = Readable.from([raw]) as Readable & { receivedEncodedLength?: number };
    again.receivedEncodedLength = raw.length;
    return again;
  });
  app.addHook("preHandler", async (req) => {
    if (!signed(req.url)) return;
    const tenant = (req.params as { tenant?: string }).tenant;
    // A paired device (Phase 3: native apps) signs with its own keypair instead of the shared
    // secret; the principal it acts as comes from its own paired-member row, never from its
    // claims, so a compromised device cannot assert a different principal (@kuber/auth/device).
    const internal = req.headers[INTERNAL_READ_HEADER];
    if (internal !== undefined) {
      const [secret, ticket] = String(internal).split(".");
      const r = ticket ? internalReads.get(ticket) : undefined;
      internalReads.delete(ticket ?? "");
      if (secret !== internalSecret || !r || req.method !== r.method || req.url !== r.path || tenant !== r.tenant) throw new AuthError("unauthenticated", "invalid internal read");
      const now = Math.floor(Date.now() / 1000);
      claimsOf.set(req, { v: 1, iss: "kuber-core", aud: "kuber-core", tenant: r.tenant, principal: r.principal, sid: null, method: r.method, path: r.path, bh: "", iat: now, exp: now + 30, nonce: ticket! } as Claims);
      return;
    }
    const deviceHeader = req.headers[DEVICE_AUTH_HEADER];
    if (deviceHeader !== undefined) {
      const { claims: c0, deviceId } = await verifyDeviceRequest(replay, { header: deviceHeader, method: req.method, path: req.url, body: rawBodies.get(req) ?? null,
        publicKey: (t, id) => cell.identity.devicePublicKey(t, id) });
      if (tenant === undefined || c0.tenant !== tenant) throw new AccessDenied("the assertion is for another workspace");
      const member = await cell.identity.deviceMember(tenant, deviceId);
      if (!member) throw new AuthError("unauthenticated", "this device is not paired to an active member");
      claimsOf.set(req, { ...c0, principal: member.principal, sid: null });
      deviceOf.set(req, deviceId);
      return;
    }
    if (!key) throw new AuthError("unauthenticated", "core request authentication is not configured (CORE_AUTH_SECRET)");
    const c = await verifyRequestAsync(key, replay, { header: req.headers[AUTH_HEADER], method: req.method, path: req.url, body: rawBodies.get(req) ?? null, issuers: opts.auth?.issuers });
    if (tenant === undefined || c.tenant !== tenant) throw new AccessDenied("the assertion is for another workspace");
    // A signed-in person's request is made for one web session, which must not have been signed out.
    if (c.principal !== null) {
      if (!c.sid) throw new AuthError("no_session", "a signed-in request must carry its session id");
      if (!(await cell.identity.sessionActive(tenant, c.sid, c.principal))) throw new AuthError("session_revoked", "this session has been signed out");
    }
    claimsOf.set(req, c);
  });
  // Editions: the server decides what an unlicensed (Community) workspace may do, whatever the interface shows.
  // This covers people, paired devices, the assistant's internal reads and writes, and MCP tokens.
  const community = opts.community ?? process.env.KUBER_COMMUNITY_EDITION === "on";
  /** Community requests that passed the paywall: the assistant limits its own tools for these. */
  const freeRequests = new WeakSet<FastifyRequest>();
  if (community) app.addHook("preHandler", async (req, reply) => {
    const mcp = req.method === "POST" && req.routeOptions.url === "/mcp" ? mcpAuthenticate(opts.mcpGrants ?? new Map(), req.headers.authorization) : null;
    const c = claimsOf.get(req);
    const tenant = mcp ? mcp.tenant : c?.principal ? c.tenant : null;   // sign-in ceremonies have nobody signed in yet
    if (!tenant || premiumActive(await cell.identity.licence(tenant), clock())) return;
    if (mcp || !personalRoute(req.method, req.routeOptions.url ?? "", req.params as Record<string, string>, req.body)) return reply.code(402).send(PAYWALL);
    freeRequests.add(req);
  });
  if (opts.rateLimits !== false) {
    const limiter = opts.rateLimits?.limiter ?? new RateLimiter(), L = { ...CORE_LIMITS, ...opts.rateLimits?.limits };
    const refuse = (reply: FastifyReply, retryAfter: number, who: string) => reply.code(429).header("retry-after", String(retryAfter))
      .send({ error: "rate_limited", message: `Too many requests ${who}. Wait ${retryAfter} s and try again.` });
    // Before authentication: an address that floods, or keeps failing authentication, is refused cheaply. Only for
    // requests that came through the reverse proxy (the public /v1 edge, e.g. the iPhone app): the web tier's own calls
    // all share its address, and a signed-out session's 401 must not block every other person behind it.
    const viaProxy = (req: FastifyRequest) => req.headers["x-forwarded-for"] !== undefined;
    app.addHook("onRequest", async (req, reply) => {
      if (!signed(req.url) || !viaProxy(req)) return;
      const blocked = limiter.peek(`authfail|${req.ip}`, L.authFailures);
      if (!blocked.ok) return refuse(reply, blocked.retryAfter, "that failed authentication from this address");
      const v = limiter.hit(`address|${req.ip}`, L.address);
      if (!v.ok) return refuse(reply, v.retryAfter, "from this address");
    });
    app.addHook("onResponse", async (req, reply) => { if (signed(req.url) && viaProxy(req) && reply.statusCode === 401) limiter.hit(`authfail|${req.ip}`, L.authFailures); });
    // After authentication: per person, for calls that spend model money and for writes.
    app.addHook("preHandler", async (req, reply) => {
      const c = claimsOf.get(req);
      if (!c?.principal || req.headers[INTERNAL_READ_HEADER] !== undefined || req.method === "GET" || req.method === "HEAD") return;
      const cls = MODEL_ROUTE.test(req.routeOptions.url ?? "") ? "model" : "write";
      const v = limiter.hit(`${cls}|${c.tenant}|${c.principal}`, L[cls]);
      if (!v.ok) return refuse(reply, v.retryAfter, cls === "model" ? "to the assistant" : "from you");
    });
  }
  if (replay.prune) {
    const pruner = setInterval(() => replay.prune!(), 60_000);
    pruner.unref();
    app.addHook("onClose", async () => clearInterval(pruner));
  }

  /**
   * The authenticated principal, authorized for `action`: an active member whose role allows it,
   * within book scope (the route's :book unless given; `allBooks` for tenant-wide resources).
   */
  const who = async (req: FastifyRequest, action: Action, scope: { book?: string; allBooks?: boolean } = {}) => {
    const c = claimsOf.get(req);
    if (!c?.tenant) throw new AuthError("unauthenticated", "request is not authenticated");
    if (!c.principal) throw new AuthError("unauthenticated", "this request needs a signed-in person");
    const principal = Principal.parse(c.principal);
    const book = scope.book ?? (req.params as { book?: string }).book;
    const member = await cell.identity.authorize(c.tenant, principal, action, { ...scope, ...(book !== undefined ? { book } : {}) });
    return { tenant: c.tenant, principal, member };
  };

  // ---------------------------------------------------------------- signed commands (design 14.4, 16.4)
  /**
   * How a high-risk command is confirmed. With `assertion` (the device's passkey signature over the
   * command digest, from POST …/signing/options): a verifier the command runs in its own
   * transaction, which consumes the signing request and returns what the command's event stores.
   * Without one: only the DEVELOPMENT SIGN-IN fallback (a member with no passkey and a fresh `su`
   * claim, dev sign-in enabled), recorded as "dev-step-up", not a signature. Otherwise null: refuse.
   */
  type Attest = (tx: TransactionSql) => Promise<CommandSignature>;
  const attestFor = async (req: FastifyRequest, tenant: string, principal: string, assertion: unknown, intent: () => Promise<SigningIntent>): Promise<Attest | null> => {
    if (assertion) return cell.identity.signedCommand(tenant, principal, await intent(), assertion as never);
    const dev = await cell.identity.devAttestation(tenant, principal, claimsOf.get(req)?.su);
    return dev ? async () => dev : null;
  };
  const signatureRequired = (reply: FastifyReply, action: SignedAction, reason: string) => reply.code(403).send({ error: "step_up_required", reason, signing: { action },
    message: `Sign with your passkey to ${actionLabel[action]} (${reason}): Q-Kuber shows exactly what you are signing first.` });
  const Assertion = z.record(z.string(), z.unknown()).optional();

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AuthError) return reply.code(401).send({ error: err.code, message: err.message });
    if (err instanceof AccessDenied || err instanceof GuardDenied) return reply.code(403).send({ error: "forbidden", message: err.message });
    if (err instanceof ReplayStoreUnavailable) { console.error(err.message); return reply.code(503).send({ error: err.code, message: "request authentication is temporarily unavailable" }); }
    if (err instanceof IdentityError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    if (err instanceof ZodError) return reply.code(400).send({ error: "invalid_request", issues: err.issues });
    if (err instanceof DomainError) return reply.code(422).send({ error: err.code, message: err.message });
    if (err instanceof AgentError) return reply.code(err.code === "not_found" ? 404 : err.code === "reason_required" || err.code === "bad_reason" ? 422 : 409).send({ error: err.code, message: err.message });
    if (err instanceof VoiceConsentError) return reply.code(err.status).send({ error: "voice_consent_required", message: err.message });
    if (err instanceof VoiceInterruptionError) return reply.code(499).send({ error: "voice_interrupted", message: err.message });
    if (err instanceof IngestionError) return reply.code(422).send({ error: err.code, message: err.message, detail: err.detail });
    if (err instanceof OpsError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ConsolidationError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof CloseError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof BankError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof SubledgerError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof TaxError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof AssetError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof CashError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof PlanningError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof StockError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof FundError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof LoanError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ValuationError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof InvestmentError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof PurchasingError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof SalesError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof RatesError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof MigrationError) return reply.code(err.status).send({ error: err.code, message: err.message, ...(err.detail !== undefined ? { detail: err.detail } : {}) });
    if (err instanceof IncidentError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ScheduleError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ConcurrencyError) return reply.code(409).send({ error: "conflict", message: err.message });
    if (err instanceof StaleReportError) return reply.code(409).send({ error: err.code, message: err.message, basis: err.basis });
    if (err instanceof CommandConflict) return reply.code(409).send({ error: "idempotency_conflict", message: err.message });
    if (err instanceof VoiceProviderError) return reply.code(err.status === 401 || err.status === 403 ? 503 : 502).send({ error: "voice_provider_error", provider: err.provider, message: err.message });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) console.error(err);
    return reply.code(status).send({ error: status >= 500 ? "internal" : "bad_request", message: status >= 500 ? "internal error" : (err as Error).message });
  });

  // Liveness stays true (restarting the core does not unstick a relay); `relay` shows whether events reach the
  // modules. No error text here: this endpoint is unauthenticated and errors can name tenants.
  app.get<{Params:{tenant:string;book:string}}>("/v1/tenants/:tenant/books/:book/finance/review",async req=>{
    const {tenant,principal}=await who(req,"read",{book:req.params.book});
    const q=z.object({from:IsoDate,to:IsoDate}).refine(p=>p.from<=p.to,"Period start must be on or before its end").parse(req.query);
    return financeReview(cell,tenant,req.params.book,principal,q);
  });
  app.get("/healthz", async () => {
    const r = cell.relay.health();
    return { ok: true, cell: cell.cellId, relay: { ok: r.ok, consecutiveFailures: r.consecutiveFailures, failingSince: r.failingSince } };
  });
  app.get("/readyz", async () => { await cell.sql`SELECT 1`; return { ok: true }; });
  // Interface words per language: public and read-only, outside the signed /v1 paths (the sign-in page needs them).
  registerUiWikiRoutes(app, cell.sql);
  // Operational metrics for the monitoring system (design 16.9): aggregates only, behind a bearer token, absent without one.
  const metricsToken = opts.metricsToken ?? process.env.KUBER_METRICS_TOKEN;
  if (metricsToken) app.get("/metrics", async (req, reply) => {
    if (!metricsAuthorized(req.headers.authorization, metricsToken)) return reply.code(401).header("www-authenticate", "Bearer").send({ error: "unauthorized" });
    return reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8").send(renderPrometheus(await collectMetrics(cell)));
  });

  type P = { Params: { tenant: string; book: string } };

  app.post<P>("/v1/tenants/:tenant/books", async (req, reply) => {
    const { tenant, principal } = await who(req, "book.open", { allBooks: true });
    const b = z.object({ bookId: z.string(), entityId: z.string(), entityType: z.enum(["individual", "household", "freelancer", "company", "nonprofit", "government"]),
      // FIN-MDM-01 configuration (defaults: legal entity = entityId, INR/2, April year, framework "unspecified", purpose by entity type)
      legalEntityId: z.string().min(1).optional(), framework: z.string().min(1).max(60).optional(),
      basis: z.enum(["statutory", "management", "tax", "budget", "scenario"]).optional(),
      fiscalYearStartMonth: z.number().int().min(1).max(12).optional(), purpose: BookPurpose.optional(),
      // FIN-FX-01: the unit's functional (original) currency and its reporting currency.
      functionalCurrency: z.string().regex(/^[A-Z]{3}$/).optional(), reportingCurrency: z.string().regex(/^[A-Z]{3}$/).optional() }).parse(req.body);
    const { bookId, entityId, entityType, functionalCurrency, ...rest } = b;
    const config = { ...rest, ...(functionalCurrency ? { functionalCurrency: { code: functionalCurrency, exponent: 2 as const } } : {}) };
    let ev;
    try {
      ev = await cell.gl.openBook(tenant, bookId, entityId, entityType, principal, config);
    } catch (e) {
      // A few early local setup paths created a valid book with an empty chart. Keep the
      // duplicate-open contract, but repair that specific state before returning the
      // expected book_exists response so retrying setup makes the application usable.
      if (e instanceof DomainError && e.code === "book_exists") await cell.gl.ensureSeedAccounts(tenant, bookId, entityType, principal);
      throw e;
    }
    return reply.code(201).send({ events: ev.map((e) => e.type) });
  });

  app.post<P>("/v1/tenants/:tenant/books/:book/accounts", async (req, reply) => {
    const { tenant, principal } = await who(req, "account.add");
    const account = Account.parse(req.body);
    await cell.gl.execute(tenant, req.params.book, { kind: "AddAccount", account }, { principal });
    return reply.code(201).send({ accountId: account.accountId });
  });

  // FIN-MDM-02: close an account (no new ordinary entries), or change its statement mapping / mandatory dimensions.
  type A = { Params: { tenant: string; book: string; account: string } };
  app.post<A>("/v1/tenants/:tenant/books/:book/accounts/:account/close", async (req, reply) => {
    const { tenant, principal } = await who(req, "account.close");
    const b = z.object({ reason: z.string().min(1) }).parse(req.body);
    await cell.gl.execute(tenant, req.params.book, { kind: "CloseAccount", accountId: req.params.account, reason: b.reason }, { principal });
    return reply.code(201).send({ accountId: req.params.account, closed: true });
  });
  app.post<A>("/v1/tenants/:tenant/books/:book/accounts/:account/controls", async (req, reply) => {
    const { tenant, principal } = await who(req, "account.close");
    const b = z.object({ taxonomyTag: z.string().min(1).optional(), requiredDims: z.array(z.string().min(1)).optional(), reason: z.string().optional() }).parse(req.body);
    await cell.gl.execute(tenant, req.params.book, { kind: "ChangeAccountControls", accountId: req.params.account, ...b }, { principal });
    return reply.code(201).send({ accountId: req.params.account });
  });

  // FIN-MDM-03 party master. Tenant-wide (a party belongs to a legal entity, not a book); the module
  // checks the same rights again inside its transaction, and separation of maker and checker.
  type PP = { Params: { tenant: string; party: string } };
  type PC = { Params: { tenant: string; party: string; change: string } };
  app.post<P>("/v1/tenants/:tenant/parties", async (req, reply) => {
    const { tenant, principal } = await who(req, "party.manage", { allBooks: true });
    const b = z.object({ partyId: z.string().regex(/^[A-Za-z0-9_.:@+-]{1,200}$/), entityId: z.string().min(1), kind: PartyKind, name: z.string().min(1),
      effectiveFrom: IsoDate.optional(), terms: PartyTerms.optional(), taxStatus: TaxStatus.optional() }).parse(req.body);
    return reply.code(201).send(await cell.parties.register(tenant, principal, b));
  });
  // The party picker (Record screen): id, name, kind and payment hold of each party, no bank details.
  app.get<{ Params: { tenant: string }; Querystring: { kind?: string } }>("/v1/tenants/:tenant/parties", async (req) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const kind = z.enum(["vendor", "customer", "both"]).optional().parse(req.query.kind || undefined);
    const rows = await cell.parties.list(tenant, { kind, limit: 500 });
    const named: { partyId: string; name: string; kind: string; entityId: string; hold: boolean }[] = [];
    for (let i = 0; i < rows.length; i += 25) {
      const views = await Promise.all(rows.slice(i, i + 25).map((r) => cell.parties.get(tenant, r.partyId)));
      views.forEach((v, j) => { const r = rows[i + j]!; named.push({ partyId: r.partyId, name: (v as { name?: string } | null)?.name ?? r.partyId, kind: r.kind, entityId: r.entityId, hold: r.hold }); });
    }
    return named;
  });
  app.get<{ Params: { tenant: string } }>("/v1/tenants/:tenant/parties/reviews", async (req) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    return cell.parties.reviews(tenant);
  });
  app.get<PP & { Querystring: { asOf?: string } }>("/v1/tenants/:tenant/parties/:party", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const p = await cell.parties.get(tenant, req.params.party, req.query.asOf ? IsoDate.parse(req.query.asOf) : undefined);
    if (!p) return reply.code(404).send({ error: "not_found", message: `no party ${req.params.party}` });
    const { bank, ...rest } = p;                                       // bank details are shown masked
    return { ...rest, bank: bank ? { ifsc: bank.ifsc, holderName: bank.holderName, accountNumber: `••••${bank.accountNumber.slice(-4)}` } : null };
  });
  app.post<PP>("/v1/tenants/:tenant/parties/:party/details", async (req) => {
    const { tenant, principal } = await who(req, "party.manage", { allBooks: true });
    const b = z.object({ effectiveFrom: IsoDate, name: z.string().min(1).optional(), terms: PartyTerms.optional(), taxStatus: TaxStatus.optional() }).parse(req.body);
    return cell.parties.changeDetails(tenant, principal, req.params.party, b);
  });
  app.post<PP>("/v1/tenants/:tenant/parties/:party/bank-changes", async (req, reply) => {
    const { tenant, principal } = await who(req, "party.manage", { allBooks: true });
    const b = z.object({ bank: BankDetails, effectiveFrom: IsoDate.optional(), source: z.string().max(500).optional() }).parse(req.body);
    return reply.code(201).send(await cell.parties.requestBankChange(tenant, principal, req.params.party, b));
  });
  app.post<PC>("/v1/tenants/:tenant/parties/:party/bank-changes/:change/verify", async (req) => {
    const { tenant, principal } = await who(req, "party.bank.verify", { allBooks: true });
    const b = z.object({ method: z.enum(["call_back", "penny_drop", "name_match", "document"]), reference: z.string().min(1).max(200) }).parse(req.body);
    return cell.parties.verifyBankChange(tenant, principal, req.params.party, req.params.change, b);
  });
  app.post<PC>("/v1/tenants/:tenant/parties/:party/bank-changes/:change/release", async (req) => {
    const { tenant, principal } = await who(req, "party.bank.release", { allBooks: true });
    // Releasing lifts the payment hold and makes the new account payable (POL-501): a fresh passkey confirmation, like a payment release.
    if (!stepUpFresh({ principal, su: claimsOf.get(req)?.su })) throw new IdentityError("step_up_required", "Confirm with your passkey before releasing new bank details", 403);
    return cell.parties.releaseBankChange(tenant, principal, req.params.party, req.params.change);
  });
  app.post<PC>("/v1/tenants/:tenant/parties/:party/bank-changes/:change/reject", async (req) => {
    const { tenant, principal } = await who(req, "party.bank.verify", { allBooks: true });
    const b = z.object({ reason: z.string().min(1) }).parse(req.body);
    return cell.parties.rejectBankChange(tenant, principal, req.params.party, req.params.change, b.reason);
  });

  // Journal-creating commands are idempotent when the client names them (F04): an Idempotency-Key
  // header or a commandId in the body. A retry with the same key and request returns the first
  // result (Idempotent-Replayed: true) without posting again; the same key for a different request is 409.
  const postOnce = async (req: FastifyRequest<P>, reply: FastifyReply, scope: string, principal: string, body: { commandId?: string },
                          cmd: Extract<BookCommand, { kind: "PostJournal" }>, guard?: (s: BookState) => void) => {
    const tenant = req.params.tenant, book = req.params.book;
    const header = req.headers["idempotency-key"];
    const key = CommandKey.optional().parse(typeof header === "string" ? header : undefined);
    if (key && body.commandId && key !== body.commandId) throw Object.assign(new Error("Idempotency-Key and commandId differ"), { statusCode: 400 });
    const commandId = key ?? body.commandId;
    const shape = (ev: { data: unknown }[]) => ({ journalId: cmd.journalId, seq: (ev[0]?.data as { seq?: number } | undefined)?.seq });
    if (!commandId) return reply.code(201).send(shape(await cell.gl.transact(tenant, book, async (bk) => { guard?.(bk.state); return bk.execute(cmd, { principal }); })));
    // The journal id is incidental to the request, so it is left out of what must match.
    const { journalId: _incidental, ...request } = cmd;
    const r = await cell.gl.executeOnce(tenant, book, { scope, commandId, request: { principal, ...request } }, cmd, { principal }, shape, guard);
    return reply.code(201).header("idempotent-replayed", String(r.replayed)).send(r.result);
  };

  // A manual journal (FIN-GL-01). Control accounts only as a controlled adjustment (owner or controller,
  // party on every control line); INR only (FIN-GL-04). A refused attempt changes nothing in the book
  // and is recorded as a failed posting (PostingRejected) with its reason, listed in journal-lifecycle.
  app.post<P>("/v1/tenants/:tenant/books/:book/journals", async (req, reply) => {
    const { tenant, principal } = await who(req, "journal.post");
    const raw = (req.body ?? {}) as { commandId?: unknown };
    try {
      const b = z.object({ txnDate: IsoDate, narration: z.string().min(1), voucherType: z.string().default("journal"), lines: z.array(ApiLine).min(2),
        commandId: CommandKey.optional(), currency: z.string().optional(), controlledAdjustment: z.object({ reason: z.string().min(3) }).optional() }).parse(req.body);
      return await postOnce(req, reply, "journals", principal, b, { kind: "PostJournal", journalId: uuid(), txnDate: b.txnDate, narration: b.narration,
        voucherType: b.voucherType, lines: b.lines.map(toLine), autonomy: "human", entry: "manual",
        ...(b.currency ? { currency: b.currency } : {}), ...(b.controlledAdjustment ? { controlledAdjustment: b.controlledAdjustment } : {}) });
    } catch (e) {
      if (e instanceof DomainError || e instanceof ZodError) {
        const header = req.headers["idempotency-key"];
        const key = typeof header === "string" ? header : typeof raw.commandId === "string" ? raw.commandId : undefined;
        const reason = e instanceof DomainError ? `${e.code}: ${e.message}` : `invalid_request: ${e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}`;
        const requestId = key && Id.safeParse(key).success ? key : `manual-${uuid()}`;
        if (Id.safeParse(req.params.book).success) {
          await cell.gl.recordRejection(tenant, req.params.book, { requestId, reason, source: "api:journals" }, { principal })
            .catch((x) => console.error("could not record a rejected posting", x));
          reply.header("x-kuber-rejection", requestId);
        }
      }
      throw e;
    }
  });

  app.post<P>("/v1/tenants/:tenant/books/:book/opening-balances", async (req, reply) => {
    const { tenant, principal } = await who(req, "journal.post");
    const b = z.object({ accountId: z.string(), amount: z.string(), asOf: IsoDate, commandId: CommandKey.optional() }).parse(req.body);
    const st = await cell.gl.state(tenant, req.params.book);
    const acc = st.accounts.get(b.accountId);
    if (!acc) throw new DomainError("no_account", `unknown account ${b.accountId}`);
    const p = parseAmount(b.amount), signed = acc.nature === "asset" ? p : -p;
    return postOnce(req, reply, "opening-balances", principal, b, { kind: "PostJournal", journalId: uuid(), txnDate: b.asOf,
      narration: `Opening balance declared: ${b.accountId}`, voucherType: "opening", autonomy: "human", entry: "manual",
      lines: [{ accountId: b.accountId, amount: signed.toString(), dimensions: {} }, { accountId: "OPENING", amount: (-signed).toString(), dimensions: {} }] },
      (s) => {
        // An account has one opening balance: declaring it again (setup run twice) would double it. A reversed declaration nets to nil.
        let declared = 0n;
        for (const j of s.journals.values()) if (j.voucherType === "opening") for (const l of j.lines) if (l.accountId === b.accountId) declared += BigInt(l.amount);
        if (declared !== 0n) throw new DomainError("opening_exists", `${b.accountId} already has an opening balance; reverse that declaration before declaring a new one`);
      });
  });

  // A direct period lock is a signed command (design 16.4); the signature is stored on PeriodLocked.
  app.post<P>("/v1/tenants/:tenant/books/:book/locks", async (req, reply) => {
    const { tenant, principal } = await who(req, "period.lock");
    const b = z.object({ periodEnd: IsoDate, level: z.enum(["soft", "hard"]), assertion: Assertion }).parse(req.body);
    const book = req.params.book;
    const attest = await attestFor(req, tenant, principal, b.assertion, async () => lockIntent(book, b.periodEnd, b.level));
    if (!attest) return signatureRequired(reply, "period.lock", "locking a period");
    await cell.gl.transact(tenant, book, async (bk) => {
      const signature = await attest(bk.tx);
      await bk.execute({ kind: "LockPeriod", periodEnd: b.periodEnd, level: b.level, signature }, { principal });
    });
    return reply.code(201).send({ locked: { periodEnd: b.periodEnd, level: b.level } });
  });

  app.post<P>("/v1/tenants/:tenant/books/:book/statements", async (req, reply) => {
    const { tenant, principal } = await who(req, "capture");
    const b = typeof req.body === "string" ? { csv: req.body } : z.object({ csv: z.string(),
      declared: z.object({ opening: z.string(), closing: z.string(), debits: z.string(), credits: z.string(), count: z.number().int() }).partial().optional(),
      allowUnreconciled: z.boolean().optional() }).parse(req.body);
    const instrument = (req.query as { instrument?: string }).instrument ?? "BANK";
    const r = await cell.channels.submitStatement(tenant, req.params.book, b.csv, principal, { instrument, declared: b.declared, allowUnreconciled: b.allowUnreconciled });
    return reply.code(r.duplicate ? 200 : 202).send(r);
  });

  app.post<P>("/v1/tenants/:tenant/books/:book/chat", async (req, reply) => {
    const { tenant, principal } = await who(req, "capture");
    const b = z.object({ text: z.string().min(1).max(500), on: IsoDate.optional() }).parse(req.body);
    const r = await cell.channels.submitChat(tenant, req.params.book, b.text, principal, b.on ?? today());
    if (!r) return reply.code(422).send({ error: "not_understood", message: "Could not read an amount and direction from that text." });
    return reply.code(202).send(r);
  });

  app.post<P>("/v1/tenants/:tenant/books/:book/messages", async (req, reply) => {
    const { tenant, principal } = await who(req, "capture");
    const b = z.object({ channel: z.enum(["sms", "email", "notification"]), text: z.string().min(1).max(10_000), on: IsoDate.optional() }).parse(req.body);
    const r = await cell.channels.submitMessage(tenant, req.params.book, b.channel, b.text, principal, b.on ?? today());
    if (!r) return reply.code(422).send({ error: "not_understood", message: "Could not read a confirmed amount and direction from that message." });
    return reply.code(202).send(r);
  });

  type T = { Params: { tenant: string; id: string } };
  // Open-work lists are keyset pages (F11): ?limit=&after= (plans: &before=); the next cursor is in x-next-cursor.
  type PageQ = { limit?: string; after?: string; before?: string; book?: string };
  const pageOf = (q: PageQ) => ({ limit: q.limit !== undefined && Number.isFinite(Number(q.limit)) ? Number(q.limit) : undefined, after: q.after || undefined });
  // A book-scoped member lists one of their books (?book=, or their only book); others may list all.
  const listBook = (member: Member, book: string | undefined) => {
    if (member.books === null) return book || undefined;
    const b = book || (member.books.length === 1 ? member.books[0] : undefined);
    if (!b || !inScope(member, b)) throw new AccessDenied(`choose one of your books: ${member.books.join(", ")}`);
    return b;
  };
  app.get<P>("/v1/tenants/:tenant/drafts", async (req, reply) => {
    const q = req.query as PageQ;
    const { tenant, member } = await who(req, "read");
    const p = await cell.agent.queuePage(tenant, { ...pageOf(q), bookId: listBook(member, q.book) });
    if (p.next) reply.header("x-next-cursor", p.next);
    return p.items;
  });
  app.get<P>("/v1/tenants/:tenant/books/:book/attention", async (req) => {
    const { tenant, member } = await who(req, "read");
    return attentionCounts(cell, tenant, req.params.book, member.books === null);
  });
  // Decisions on one draft or match review: a book-scoped member only within their books.
  const itemInScope = async (tenant: string, member: Member, table: "drafts" | "match_reviews", id: string) => {
    if (member.books === null) return;
    const [r] = await cell.store.tenantTx(tenant, (tx) => table === "drafts"
      ? tx<{ book_id: string }[]>`SELECT book_id FROM agent.drafts WHERE tenant_id = ${tenant} AND draft_id = ${id}`
      : tx<{ book_id: string }[]>`SELECT book_id FROM agent.match_reviews WHERE tenant_id = ${tenant} AND review_id = ${id}`);
    if (!r || !inScope(member, r.book_id)) throw new AccessDenied(`${id} is outside your books`);
  };
  const draftInScope = (tenant: string, member: Member, id: string) => itemInScope(tenant, member, "drafts", id);
  app.post<T>("/v1/tenants/:tenant/drafts/:id/approve", async (req, reply) => {
    const { tenant, principal, member } = await who(req, "draft.decide");
    await draftInScope(tenant, member, req.params.id);
    const b = z.object({ accountId: z.string().optional(), assertion: Assertion, correction: DecisionReason.optional() }).parse(req.body ?? {});
    // Above the approval limit, approving a draft is a signed command (design 16.4).
    const intent = await draftIntent(cell, tenant, req.params.id, b.accountId);
    const reason = await amountReason(cell, tenant, intent.amount);
    let attest: Attest | null = null;
    if (reason) {
      attest = await attestFor(req, tenant, principal, b.assertion, async () => intent);
      if (!attest) return signatureRequired(reply, "draft.approve", reason);
    }
    return reply.code(202).send(await cell.agent.approveDraft(tenant, req.params.id, principal, b.accountId, undefined, undefined,
      { ...(attest ? { attest } : {}), ...(b.correction ? { correction: b.correction } : {}) }));
  });
  app.post<T>("/v1/tenants/:tenant/drafts/:id/reject", async (req, reply) => {
    const { tenant, principal, member } = await who(req, "draft.decide");
    await draftInScope(tenant, member, req.params.id);
    // `reason`: free text (older clients) or { codes, text }; `codes`: the structured reason with a free-text `reason` (required above the SoD limit).
    const b = z.object({ reason: z.union([z.string().min(1), DecisionReason]), codes: DecisionReason.shape.codes.optional() }).parse(req.body);
    if (typeof b.reason === "string") await cell.agent.rejectDraft(tenant, req.params.id, principal, b.reason, b.codes ? { codes: b.codes, text: b.reason } : undefined);
    else await cell.agent.rejectDraft(tenant, req.params.id, principal, b.reason);
    return reply.code(204).send();
  });

  // Document understanding (design 13.10): a scanned bill, invoice, GRN, credit/debit note or tax
  // document, base64-encoded. A larger bodyLimit than the default (a phone photo or scanned PDF is
  // a few MB; base64 adds ~1.37x) — this route only, not loosened globally.
  app.post<P>("/v1/tenants/:tenant/books/:book/documents", { bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
    const { tenant, principal } = await who(req, "capture");
    const b = z.object({ base64: z.string().min(1), contentType: z.string(), filename: z.string().optional(), transcription: ModelExtraction.optional() }).parse(req.body);
    if (!isDocumentContentType(b.contentType)) return reply.code(415).send({ error: "unsupported_content_type",
      message: `${b.contentType} is not one of ${DOCUMENT_CONTENT_TYPES.join(", ")}` });
    let bytes: Buffer;
    try { bytes = Buffer.from(b.base64, "base64"); } catch { return reply.code(400).send({ error: "bad_base64", message: "content could not be decoded as base64" }); }
    try {
      const transcription = b.transcription && ExtractedDocument.parse(toExtractedDocument(b.transcription));
      const r = await cell.channels.submitDocument(tenant, req.params.book, bytes, b.contentType, principal, b.filename, transcription);
      return reply.code(r.duplicate ? 200 : 202).send(r);
    } catch (e) {
      if (e instanceof IngestionError) return reply.code(422).send({ error: e.code, message: e.message });
      throw e;
    }
  });
  // The retained original of a document (base64 bytes), for review to show beside the extracted fields.
  app.get<T>("/v1/tenants/:tenant/documents/:id/original", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const o = await cell.channels.documentOriginal(tenant, req.params.id);
    return o ? reply.send(o) : reply.code(404).send({ error: "not_found", message: `no document ${req.params.id}` });
  });
  app.get<P>("/v1/tenants/:tenant/document-drafts", async (req) => {
    const { tenant, member } = await who(req, "read");
    return cell.agent.documentDrafts(tenant, listBook(member, (req.query as { book?: string }).book));
  });
  app.post<T>("/v1/tenants/:tenant/document-drafts/:id/approve", async (req, reply) => {
    const { tenant, principal } = await who(req, "draft.decide");
    const b = z.object({ partyByLine: z.record(z.string(), z.string()).default({}) }).parse(req.body ?? {});
    const partyByLine = Object.fromEntries(Object.entries(b.partyByLine).map(([k, v]) => [Number(k), v]));
    try { return reply.code(202).send(await cell.agent.approveDocumentDraft(tenant, req.params.id, principal, partyByLine)); }
    catch (e) { if (e instanceof AgentError) return reply.code(422).send({ error: e.code, message: e.message }); throw e; }
  });
  app.post<T>("/v1/tenants/:tenant/document-drafts/:id/reject", async (req, reply) => {
    const { tenant, principal } = await who(req, "draft.decide");
    const b = z.object({ reason: z.string().min(1) }).parse(req.body);
    await cell.agent.rejectDocumentDraft(tenant, req.params.id, principal, b.reason);
    return reply.code(204).send();
  });
  // Source originals (F18): the retained, sealed upload behind a signal, with its hash re-verified.
  app.get<T>("/v1/tenants/:tenant/signals/:id/original", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });              // auditors may read originals
    const o = await cell.channels.original(tenant, req.params.id);
    return o ? reply.send(o) : reply.code(404).send({ error: "not_found", message: `no signal ${req.params.id}` });
  });
  // Statement lines that may be a provisional entry already in the books: a person links or separates them.
  app.get<P>("/v1/tenants/:tenant/match-reviews", async (req, reply) => {
    const q = req.query as PageQ;
    const { tenant, member } = await who(req, "read");
    // ?book= narrows to one book (within a book-scoped member's books); otherwise every book the member may see
    if (q.book && !inScope(member, q.book)) throw new AccessDenied(`${q.book} is outside your books`);
    const bookIds = q.book ? [q.book] : member.books ?? undefined;
    const p = await cell.agent.matchReviewsPage(tenant, { ...pageOf(q), bookIds });
    if (p.next) reply.header("x-next-cursor", p.next);
    return p.items;
  });
  app.post<T>("/v1/tenants/:tenant/match-reviews/:id/resolve", async (req, reply) => {
    const { tenant, principal, member } = await who(req, "draft.decide");      // linking a line to a posted entry is a review decision
    await itemInScope(tenant, member, "match_reviews", req.params.id);
    const b = z.object({ journalId: z.string().nullable() }).parse(req.body);
    return reply.code(202).send(await cell.agent.resolveMatch(tenant, req.params.id, principal, b.journalId));
  });
  // Evidence (design 14.7): look up by any id or hash a record cites, or fetch one record.
  app.get<{ Params: { tenant: string }; Querystring: { q?: string } }>("/v1/tenants/:tenant/evidence", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const q = z.string().min(1).max(200).parse(req.query.q);
    return reply.send(await cell.evidence.find(tenant, q));
  });
  app.get<T>("/v1/tenants/:tenant/evidence/:id", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const e = await cell.evidence.get(tenant, req.params.id);
    return e ? reply.send(e) : reply.code(404).send({ error: "not_found", message: `no evidence ${req.params.id}` });
  });
  app.get<P>("/v1/tenants/:tenant/ratifications", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    const p = await cell.agent.ratificationsPage(tenant, pageOf(req.query as PageQ));
    if (p.next) reply.header("x-next-cursor", p.next);
    return p.items;
  });
  app.post<T>("/v1/tenants/:tenant/journals/:id/ratify", async (req, reply) => {
    const { tenant, principal } = await who(req, "journal.ratify", { allBooks: true });
    const b = z.object({ assertion: Assertion }).parse(req.body ?? {});
    // Above the approval limit, confirming an automatic posting is a signed command (design 16.4).
    const intent = await ratifyIntent(cell, tenant, req.params.id);
    // Fail closed: with a limit set, a posting whose amount cannot be read yet (not projected) is not ratified unsigned.
    if (!intent && (await cell.identity.settings(tenant)).sodLimitPaise !== null && (await cell.agent.openRatifications(tenant)).some((r) => r.journal_id === req.params.id))
      return reply.code(409).send({ error: "not_ready", message: "This posting is still being recorded; try again in a moment." });
    const reason = intent ? await amountReason(cell, tenant, intent.amount) : null;
    let attest: Attest | null = null;
    if (reason) {
      attest = await attestFor(req, tenant, principal, b.assertion, async () => intent!);
      if (!attest) return signatureRequired(reply, "journal.ratify", reason);
    }
    await cell.agent.ratify(tenant, req.params.id, principal, attest ? { attest } : {});
    return reply.code(204).send();
  });
  app.post<T>("/v1/tenants/:tenant/journals/:id/correct", async (req, reply) => {
    const { tenant, principal } = await who(req, "journal.ratify", { allBooks: true });
    const b = z.object({ toAccount: z.string(), learn: z.boolean().default(false), reason: DecisionReason.optional() }).parse(req.body);
    return reply.code(202).send(await cell.agent.correct(tenant, req.params.id, b.toAccount, principal, { learn: b.learn, ...(b.reason ? { reason: b.reason } : {}) }));
  });
  // Posted transaction editing is an explicit admin setting. It never mutates the original journal:
  // the GL appends a reversal, replacement and JournalEdited audit fact in one book transaction.
  app.post<{ Params: { tenant: string; book: string; id: string } }>("/v1/tenants/:tenant/books/:book/journals/:id/edit", async (req, reply) => {
    const { tenant, principal } = await who(req, "journal.edit");
    const settings = await cell.identity.adminSettings(tenant);
    if (!settings.allowPostedTransactionEdits)
      throw new IdentityError("posted_editing_disabled", "posted transaction editing is disabled by an administrator", 403);
    const b = z.object({ txnDate: IsoDate.optional(), narration: z.string().min(1).optional(), voucherType: z.string().min(1).optional(), commandId: CommandKey.optional(),
      lines: z.array(ApiLine).min(2).optional(), reason: z.string().min(3),
      controlledAdjustment: z.object({ reason: z.string().min(3) }).optional() }).parse(req.body);
    const header = req.headers["idempotency-key"], key = CommandKey.optional().parse(typeof header === "string" ? header : undefined);
    if (key && b.commandId && key !== b.commandId) throw Object.assign(new Error("Idempotency-Key and commandId differ"), { statusCode: 400 });
    const commandId = key ?? b.commandId;
    const current = await cell.gl.state(tenant, req.params.book);
    const original = current.journals.get(req.params.id);
    if (!original) throw new DomainError("no_journal", `no journal ${req.params.id}`);
    const replacementJournalId = commandId ? stableId("posted-edit-replacement", `${tenant}/${req.params.book}/${req.params.id}/${commandId}`) : uuid();
    const reversalJournalId = commandId ? stableId("posted-edit-reversal", `${tenant}/${req.params.book}/${req.params.id}/${commandId}`) : uuid();
    const command = {
      kind: "EditJournal", journalId: req.params.id, replacementJournalId, reversalJournalId,
      txnDate: b.txnDate ?? original.txnDate, narration: b.narration ?? original.narration,
      voucherType: b.voucherType ?? original.voucherType, lines: b.lines ? b.lines.map(toLine) : original.lines,
      reason: b.reason, ...(b.controlledAdjustment ? { controlledAdjustment: b.controlledAdjustment } : {}),
    } as const;
    const shape = (events: { type: string }[]) => ({ journalId: req.params.id, reversalJournalId, replacementJournalId, events: events.map((e) => e.type) });
    if (commandId) {
      const r = await cell.gl.executeOnce(tenant, req.params.book, { scope: "posted-edits", commandId,
        request: { principal, journalId: req.params.id, txnDate: command.txnDate, narration: command.narration, voucherType: command.voucherType, lines: command.lines, reason: command.reason } },
        command, { principal }, shape);
      return reply.code(202).header("idempotent-replayed", String(r.replayed)).send(r.result);
    }
    const events = await cell.gl.execute(tenant, req.params.book, command, { principal });
    return reply.code(202).send(shape(events));
  });
  app.post<P>("/v1/tenants/:tenant/rules", async (req, reply) => {
    const { tenant, principal } = await who(req, "rules.manage", { allBooks: true });
    const b = z.object({ pattern: z.string().min(2), accountId: z.string() }).parse(req.body);
    await cell.agent.addRule(tenant, b.pattern, b.accountId, principal);
    return reply.code(201).send(b);
  });

  const money = (s: { title: string; rows: { label: string; amount: bigint; accountId?: string; section?: string }[]; totals: Record<string, bigint>; basis?: ReportBasis }) => ({
    title: s.title, rows: s.rows.map((r) => ({ label: r.label, amount: r.amount.toString(), ...(r.accountId ? { accountId: r.accountId } : {}), ...(r.section ? { section: r.section } : {}) })),
    totals: Object.fromEntries(Object.entries(s.totals).map(([k, v]) => [k, v.toString()])), unit: "paise", ...(s.basis ? { basis: s.basis } : {}),
  });
  type R = { Params: { tenant: string; book: string }; Querystring: { asOf?: string; from?: string; to?: string; account?: string; fresh?: string; timeoutMs?: string } };
  // Report dates are calendar dates too (F08): an impossible one is a 400, not a database error.
  const dates = (q: unknown) => z.object({ asOf: IsoDate.optional(), from: IsoDate.optional(), to: IsoDate.optional() }).refine(v => !v.from || !v.to || v.from <= v.to, "Period start must not follow end").parse(q);
  // ?fresh=require refuses a projection that is behind the ledger (409 with the basis); ?fresh=wait waits up to timeoutMs (max 30 s).
  const fresh = (req: FastifyRequest<R>): ReportOptions => {
    const q = z.object({ fresh: z.enum(["any", "require", "wait"]).optional(), timeoutMs: z.coerce.number().int().min(0).max(30_000).optional() }).parse(req.query);
    return { freshness: q.fresh ?? "any", timeoutMs: q.timeoutMs ?? 5_000 };
  };
  const reader = async (req: FastifyRequest) => (await who(req, "read")).tenant;
  app.get<R>("/v1/tenants/:tenant/books/:book/reports/trial-balance", async (req) => money(await cell.reporting.trialBalance(await reader(req), req.params.book, dates(req.query).asOf ?? null, fresh(req))));
  app.get<R>("/v1/tenants/:tenant/books/:book/reports/profit-and-loss", async (req) => { const t = await reader(req); const q = dates(req.query); return money(await cell.reporting.profitAndLoss(t, req.params.book, q.from ?? null, q.to ?? null, fresh(req))); });
  app.get<R>("/v1/tenants/:tenant/books/:book/reports/balance-sheet", async (req) => money(await cell.reporting.balanceSheet(await reader(req), req.params.book, dates(req.query).asOf ?? null, fresh(req))));
  app.get<R>("/v1/tenants/:tenant/books/:book/accounts/:account/lines", async (req, reply) => {
    const { account } = req.params as unknown as { account: string };
    const t = await reader(req);
    const q = dates(req.query);
    const p = await cell.reporting.drillPage(t, req.params.book, account, q.from ?? null, q.to ?? null, {...pageOf(req.query as PageQ),includeRunning:(req.query as Record<string,unknown>).envelope==="true"});
    if (p.next) reply.header("x-next-cursor", p.next);
    return (req.query as Record<string,unknown>).envelope === "true" ? p : p.items;
  });
  app.get<P>("/v1/tenants/:tenant/books", async (req) => {
    const { tenant, member } = await who(req, "read");
    return (await cell.reporting.books(tenant) as unknown as { book_id: string }[]).filter((b) => readsBook(member, b.book_id));
  });
  // Accounts with their balance (reporting) and the GL's control and money-account flags (the Record screen needs them).
  app.get<P>("/v1/tenants/:tenant/books/:book/accounts", async (req) => {
    const { tenant } = await who(req, "read");
    const q = dates(req.query);
    if (!!q.from !== !!q.to) throw Object.assign(new Error("Account activity requires both from and to dates"), { statusCode: 400 });
    const [rows, st] = await Promise.all([cell.reporting.accounts(tenant, req.params.book, q.asOf ?? null, { from: q.from ?? null, to: q.to ?? null }).catch(() => []), cell.gl.state(tenant, req.params.book)]);
    type ProjectedAccount = { account_id: string; name: string; nature: string; parent_id: string | null; taxonomy_tag: string | null; balance: string };
    const projected = new Map((rows as unknown as ProjectedAccount[]).map((r) => [r.account_id, r]));
    // The GL event stream is authoritative for account existence. Reporting is an
    // asynchronous read model, so a freshly opened book must still render its chart
    // before BookOpened has reached the reporting consumer. Balances remain projected
    // values and are zero until that consumer catches up.
    return [...st.accounts.values()].map((a) => {
      const r = projected.get(a.accountId);
      return { ...(r ?? { account_id: a.accountId, name: a.name, nature: a.nature, parent_id: a.parentId ?? null, taxonomy_tag: a.taxonomyTag ?? null, balance: "0" }),
        is_control: !!a.isControl, is_cash_like: !!a.isCashLike, is_group_account: !!a.isGroupAccount,
        is_contra: !!a.isContra, subledger_type: a.subledgerType ?? null, taxonomy_tag: a.taxonomyTag ?? r?.taxonomy_tag ?? null, required_dims: a.requiredDims ?? [] };
    }).sort((a, b) => a.nature.localeCompare(b.nature) || a.account_id.localeCompare(b.account_id));
  });
  app.get<R>("/v1/tenants/:tenant/books/:book/journals", async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(20), before: z.coerce.number().int().positive().optional(),
      from: IsoDate.optional(), to: IsoDate.optional(), focus:z.string().uuid().optional() }).refine(v => !v.from || !v.to || v.from<=v.to, "Period start must not follow end").parse(req.query);
    return cell.reporting.recentJournals((await who(req, "read")).tenant, req.params.book, q.limit, q.before, { from:q.from,to:q.to,journalId:q.focus });
  });
  // The day book search (transactions page): every filter runs in the core over the whole selection, a page at a
  // time; the query string is the day book's URL form (packages/contracts/src/daybook.ts), so a shared link, a
  // saved view and this endpoint read one filter.
  app.get<R>("/v1/tenants/:tenant/books/:book/journals/search", async (req) => {
    const { tenant } = await who(req, "read");
    const raw = req.query as Record<string, string | string[]>;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(raw)) for (const x of Array.isArray(v) ? v : [v]) params.append(k, String(x));
    for (const k of ["from", "to"]) if (params.has(k)) IsoDate.parse(params.get(k));
    const f = filterFromParams(params);
    if (f.from && f.to && f.from > f.to) throw Object.assign(new Error("Period start must not follow end"), { statusCode: 400 });
    if (f.minAmount && f.maxAmount && BigInt(f.minAmount) > BigInt(f.maxAmount)) throw Object.assign(new Error("The smallest amount must not exceed the largest"), { statusCode: 400 });
    const page = z.object({ limit: z.coerce.number().int().min(1).max(DAYBOOK_MAX_PAGE).default(50), cursor: z.string().max(400).optional() }).parse(req.query);
    // Free text also matches party names: the party register holds them, the ledger only their ids.
    let partyNames: Map<string, string> | undefined;
    if (f.q) {
      const rows = await cell.parties.list(tenant, { limit: 500 });
      partyNames = new Map();
      for (let i = 0; i < rows.length; i += 25) {
        const views = await Promise.all(rows.slice(i, i + 25).map((r) => cell.parties.get(tenant, r.partyId)));
        views.forEach((v, j) => partyNames!.set(rows[i + j]!.partyId, (v as { name?: string } | null)?.name ?? rows[i + j]!.partyId));
      }
    }
    return cell.reporting.searchJournals(tenant, req.params.book, f, { limit: page.limit, cursor: page.cursor, bookCurrency: "INR", partyNames });
  });
  app.get<R>("/v1/tenants/:tenant/books/:book/journal-views", async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.reporting.daybookViews(tenant, req.params.book, principal);
  });
  app.post<R>("/v1/tenants/:tenant/books/:book/journal-views", async (req, reply) => {
    const { tenant, principal } = await who(req, "read");
    const b = z.strictObject({ name: z.string().trim().min(1).max(80), query: z.string().max(2000), shared: z.boolean().default(false) }).parse(req.body);
    // Kept in its normal form: only the filter's own parameters, so a view never carries a cursor or anything else.
    const query = normaliseViewQuery(b.query);
    return reply.code(201).send(await cell.reporting.saveDaybookView(tenant, req.params.book, principal, { name: b.name, query, shared: b.shared }));
  });
  app.delete<{ Params: { tenant: string; book: string; view: string } }>("/v1/tenants/:tenant/books/:book/journal-views/:view", async (req, reply) => {
    const { tenant, principal } = await who(req, "read");
    if (!(await cell.reporting.deleteDaybookView(tenant, req.params.book, principal, req.params.view)))
      throw new IdentityError("not_found", "No saved view of yours by that id", 404);
    return reply.code(204).send();
  });
  app.get<R>("/v1/tenants/:tenant/books/:book/accounting-context", async req => {
    const {tenant}=await who(req,"read");const st=await cell.gl.state(tenant,req.params.book);
    if(!st.exists)throw new IdentityError("no_book","Book not found",404);
    return {...accountingPeriod({},clock(),fiscalCalendarOf(st.config)),basis:st.config.basis,locks:st.locks,closes:st.closes};
  });
  app.get<R>("/v1/tenants/:tenant/books/:book/accounts/:account/period-balances", async req => {
    const {tenant}=await who(req,"read"),q=dates(req.query),account=(req.params as unknown as {account:string}).account;
    const prior=q.from ? new Date(Date.parse(q.from+"T00:00:00Z")-86400000).toISOString().slice(0,10):null;
    const [opening,movement]=await Promise.all([prior?cell.reporting.balances(tenant,req.params.book,null,prior):Promise.resolve([]),cell.reporting.balances(tenant,req.params.book,q.from??null,q.to??null)]);
    const before=opening.find(x=>x.account_id===account)?.bal??0n,delta=movement.find(x=>x.account_id===account);
    return {opening:before.toString(),closing:(before+(delta?.bal??0n)).toString(),debits:(delta?.dr??0n).toString(),credits:(delta?.cr??0n).toString()};
  });
  app.get<P>("/v1/tenants/:tenant/instance",async req=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});return instanceStatus(cell,tenant,principal);});
  app.post<P>("/v1/tenants/:tenant/instance/proposals",async req=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});return prepareInstanceAction(cell,tenant,principal,req.body);});
  app.post<{Params:{tenant:string;request:string}}>("/v1/tenants/:tenant/instance/proposals/:request",async req=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});const b=z.strictObject({planHash:z.string().regex(/^[a-f0-9]{64}$/),approve:z.boolean()}).parse(req.body);return decideInstanceAction(cell,tenant,principal,req.params.request,b.planHash,b.approve,claimsOf.get(req)?.su);});
  app.get<P>("/v1/tenants/:tenant/books/:book/centres",async req=>{const {tenant,principal}=await who(req,"self");return centreCatalogue(cell,tenant,principal,req.params.book);});
  app.post<P>("/v1/tenants/:tenant/books/:book/centres",async req=>{const {tenant,principal}=await who(req,"centre.manage");return configureCentre(cell,tenant,principal,req.params.book,req.body);});
  app.get<P>("/v1/tenants/:tenant/books/:book/centres/report",async req=>{const {tenant,principal}=await who(req,"read");const q=z.object({kind:CentreKind,from:IsoDate,to:IsoDate}).refine(x=>x.from<=x.to).parse(req.query);return centreReport(cell,tenant,principal,req.params.book,q.kind,q);});
  app.get<{Params:{tenant:string;book:string;request:string}}>("/v1/tenants/:tenant/books/:book/agent/development/:request/artifact",async req=>{
    const {tenant,principal}=await who(req,"settings.manage");const status=await developmentStatus(cell,tenant,principal,req.params.book),request=status.requests.find(r=>r.requestId===req.params.request),digest=request?.job?.artifact?.digest??request?.digest;
    if(!digest||!cell.codingExecutor)throw new IdentityError("artifact_not_ready","No validated artifact is available",409);const artifact=await cell.codingExecutor.artifact(digest);if(artifact.tenant!==tenant||artifact.book!==req.params.book||artifact.requestId!==req.params.request)throw new IdentityError("artifact_scope_mismatch","Artifact scope mismatch",403);return artifact;
  });
  app.get<P>("/v1/tenants/:tenant/books/:book/agent/development", async req => {
    const {tenant,principal}=await who(req,"self");
    return developmentStatus(cell,tenant,principal,req.params.book);
  });
  const tasks=opts.orchestrator??new Orchestrator(cell,async(task,signal,onProgress,context)=>copilot.ask({tenant:task.row.tenant_id,book:task.row.book_id,principal:task.row.principal},task.input.goal,task.input.history,{mode:task.input.mode,source:task.input.source,project:task.row.project,accounting:task.input.accounting,sessionId:task.row.task_id,signal,onProgress,budget:task.input.mode==='administration'?'job':'task',resume:context.resume,stopRequested:context.stopRequested,canSpawn:context.canSpawn,messages:context.messages,retry:context.retry}));
  // Token usage for the Canvas Usage panel (19 Nov 2026): today's workspace total against its allowance, by model, and this person's recent turns.
  app.get<P>("/v1/tenants/:tenant/books/:book/agent/usage",async req=>{const {tenant,principal}=await who(req,"self");return new Usage(cell).view(tenant,req.params.book,principal);});
  app.get<P>("/v1/tenants/:tenant/books/:book/orchestrator",async req=>{
    const identity=await who(req,'self');
    return {workerEnabled:tasks.health().enabled,concurrency:tasks.concurrency,transport:'NATS JetStream',storage:'PostgreSQL',tasks:await tasks.list(identity.tenant,identity.principal,req.params.book)};
  });
  app.post<P>("/v1/tenants/:tenant/books/:book/orchestrator",async(req,reply)=>{
    const identity=await who(req,'self');
    const task=await tasks.create(identity.tenant,identity.principal,req.params.book,TaskInput.parse(req.body));
    return reply.code(202).send(task);
  });
  app.post<{Params:{tenant:string;book:string;task:string}}>("/v1/tenants/:tenant/books/:book/orchestrator/:task",async req=>{
    const identity=await who(req,'self');
    const body=z.object({action:z.enum(['start','retry','cancel','answer','stop']),answer:z.string().trim().min(1).max(2000).optional()}).strict().parse(req.body);
    if(body.action==='answer'&&!body.answer)throw Object.assign(new Error('An answer is required'),{statusCode:400});
    await tasks.decide(identity.tenant,identity.principal,req.params.book,z.string().uuid().parse(req.params.task),body.action,{answer:body.answer});
    return {ok:true};
  });
  // ------------------------------------------------------------ scheduled agent work (AGT-20)
  const schedules=new Schedules(cell);
  const today=()=>new Date().toISOString().slice(0,10);
  // AGT-31: capability installs pinned to a version; an Admin decides skills, a System Owner connector tools.
  const capabilities=new Capabilities(cell);
  app.get<P>("/v1/tenants/:tenant/capability-installs",async req=>{const {tenant,principal}=await who(req,'self');return capabilities.list(tenant,principal);});
  app.post<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/capability-installs/:id",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['install','decline']),mode:z.enum(['auto','approve']).optional(),note:z.string().max(300).optional()}).strict().parse(req.body);
    return capabilities.decide(tenant,principal,z.string().uuid().parse(req.params.id),b.action,{mode:b.mode,note:b.note});});
  // AGT-32..36: learning from experience. Ratings by the person an answer was for; curation, runs and approvals by role.
  const wsSkills=new WorkspaceSkills(cell);
  const Program=z.enum(PROGRAMS);
  app.post<{Params:{tenant:string;turn:string}}>("/v1/tenants/:tenant/agent/turns/:turn/feedback",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({rating:z.enum(['up','down']),correction:z.string().max(2000).optional()}).strict().parse(req.body);
    return evolution.rate(tenant,principal,z.string().uuid().parse(req.params.turn),b);});
  app.get<P>("/v1/tenants/:tenant/agent/learning",async req=>{const {tenant,principal}=await who(req,'self');return evolution.overview(tenant,principal);});
  app.get<P>("/v1/tenants/:tenant/agent/learning/examples",async req=>{const {tenant,principal}=await who(req,'self');
    const q=z.object({status:z.enum(['candidate','accepted','rejected']).optional(),program:Program.optional()}).parse(req.query);return evolution.examples(tenant,principal,q);});
  app.post<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/agent/learning/examples/:id",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['accept','reject']),gold:z.union([z.object({tool:z.string().min(1).max(100),args:z.record(z.string(),z.unknown())}).strict(),z.object({action:z.literal('final')}).strict()]).optional(),
      facts:z.array(z.string().max(300)).max(12).optional(),note:z.string().max(300).optional()}).strict().parse(req.body);
    return evolution.decideExample(tenant,principal,z.string().uuid().parse(req.params.id),b as never);});
  app.post<P>("/v1/tenants/:tenant/agent/learning/runs",async(req,reply)=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({program:Program,optimizer:z.enum(['gepa','miprov2']).optional(),budget:z.number().int().min(4).max(200).optional(),seed:z.number().int().min(0).max(2**31-1).optional()}).strict().parse(req.body);
    return reply.code(202).send(await evolution.startRun(tenant,principal,b));});
  app.post<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/agent/learning/runs/:id/cancel",async req=>{const {tenant,principal}=await who(req,'self');await evolution.cancelRun(tenant,principal,z.string().uuid().parse(req.params.id));return {ok:true};});
  app.get<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/agent/learning/versions/:id",async req=>{const {tenant,principal}=await who(req,'self');return evolution.artifact(tenant,principal,req.params.id);});
  app.post<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/agent/learning/versions/:id",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['approve','reject']),note:z.string().max(300).optional()}).strict().parse(req.body);
    return b.action==='approve'?evolution.approve(tenant,principal,req.params.id,b.note):evolution.reject(tenant,principal,req.params.id,b.note??'');});
  app.post<P>("/v1/tenants/:tenant/agent/learning/rollback",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({program:Program,reason:z.string().min(3).max(300)}).strict().parse(req.body);return evolution.rollback(tenant,principal,b.program,b.reason);});
  app.put<P>("/v1/tenants/:tenant/agent/learning/settings",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({schedule:z.enum(['off','weekly']),minNewExamples:z.number().int().min(3).max(1000)}).strict().parse(req.body);return evolution.setSettings(tenant,principal,b);});
  app.get<P>("/v1/tenants/:tenant/agent/workspace-skills",async req=>{const {tenant,principal}=await who(req,'self');return wsSkills.list(tenant,principal);});
  app.post<{Params:{tenant:string;id:string;version:string}}>("/v1/tenants/:tenant/agent/workspace-skills/:id/:version",async req=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['approve','reject']),mode:z.enum(['auto','approve']).optional(),note:z.string().max(300).optional()}).strict().parse(req.body);
    return wsSkills.decide(tenant,principal,req.params.id,z.coerce.number().int().positive().parse(req.params.version),b);});
  // AGT-29: the task's shared thread. Participants read it; the owner's message on a waiting task is its answer.
  const thread=new TaskThread(cell);
  app.get<{Params:{tenant:string;book:string;task:string}}>("/v1/tenants/:tenant/books/:book/orchestrator/:task/thread",async req=>{const {tenant,principal}=await who(req,'self');return thread.list(tenant,req.params.book,principal,z.string().uuid().parse(req.params.task));});
  app.post<{Params:{tenant:string;book:string;task:string}}>("/v1/tenants/:tenant/books/:book/orchestrator/:task/thread",async(req,reply)=>{const {tenant,principal}=await who(req,'self');
    const b=z.object({text:z.string().min(1).max(2000)}).strict().parse(req.body);
    return reply.code(201).send(await tasks.postMessage(tenant,principal,req.params.book,z.string().uuid().parse(req.params.task),b.text));});
  app.get<P>("/v1/tenants/:tenant/books/:book/orchestrator-schedules",async req=>{const {tenant,principal}=await who(req,'self');return schedules.list(tenant,req.params.book,principal);});
  app.post<P>("/v1/tenants/:tenant/books/:book/orchestrator-schedules",async(req,reply)=>{
    const {tenant,principal}=await who(req,'self');
    const b=ScheduleInput.extend({mode:z.enum(['auto','finance','administration']).default('finance')}).parse(req.body);
    return reply.code(201).send(await schedules.create(tenant,req.params.book,principal,b,today()));
  });
  app.post<{Params:{tenant:string;book:string;id:string}}>("/v1/tenants/:tenant/books/:book/orchestrator-schedules/:id",async req=>{
    const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['pause','resume','end'])}).strict().parse(req.body);
    return schedules.decide(tenant,req.params.book,principal,z.string().uuid().parse(req.params.id),b.action,today());
  });
  // ------------------------------------------------------------ policy triggers (AGT-23)
  const triggers=new Triggers(cell);
  const conversations=new Conversations(cell);
  app.get<P>("/v1/tenants/:tenant/books/:book/agent-triggers",async req=>{const {tenant,principal}=await who(req,'self');return triggers.list(tenant,req.params.book,principal,today());});
  app.post<{Params:{tenant:string;book:string;id:string}}>("/v1/tenants/:tenant/books/:book/agent-triggers/:id",async req=>{
    const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['on','pause','off']),owner:z.string().min(3).max(200).optional()}).strict().parse(req.body);
    return triggers.set(tenant,req.params.book,principal,z.string().regex(/^[a-z-]{3,40}$/).parse(req.params.id),b,today());
  });
  // ------------------------------------------------------------ FDE workbench: change review and release gate (AGT-22)
  const changes=new Changes(cell);
  type CP={Params:{tenant:string;id:string}};
  app.get<{Params:{tenant:string};Querystring:{task?:string}}>("/v1/tenants/:tenant/agent-changes",async req=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});const task=req.query.task?z.string().uuid().parse(req.query.task):undefined;return changes.list(tenant,principal,{taskId:task});});
  app.get<CP>("/v1/tenants/:tenant/agent-changes/:id",async req=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});return changes.get(tenant,principal,z.string().uuid().parse(req.params.id));});
  app.get<CP>("/v1/tenants/:tenant/agent-changes/:id/patch",async(req,reply)=>{const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});const p=await changes.patch(tenant,principal,z.string().uuid().parse(req.params.id));
    return reply.header("content-type","text/x-patch; charset=utf-8").header("content-disposition",`attachment; filename="${p.name}"`).header("x-kuber-diff-sha256",p.diffSha).send(p.text);});
  app.post<CP>("/v1/tenants/:tenant/agent-changes/:id",async req=>{
    const {tenant,principal}=await who(req,"instance.manage",{allBooks:true});
    const b=z.strictObject({action:z.enum(['release','reject','withdraw','retest']),note:z.string().max(500).optional(),diffSha:z.string().regex(/^[0-9a-f]{64}$/).optional()}).parse(req.body);
    if(b.action==='retest')return changes.retest(tenant,principal,z.string().uuid().parse(req.params.id));
    return changes.decide(tenant,principal,z.string().uuid().parse(req.params.id),b.action,{note:b.note,diffSha:b.diffSha,stepUpAt:claimsOf.get(req)?.su});
  });
  // ------------------------------------------------------------ approval inbox, hand-offs and agent memory (AGT-19, AGT-12)
  const collab=new Collaboration(cell);
  app.get<P>("/v1/tenants/:tenant/books/:book/inbox",async req=>{const {tenant,principal}=await who(req,'self');return inbox(cell,tenant,req.params.book,principal);});
  app.post<{Params:{tenant:string;book:string;id:string}}>("/v1/tenants/:tenant/books/:book/handoffs/:id",async req=>{
    const {tenant,principal}=await who(req,'self');
    const b=z.object({status:z.enum(['done','declined']),note:z.string().max(500).default('')}).strict().parse(req.body);
    return collab.decideHandOff(tenant,req.params.book,principal,z.string().uuid().parse(req.params.id),b.status,b.note);
  });
  app.post<{Params:{tenant:string;book:string;id:string}}>("/v1/tenants/:tenant/books/:book/agent-memory/:id",async req=>{
    const {tenant,principal}=await who(req,'self');
    const b=z.object({action:z.enum(['confirm','forget'])}).strict().parse(req.body);
    const id=z.string().uuid().parse(req.params.id);
    return b.action==='confirm'?collab.confirmMemory(tenant,req.params.book,principal,id):collab.forget(tenant,req.params.book,principal,id);
  });
  app.get<{ Params: { tenant: string; book: string; task: string } }>("/v1/tenants/:tenant/books/:book/orchestrator/:task", async req => {
    const { tenant, principal } = await who(req, "self");
    return tasks.get(tenant, principal, req.params.book, z.string().uuid().parse(req.params.task));
  });
  // Token plan, phase 1 (27 Nov 2026): every round's progress log, and every model call of the task with its phase, cache figures and prompt sections.
  app.get<{ Params: { tenant: string; book: string; task: string } }>("/v1/tenants/:tenant/books/:book/orchestrator/:task/rounds", async req => {
    const { tenant, principal } = await who(req, "self");
    return { rounds: await tasks.rounds(tenant, principal, req.params.book, z.string().uuid().parse(req.params.task)) };
  });
  app.get<{ Params: { tenant: string; book: string; task: string } }>("/v1/tenants/:tenant/books/:book/orchestrator/:task/usage", async req => {
    const { tenant, principal } = await who(req, "self");
    const id = z.string().uuid().parse(req.params.task);
    await tasks.get(tenant, principal, req.params.book, id);
    return { calls: await new Usage(cell).calls(tenant, req.params.book, { taskId: id }) };
  });

  // ------------------------------------------------------------ copilot and MCP
  app.get<P>("/v1/tenants/:tenant/copilot", async (req) => { const { tenant } = await who(req, "read"); return { engine: await copilot.engineFor(tenant), suggestions: HELP, groups: HELP_GROUPS }; });
  // AGT-36: the agent answers a chat turn itself, inline, by default. Work goes to the Orchestrator queue only when it is
  // long-running, the person asked for the background, an inline answer ran out of budget, or there is no capacity;
  // the reply then says why and links the task. `stream: true` answers as NDJSON: progress lines, then the answer.
  const inlineGate=opts.inlineGate??new InlineGate();
  app.post<P>("/v1/tenants/:tenant/books/:book/copilot", async (req,reply) => {
    const b = z.object({ text: z.string().min(1).max(2000), history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(4000) })).max(20).default([]),
      project:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).optional(),requestId:z.string().uuid().optional(),mode:z.enum(["auto","finance","administration"]).default("auto"),sessionId: z.string().max(200).optional(), conversationId:z.string().uuid().optional(), accounting:z.object({from:IsoDate,to:IsoDate,postingDate:IsoDate}).refine(v=>v.from<=v.to,"Invalid accounting period").optional(),
      stream:z.boolean().default(false) }).parse(req.body);
    // Community: always the books assistant, answered here; development and background threads are Premium.
    const free=freeRequests.has(req);
    const mode=free?'finance' as const:resolveAgentMode(b.text,b.mode);
    const identity = await who(req, "self");
    // Development: an Admin (workspace settings, centre components), a Superuser (tenant coding: code.manage) or the
    // System Owner (instance administration through the Q-Kuber assistant: instance.manage, no workspace settings).
    const role = identity.member.role;
    const developmentAdmin = !free && (mode==="administration" || (!suppliedExample(b.text) && capabilityCommand(b.text))) && (role === "admin" || role === "superuser" || role === "system_owner");
    if(mode==="administration"&&!developmentAdmin)throw new IdentityError("forbidden","Administration and development require an administrator account",403);
    const {tenant, principal} = await who(req, developmentAdmin ? (role === "system_owner" ? "instance.manage" : "settings.manage") : "copilot");
    // AGT-25: a saved conversation supplies the history from the server (last turns verbatim, older ones summarised);
    // without one, the client's capped history is used and nothing is kept.
    const conv=b.conversationId?await conversations.context(tenant,req.params.book,principal,b.conversationId):null;
    const history=conv?conv.history:b.history.slice(-8);
    const book=req.params.book;
    /** Hand the request to the Orchestrator as a thread of this chat, and say why. */
    const enqueue=async(route:Extract<ChatRoute,{path:'queue'}>)=>{
      // Each chat thread is its own project, so threads run side by side; development keeps the chat's sandbox project.
      const task=await tasks.create(tenant,principal,book,{requestId:b.requestId??randomUUID(),goal:goalOf(b.text),...(mode==='administration'&&b.project?{project:b.project}:{}),history:history.slice(-9),accounting:b.accounting,mode:mode==='administration'?'administration':b.mode,start:true});
      const replyText=`${route.message} It runs as a thread beside this chat; you can keep chatting.`;
      const turn=b.conversationId?await conversations.append(tenant,book,principal,b.conversationId,{question:b.text,reply:replyText,refs:{task:task.id,outcome:'queued'}}):null;
      return {cards:[],suggestions:[],trace:[],answeredFrom:[],reply:replyText,engine:'orchestrator',outcome:'queued',turnId:task.id,task,queued:{reason:route.reason,message:route.message},
        ...(turn?{conversation:{id:b.conversationId,turn}}:{})};
    };
    const answerInline=async(onProgress?:(event:unknown)=>void)=>{
      const release=inlineGate.enter(principal);
      let answer:Awaited<ReturnType<typeof copilot.ask>>&{offer?:{kind:'background';message:string;text:string}};
      try{answer=await copilot.ask({ tenant, book, principal }, b.text, history, { mode:free?'finance':b.mode,...(free?{personalOnly:true}:{}),sessionId: b.sessionId ?? null,accounting:b.accounting,...(conv?{conversation:conv.manifest}:{}),...(onProgress?{onProgress}:{}) });}
      finally{release();}
      // Out of budget: ask the person whether to run it in the background (never moved silently).
      if(opts.orchestrator&&!free){const offer=offerBackground(b.text,answer);if(offer)answer={...answer,reply:`${answer.reply}\n\n${offer.message}`,offer:{kind:'background' as const,...offer}};}
      if(!b.conversationId)return {status:200,body:answer};
      const plans=(answer.cards??[]).filter((c:{kind?:string;status?:string})=>c.kind==='write'&&c.status==='proposed').map((c:{planId:string})=>c.planId);
      const turn=await conversations.append(tenant,book,principal,b.conversationId,{question:b.text,reply:answer.reply,refs:{...(plans.length?{plans}:{}),outcome:answer.outcome}});
      return {status:200,body:{...answer,conversation:{id:b.conversationId,turn}}};
    };
    // Premium work asked in a free workspace: say so and send the person to the subscription page (the web follows `upgrade`).
    const premiumAsk = free ? premiumRequest(b.text) : null;
    if (premiumAsk) {
      const answer = { ...upgradeReply(premiumAsk), cards: [], suggestions: [], trace: [], answeredFrom: [], engine: "kuber", outcome: "answered" as const, turnId: randomUUID() };
      if (!b.stream) return reply.code(200).send(answer);
      reply.hijack(); const rawUp = reply.raw;
      rawUp.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
      rawUp.write(JSON.stringify({ type: "answer", status: 200, answer }) + "\n"); rawUp.end(); return;
    }
    const route:ChatRoute=opts.orchestrator&&!free?routeChat(b.text,mode,inlineGate.busy(principal)):{path:'inline'};
    /** Busy: ask before moving anything to the Orchestrator (the person's yes is the background request). */
    const askFirst=async(r:Extract<ChatRoute,{path:'ask'}>)=>{
      const answer={reply:r.message,cards:[],suggestions:[],trace:[],answeredFrom:[],engine:'kuber',outcome:'answered' as const,turnId:randomUUID(),offer:{kind:'background' as const,message:r.message,text:continueSuggestion(b.text)}};
      const turn=b.conversationId?await conversations.append(tenant,book,principal,b.conversationId,{question:b.text,reply:r.message,refs:{outcome:'answered'}}):null;
      return {...answer,...(turn?{conversation:{id:b.conversationId,turn}}:{})};
    };
    if(!b.stream){
      if(route.path==='queue')return reply.code(202).send(await enqueue(route));
      if(route.path==='ask')return reply.code(200).send(await askFirst(route));
      const out=await answerInline();return reply.code(out.status).send(out.body);
    }
    // Streamed: one JSON object per line. Errors after the headers are sent travel as an `error` line.
    reply.hijack();
    const raw=reply.raw;
    raw.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'});
    const line=(o:unknown)=>{if(!raw.writableEnded)raw.write(JSON.stringify(o)+'\n');};
    try{
      if(route.path==='queue'){line({type:'answer',status:202,answer:await enqueue(route)});}
      else if(route.path==='ask'){line({type:'route',path:'ask'});line({type:'answer',status:200,answer:await askFirst(route)});}
      else{line({type:'route',path:'inline'});const out=await answerInline(event=>line({type:'progress',event}));line({type:'answer',status:out.status,answer:out.body});}
    }catch(e){
      const err=e as {statusCode?:number;code?:string;message?:string};
      line({type:'error',status:err.statusCode??500,code:err.code??'error',message:err.statusCode&&err.statusCode<500?err.message??'Q-Kuber could not answer.':'Q-Kuber could not answer.'});
    }finally{raw.end();}
  });
  // ------------------------------------------------------------ notifications (AGT-28)
  const notifications=new Notifications(cell);
  app.get<P>("/v1/tenants/:tenant/books/:book/notifications",async req=>{const {tenant,principal}=await who(req,'self');const q=req.query as {unread?:string;limit?:string};
    return notifications.list(tenant,req.params.book,principal,{unread:q.unread==='1',limit:q.limit===undefined?50:Math.max(0,Math.min(200,Number(q.limit)||0))});});
  app.post<P>("/v1/tenants/:tenant/books/:book/notifications/read",async req=>{const {tenant,principal}=await who(req,'self');const b=z.object({id:z.union([z.string().uuid(),z.literal('all')])}).strict().parse(req.body);
    return {marked:await notifications.markRead(tenant,req.params.book,principal,b.id)};});
  app.get<P>("/v1/tenants/:tenant/notification-settings",async req=>{const {tenant,principal}=await who(req,'self');return notifications.settings(tenant,principal);});
  app.put<P>("/v1/tenants/:tenant/notification-settings",async req=>{const {tenant,principal}=await who(req,'self');const b=z.object({webhook:z.string().max(500).nullable()}).strict().parse(req.body);return notifications.setWebhook(tenant,principal,b.webhook);});
  // ------------------------------------------------------------ saved conversations (AGT-25)
  app.get<P>("/v1/tenants/:tenant/books/:book/conversations",async req=>{const {tenant,principal}=await who(req,'self');return conversations.list(tenant,req.params.book,principal);});
  app.get<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/conversations/:id",async req=>{const {tenant,principal}=await who(req,'self');return conversations.get(tenant,principal,z.string().uuid().parse(req.params.id));});
  app.post<{Params:{tenant:string;id:string}}>("/v1/tenants/:tenant/conversations/:id/forget",async(req,reply)=>{const {tenant,principal}=await who(req,'self');await conversations.forget(tenant,principal,z.string().uuid().parse(req.params.id));return reply.code(204).send();});
  registerVoiceRoutes(app, cell, (req, action) => who(req, action), voice, tasks);
  if (opts.mcpGrants?.size) registerMcp(app, cell, opts.mcpGrants);
  registerDeviceRoutes(app, cell);
  registerConnectorRoutes(app, cell, replay);

  // ------------------------------------------------------------ identity: passkeys and members
  // Ceremonies are signed by the BFF without a principal (nobody is signed in yet); the passkey
  // itself is verified here against the credentials the core holds.
  const ceremony = (req: FastifyRequest) => {
    const c = claimsOf.get(req);
    if (!c?.tenant) throw new AuthError("unauthenticated", "request is not authenticated");
    return c.tenant;
  };
  /** The session a sign-in ceremony is about to start (optional): bound to the verified principal and passkey. */
  const startingSession = (req: FastifyRequest) => claimsOf.get(req)?.sid ?? null;
  const Json = z.record(z.string(), z.unknown());
  // ORG-14: the platform mail that makes self sign-up email first (set once the mailer exists, below). While it
  // is on, a new workspace is created only from the emailed link; invitations and recovery are unchanged.
  let signupMailer: Mailer | null = null;
  const fromLinkOnly = (b: { enrolment?: string; signup?: string }) => {
    if (signupMailer && b.enrolment === undefined && b.signup === undefined)
      throw new IdentityError("signup_by_email", "create your account from the link sent to your email", 403);
  };
  app.post<P>("/v1/tenants/:tenant/identity/registration/options", async (req) => {
    // The name is optional with an invitation or recovery code (the code already names the person).
    const b = z.object({ displayName: z.string().max(80).optional(), enrolment: z.string().min(16).max(128).optional(), email: z.string().max(320).optional(),
      signup: z.string().min(16).max(128).optional() }).parse(req.body);
    const tenant = ceremony(req);
    fromLinkOnly(b);
    return cell.identity.registrationOptions(tenant, b);
  });
  app.post<P>("/v1/tenants/:tenant/identity/registration/verify", async (req, reply) => {
    const b = z.object({ displayName: z.string().max(80).optional(), enrolment: z.string().min(16).max(128).optional(), email: z.string().max(320).optional(),
      signup: z.string().min(16).max(128).optional(), response: Json }).parse(req.body);
    const tenant = ceremony(req);
    fromLinkOnly(b);
    return reply.code(201).send(await cell.identity.register(tenant, { ...b, response: b.response as never, session: startingSession(req) }));
  });
  app.post<P>("/v1/tenants/:tenant/identity/authentication/options", async (req) => cell.identity.authenticationOptions(ceremony(req)));
  app.post<P>("/v1/tenants/:tenant/identity/authentication/verify", async (req) => {
    const b = z.object({ response: Json }).parse(req.body);
    return cell.identity.authenticate(ceremony(req), { response: b.response as never, session: startingSession(req) });
  });
  app.post<P>("/v1/tenants/:tenant/identity/dev-signin", async (req) => {
    const b = z.object({ name: z.string().min(2).max(80) }).parse(req.body);
    return cell.identity.devSignIn(ceremony(req), b.name, startingSession(req));
  });
  // Sign-out: revoke the session this request was signed for. No membership check: a person whose
  // membership was revoked can still end their session.
  app.post<P>("/v1/tenants/:tenant/sessions/revoke", async (req, reply) => {
    const c = claimsOf.get(req);
    if (!c?.tenant || !c.principal || !c.sid) throw new AuthError("unauthenticated", "sign-out needs a signed-in session");
    await cell.identity.revokeSession(c.tenant, c.sid, Principal.parse(c.principal));
    return reply.code(204).send();
  });
  // Passkeys: a member lists and revokes their own; an owner (members.manage) may revoke anyone's.
  app.get<P>("/v1/tenants/:tenant/me/credentials", async (req) => { const { tenant, principal } = await who(req, "self"); return cell.identity.credentials(tenant, principal); });
  app.post<{ Params: { tenant: string; id: string } }>("/v1/tenants/:tenant/credentials/:id/revoke", async (req, reply) => {
    const { tenant, principal, member } = await who(req, "self");
    const anyMember = can(member.role, "members.manage") && member.books === null;
    await cell.identity.revokeCredential(tenant, principal, req.params.id, { anyMember });
    return reply.code(204).send();
  });
  // The member and what their role allows, so surfaces show only what the core would accept.
  // `passkeys` and `warnings`: an owner or controller with a single passkey is told to register a second (design 16.4).
  app.get<P>("/v1/tenants/:tenant/me", async (req) => {
    const { tenant, principal, member } = await who(req, "self");
    const permissions = cell.identity.permissionsOf(tenant, principal, member.role);
    return { ...member, permissions, languageAdmin: canSeedLanguages(cell, tenant, principal, permissions), guest: cell.identity.isGuest(tenant, principal), platformOperator: isPlatformOperator(cell, tenant, principal) && can(member.role, "settings.manage"),
      ...(await cell.identity.passkeyStatus(tenant, principal)) };
  });
  app.get<P>("/v1/tenants/:tenant/members", async (req) => { const { tenant } = await who(req, "members.read", { allBooks: true }); return cell.identity.members(tenant); });
  app.post<P>("/v1/tenants/:tenant/members/invitations", async (req, reply) => {
    const { tenant, principal } = await who(req, "members.manage", { allBooks: true });
    // Role model v2 roles; a legacy name (owner, preparer, ...) stands for its role, and the new member gets the new prefix.
    // Customers and suppliers are bound to one party of the party master (partyId).
    const b = z.object({ role: z.enum([...PERSON_ROLES, ...(Object.keys(LEGACY_ALIASES) as (keyof typeof LEGACY_ALIASES)[])] as [string, ...string[]]), displayName: z.string().min(2).max(80),
      books: z.array(z.string().min(1)).min(1).nullable().default(null), ttlHours: z.number().int().min(1).max(24 * 14).optional(),
      partyId: Id.optional() }).parse(req.body) as Parameters<typeof cell.identity.invite>[2];
    return reply.code(201).send(await cell.identity.invite(tenant, principal, b));
  });
  app.post<{ Params: { tenant: string; principal: string } }>("/v1/tenants/:tenant/members/:principal/revoke", async (req, reply) => {
    const { tenant, principal } = await who(req, "members.manage", { allBooks: true });
    await cell.identity.revoke(tenant, principal, req.params.principal);
    return reply.code(204).send();
  });
  type M = { Params: { tenant: string; principal: string } };
  // A role and/or book-scope change; a role change answers with the successor principal.
  app.patch<M>("/v1/tenants/:tenant/members/:principal", async (req) => {
    const { tenant, principal } = await who(req, "members.manage", { allBooks: true });
    const b = z.object({ role: z.enum(PERSON_ROLES).optional(), books: z.array(z.string().min(1).max(64)).min(1).nullable().optional() })
      .refine((x) => x.role !== undefined || x.books !== undefined, "change role, books or both").parse(req.body);
    return cell.identity.changeMember(tenant, principal, req.params.principal, b);
  });
  // Every active member's passkeys (member management); revocation is the one route above.
  app.get<P>("/v1/tenants/:tenant/credentials", async (req) => { const { tenant } = await who(req, "members.read", { allBooks: true }); return cell.identity.credentials(tenant); });
  // Every paired device (Phase 3), workspace-wide — same read scope as passkeys. A member revokes
  // their own; an owner (members.manage) may revoke anyone's, exactly like a passkey.
  app.get<P>("/v1/tenants/:tenant/devices", async (req) => { const { tenant } = await who(req, "members.read", { allBooks: true }); return cell.identity.devices(tenant); });
  app.post<{ Params: { tenant: string; deviceId: string } }>("/v1/tenants/:tenant/devices/:deviceId/revoke", async (req, reply) => {
    const { tenant, principal, member } = await who(req, "self");
    const anyMember = can(member.role, "members.manage") && member.books === null;
    await cell.identity.revokeDevice(tenant, principal, req.params.deviceId, { anyMember });
    return reply.code(204).send();
  });
  // Step-up: a signed-in person re-confirms with their own passkey before a sensitive approval.
  // The BFF then carries the time of that confirmation in its signed assertions (claim `su`).
  app.post<P>("/v1/tenants/:tenant/identity/stepup/options", async (req) => {
    const { tenant, principal } = await who(req, "self");
    return cell.identity.stepUpOptions(tenant, principal);
  });
  app.post<P>("/v1/tenants/:tenant/identity/stepup/verify", async (req) => {
    const { tenant, principal } = await who(req, "self");
    const b = z.union([z.object({ response: Json }), z.object({ dev: z.literal(true) })]).parse(req.body);
    return "dev" in b ? cell.identity.devStepUp(tenant, principal) : cell.identity.stepUp(tenant, principal, { response: b.response as never });
  });
  // Another passkey for the signed-in member (design 16.4: owners and controllers keep two). A member
  // who has a passkey confirms with it first (step-up, claim `su`).
  app.post<P>("/v1/tenants/:tenant/identity/passkeys/options", async (req) => {
    const { tenant, principal } = await who(req, "self");
    return cell.identity.addPasskeyOptions(tenant, principal);
  });
  app.post<P>("/v1/tenants/:tenant/identity/passkeys/verify", async (req, reply) => {
    const { tenant, principal } = await who(req, "self");
    const b = z.object({ response: Json }).parse(req.body);
    return reply.code(201).send(await cell.identity.addPasskey(tenant, principal, { response: b.response as never, stepUpAt: claimsOf.get(req)?.su }));
  });
  // A device (Phase 3: native apps) pairs to the signed-in member's OWN principal, never one the
  // request names — same step-up rule as another passkey (design 16.4).
  app.post<P>("/v1/tenants/:tenant/identity/devices/pairing-code", async (req) => {
    const { tenant, principal } = await who(req, "self");
    return cell.identity.requestDevicePairingCode(tenant, principal, { stepUpAt: claimsOf.get(req)?.su });
  });
  // The iOS app's Workspace tab (a web view) opens the web app signed in as the device's member. The
  // device itself asks, with its own signed request (a browser session cannot), for a one-time code...
  app.post<P>("/v1/tenants/:tenant/identity/devices/web-handoff", async (req) => {
    const deviceId = deviceOf.get(req);
    if (!deviceId) throw new AccessDenied("only a paired device can ask for its own web sign-in code");
    const { tenant } = await who(req, "self");
    return cell.identity.requestDeviceWebHandoff(tenant, deviceId);
  });
  // ...which the web tier, signing as a sign-in ceremony for the session it is about to start,
  // redeems once for that device's member. The session is bound to the device.
  app.post<P>("/v1/tenants/:tenant/identity/devices/web-handoff/redeem", async (req) => {
    if (deviceOf.has(req)) throw new AccessDenied("a device's web sign-in code is redeemed by the web tier, not the device");
    const tenant = ceremony(req);
    const sid = startingSession(req);
    if (!sid) throw new AuthError("no_session", "redeeming a web sign-in code needs the session it will start");
    const b = z.object({ code: z.string().min(16).max(128) }).parse(req.body);
    return cell.identity.redeemDeviceWebHandoff(tenant, b.code, sid);
  });
  // ORG-07: reset by email and the member's recovery email.
  const policy = opts.platformPolicy ?? platformPolicyFromEnv();
  const platformMailer = opts.mailer === undefined ? (() => {
    try { return mailerFromEnv(process.env, new URL(cell.identity.origins[0] ?? "http://localhost").hostname); }
    catch (e) { console.error(`platform mail is off: ${e instanceof Error ? e.message : String(e)}`); return null; }
  })() : opts.mailer;
  const tenantMail = new TenantMail(cell, { platform: platformMailer, fallback: policy.mailFallback });
  if (opts.signupEmailFirst ?? process.env.KUBER_SIGNUP_EMAIL_FIRST !== "off") signupMailer = platformMailer;
  const tenantModels = opts.tenantModels ?? new TenantModels(cell, { middleware: null, platform: copilot.reasoner, policy });
  // ORG-08/09: the workspace's own model provider and message service (Settings → Admin).
  // The approved mailbox connector: read on a timer (KUBER_MAILBOX_POLL_MINUTES, default 15; 0 switches the timer off) and on "Read now".
  const mailbox = opts.mailbox ?? new MailboxConnector(cell, { allowPrivate: () => process.env.KUBER_INTEGRATIONS_ALLOW_PRIVATE === "true",
    ...(opts.mailboxOpener ? { open: opts.mailboxOpener } : {}), ...(opts.integrationResolve ? { resolve: opts.integrationResolve } : {}) });
  const pollMinutes = opts.mailboxPollMinutes ?? Number(process.env.KUBER_MAILBOX_POLL_MINUTES ?? 15);
  if (Number.isFinite(pollMinutes) && pollMinutes > 0) {
    const poller = setInterval(() => { mailbox.runAll().catch((e) => app.log.warn({ err: e instanceof Error ? e.message : String(e) }, "mailbox poll failed")); }, Math.max(1, pollMinutes) * 60_000);
    poller.unref();
    app.addHook("onClose", async () => clearInterval(poller));
  }
  const tenantOtp = opts.tenantOtp ?? new TenantOtp(cell, opts.integrationFetch ? { fetch: opts.integrationFetch } : {});
  registerTenantKeyRoutes(app, cell, { who: (req, a, sc) => who(req, a, sc), stepUpAt: (req) => claimsOf.get(req)?.su });
  registerSnapshotRoutes(app, cell, { who: (req, a, sc) => who(req, a, sc), stepUpAt: (req) => claimsOf.get(req)?.su });
  registerIntegrationRoutes(app, cell, { who: (req, a, sc) => who(req, a, sc), stepUpAt: (req) => claimsOf.get(req)?.su, models: tenantModels, mail: tenantMail, mailbox, otp: tenantOtp, policy,
    allowPrivate: () => process.env.KUBER_INTEGRATIONS_ALLOW_PRIVATE === "true",
    ...(opts.integrationFetch ? { fetch: opts.integrationFetch } : {}), ...(opts.integrationResolve ? { resolve: opts.integrationResolve } : {}) });
  registerRecoveryRoutes(app, cell, { who, ceremony, stepUpAt: (req) => claimsOf.get(req)?.su,
    mailerFor: tenantMail.mailerFor, signupMailer,
    publicUrl: opts.publicUrl ?? process.env.KUBER_PUBLIC_URL ?? cell.identity.origins[0] ?? "http://localhost:3000" });
  registerDemoContactRoutes(app, cell, { ceremony, startingSession,
    mailer: process.env.KUBER_DEMO_CONTACT === "off" ? null : platformMailer, whatsapp: opts.demoWhatsApp === undefined ? whatsappFromEnv(process.env) : opts.demoWhatsApp,
    contact: process.env.KUBER_CONTACT_EMAIL?.trim() || "crew@qkuber.com" });
  app.get<P>("/v1/tenants/:tenant/settings/separation", async (req) => cell.identity.settings((await who(req, "read")).tenant));
  // Separation of duties is authority (role model v2): a superuser changes it, not an admin.
  // `soloSuperuser` is the single-superuser exception; its earlier name `soloOwner` is still accepted.
  app.put<P>("/v1/tenants/:tenant/settings/separation", async (req) => {
    const { tenant, principal } = await who(req, "authority.manage", { allBooks: true });
    const b = z.object({ soloSuperuser: z.boolean().optional(), soloOwner: z.boolean().optional(), sodLimitPaise: z.string().regex(/^\d+$/).nullable(),
      requireTwoAuthenticators: z.boolean().optional(), emailRecovery: z.boolean().optional(), selfApproveFallback: z.boolean().optional(), requireSecondApprover: z.boolean().optional() }).refine((x) => x.soloSuperuser !== undefined || x.soloOwner !== undefined, "give soloSuperuser").parse(req.body);
    return cell.identity.setSettings(tenant, principal, b);
  });
  // ORG-10 reporting lines: everyone who reads members sees them; an Admin names the Head of Staff
  // (settings.manage) and sets who each person reports to (members.manage).
  app.get<P>("/v1/tenants/:tenant/settings/reporting", async (req) => cell.identity.orgChart((await who(req, "members.read", { allBooks: true })).tenant));
  app.put<P>("/v1/tenants/:tenant/settings/reporting/head-of-staff", async (req) => {
    const { tenant, principal } = await who(req, "settings.manage", { allBooks: true });
    const b = z.object({ principal: z.string().min(3).max(200) }).parse(req.body);
    return cell.identity.setHeadOfStaff(tenant, principal, b.principal);
  });
  app.put<{ Params: { tenant: string; book: string; principal: string } }>("/v1/tenants/:tenant/members/:principal/reports-to", async (req) => {
    const { tenant, principal } = await who(req, "members.manage", { allBooks: true });
    const b = z.object({ reportsTo: z.string().min(3).max(200).nullable() }).parse(req.body);
    return cell.identity.setReportsTo(tenant, principal, req.params.principal, b.reportsTo);
  });
  registerSkillRoutes(app, cell, who);

  // AI integration settings: non-financial workspace settings (settings.manage — the admin role has
  // it, unlike authority.manage), not authority (who approves what).
  // Organisation settings: every member reads them (menus, Record screen and reports react to the
  // type, framework and modules); saving checks the caller's role inside (structure needs account.close).
  app.get<P>("/v1/tenants/:tenant/organisation", async (req) => {
    const { tenant } = await who(req, "self");
    return { organisation: await cell.identity.organisation(tenant) };
  });
  app.put<P>("/v1/tenants/:tenant/organisation", async (req) => {
    const { tenant, principal } = await who(req, "self");
    const b = z.object({ profile: z.unknown(), expectedVersion: z.number().int().nonnegative() }).parse(req.body);
    return { organisation: await cell.identity.setOrganisation(tenant, principal, b.profile as never, b.expectedVersion) };
  });
  // The seat licence: set by the platform operator (identity-cli licence), read by whoever manages members.
  app.get<P>("/v1/tenants/:tenant/licence", async (req) => {
    const { tenant } = await who(req, "members.read", { allBooks: true });
    return cell.identity.licence(tenant);
  });
  app.get<P>("/v1/tenants/:tenant/settings/admin", async (req) => cell.identity.adminSettings((await who(req, "settings.manage", { allBooks: true })).tenant));
  app.put<P>("/v1/tenants/:tenant/settings/admin", async (req) => {
    const { tenant, principal } = await who(req, "settings.manage", { allBooks: true });
    const b = z.object({
      apiKey: z.string().min(1).nullable().optional(), llmDocumentsEnabled: z.boolean().optional(), llmClassifyEnabled: z.boolean().optional(),
      llmModel: z.string().min(1).nullable().optional(),
      allowPostedTransactionEdits: z.boolean().optional(),
      approveProcessing: z.object({ location: z.string().min(2).max(80) }).nullable().optional(),
      agentTokensPerDay: z.number().int().min(10_000).max(1_000_000_000).nullable().optional(),
      agentStallRounds: z.number().int().min(1).max(20).nullable().optional(),
      developmentUsesProvider: z.boolean().optional(),
    }).parse(req.body);
    return cell.identity.updateAdminSettings(tenant, principal, b);
  });

  /**
   * Signing a high-risk command, step 1 (design 14.4/16.4): the person asks to sign one command. The
   * core checks they may carry it out at all, renders the summary from the command itself, and
   * answers with WebAuthn options whose challenge is the command digest, the digest inputs and the
   * summary to show before the passkey prompt. `required: false` when this command needs no signature.
   */
  app.post<P>("/v1/tenants/:tenant/signing/options", async (req, reply) => {
    const r = SigningRequest.parse(req.body);
    let tenant: string, principal: string, intent: SigningIntent | null, reason: string | null;
    if (r.action === "plan.commit" || r.action === "plan.approve") {
      ({ tenant, principal } = await who(req, "read"));
      const plan = await cell.ops.get(tenant, r.planId);
      if (plan.status !== "proposed" || plan.kind !== "write") return { required: false, reason: null };
      const approvedBy = r.action === "plan.commit" ? await cell.ops.activeApprover(tenant, plan.planId, r.hash, principal) : null;
      if (approvedBy) return { required: false, reason: `carries out the approval by ${approvedBy}` };
      await cell.identity.check({ step: r.action === "plan.commit" ? "commit" : "approve", tenant, book: plan.bookId, principal, op: { name: plan.op, kind: plan.kind, gate: plan.gate }, plan });
      const stale = await cell.ops.staleReason(tenant, plan.planId);
      if (stale) return reply.code(409).send({ error: "stale", message: stale });
      reason = await cell.identity.stepUpReason(tenant, plan);
      intent = reason ? await planIntent(cell, tenant, r.planId, r.hash, r.action) : null;
    } else if (r.action === "draft.approve") {
      let member: Member;
      ({ tenant, principal, member } = await who(req, "draft.decide"));
      await draftInScope(tenant, member, r.draftId);
      const d = await draftIntent(cell, tenant, r.draftId, r.accountId);
      reason = await amountReason(cell, tenant, d.amount);
      intent = reason ? d : null;
    } else if (r.action === "journal.ratify") {
      ({ tenant, principal } = await who(req, "journal.ratify", { allBooks: true }));
      const d = await ratifyIntent(cell, tenant, r.journalId);
      reason = d ? await amountReason(cell, tenant, d.amount) : null;
      intent = reason ? d : null;
    } else if (r.action === "migration.golive") {
      // FIN-MIG-02: a superuser signs the cut-over over the project's comparison and checklist.
      const proj = await cell.migration.project(req.params.tenant, r.projectId);
      if (!proj) return reply.code(404).send({ error: "no_project", message: `no migration project ${r.projectId}` });
      ({ tenant, principal } = await who(req, "authority.manage", { book: proj.bookId }));
      reason = "going live: the cut-over decision";
      intent = await goLiveIntent(cell, tenant, r.projectId, r.comparisonId);
    } else {
      ({ tenant, principal } = await who(req, "period.lock", { book: r.book }));
      reason = "locking a period";
      intent = lockIntent(r.book, r.periodEnd, r.level);
    }
    if (!intent) return { required: false, reason: null };
    const { amount: _amount, ...pure } = intent as SigningIntent & { amount?: bigint };
    return { required: true, reason, ...(await cell.identity.signingOptions(tenant, principal, pure)) };
  });

  // ------------------------------------------------------------ operations: simulate, then commit
  app.get<P>("/v1/tenants/:tenant/ops", async (req) => { await who(req, "read"); return cell.ops.list(); });
  app.post<{ Params: { tenant: string; book: string; op: string } }>("/v1/tenants/:tenant/books/:book/ops/:op", async (req) => {
    // Membership and book here; role (prepare vs read) in the ops guard.
    const { tenant, principal } = await who(req, "read");
    return cell.ops.plan(tenant, req.params.book, principal, req.params.op, req.body ?? {});
  });
  app.get<P>("/v1/tenants/:tenant/books/:book/plans", async (req, reply) => {
    const { tenant } = await who(req, "read"); const q = req.query as PageQ;
    const p = await cell.ops.pendingPage(tenant, req.params.book, { limit: pageOf(q).limit, before: q.before || undefined });
    if (p.next) reply.header("x-next-cursor", p.next);
    return p.items;
  });
  app.get<T>("/v1/tenants/:tenant/plans/:id", async (req) => {
    const { tenant, member } = await who(req, "read");
    const p = await cell.ops.get(tenant, req.params.id);
    if (!inScope(member, p.bookId)) throw new AccessDenied(`plan ${req.params.id} is outside your books`);
    return p;
  });
  app.post<T>("/v1/tenants/:tenant/plans/:id/commit", async (req, reply) => {
    const { tenant, principal } = await who(req, "read");          // role, book and maker-checker: ops guard
    const b = z.object({ hash: z.string().length(64), assertion: Assertion }).parse(req.body);
    // Period operations and amounts above the approval limit are signed commands (design 14.4/16.4):
    // the committer's passkey signs this exact plan, and the signature is verified and stored with
    // PlanApproved in the commit's transaction. The guard runs first, so nobody is asked to sign a
    // plan they could not approve anyway.
    const plan = await cell.ops.get(tenant, req.params.id);
    // FIN-MDM-04: carrying out someone else's recorded approval needs no signature from the executor:
    // the approver signed when approving (POST …/approve), and ops.commit re-checks their authority.
    const approvedBy = plan.status === "proposed" && !principal.startsWith("agent:") ? await cell.ops.activeApprover(tenant, plan.planId, b.hash, principal) : null;
    let attest: Attest | null = null;
    if (plan.status === "proposed" && plan.kind === "write" && !principal.startsWith("agent:") && !approvedBy) {
      await cell.identity.check({ step: "commit", tenant, book: plan.bookId, principal, op: { name: plan.op, kind: plan.kind, gate: plan.gate }, plan });
      // Out of date: say so before asking anyone to sign it.
      const stale = await cell.ops.staleReason(tenant, plan.planId);
      if (stale) return reply.code(409).send({ error: "stale", message: stale });
      const reason = await cell.identity.stepUpReason(tenant, plan);
      if (reason) {
        attest = await attestFor(req, tenant, principal, b.assertion, () => planIntent(cell, tenant, req.params.id, b.hash, "plan.commit"));
        if (!attest) return signatureRequired(reply, "plan.commit", reason);
      }
    }
    const r = await cell.ops.commit(tenant, req.params.id, principal, b.hash, attest ? { attest } : {});
    return reply.code(r.status === "committed" ? 200 : 202).send(r);
  });
  // Prepare an open plan again on the book as it is now (the book moved since it was simulated), withdrawing the old one.
  app.post<T>("/v1/tenants/:tenant/plans/:id/refresh", async (req) => {
    const { tenant, principal } = await who(req, "read");
    return cell.ops.refresh(tenant, req.params.id, principal);
  });
  app.post<T>("/v1/tenants/:tenant/plans/:id/discard", async (req) => {
    const { tenant, principal } = await who(req, "read");
    const b = z.object({ reason: DecisionReason.optional() }).parse(req.body ?? {});
    return cell.ops.discard(tenant, req.params.id, principal, b.reason);
  });

  // ------------------------------------------------------------ journal lifecycle (FIN-GL-01)
  // One vocabulary over every path an entry takes: draft, submitted, approved, posting, posted, failed.
  app.get<P>("/v1/tenants/:tenant/books/:book/journal-lifecycle", async (req) => {
    const { tenant } = await who(req, "read");
    return journalLifecycle(cell, tenant, req.params.book);
  });

  // ------------------------------------------------------------ schedules (FIN-GL-02/03)
  // Defined here, approved once through the schedule_approve operation (plan + commit), run by `ops run-schedules`.
  // Lines take debit/credit in rupees like /journals; a recognition total is in rupees; responses are in paise.
  const ScheduleApi = z.object({
    lines: z.array(ApiLine).min(2).optional(),
    recognition: z.object({ total: z.string() }).passthrough().optional(),
  }).passthrough();
  app.post<P>("/v1/tenants/:tenant/books/:book/schedules", async (req, reply) => {
    const { tenant, principal } = await who(req, "read");                      // plan.prepare: ops guard, in create
    const b = ScheduleApi.parse(req.body ?? {});
    const input = { ...b, ...(b.lines ? { lines: b.lines.map(toLine) } : {}),
      ...(b.recognition ? { recognition: { ...b.recognition, total: parseAmount(b.recognition.total).toString() } } : {}) };
    return reply.code(201).send(await cell.ops.schedules.create(tenant, req.params.book, principal, input));
  });
  app.get<P>("/v1/tenants/:tenant/books/:book/schedules", async (req) => cell.ops.schedules.list((await who(req, "read")).tenant, req.params.book));
  app.get<R>("/v1/tenants/:tenant/books/:book/schedules/reconciliation", async (req) =>
    cell.ops.schedules.reconciliation((await who(req, "read")).tenant, req.params.book, { to: dates(req.query).to }));
  app.get<P>("/v1/tenants/:tenant/books/:book/schedules/exceptions", async (req) => cell.ops.schedules.exceptions((await who(req, "read")).tenant, req.params.book));
  app.get<T>("/v1/tenants/:tenant/schedules/:id", async (req) => {
    const { tenant, member } = await who(req, "read");
    const v = await cell.ops.schedules.get(tenant, req.params.id);
    if (!inScope(member, v.bookId)) throw new AccessDenied(`schedule ${req.params.id} is outside your books`);
    return v;
  });
  app.post<T>("/v1/tenants/:tenant/schedules/exceptions/:id/dismiss", async (req) => {
    const { tenant, principal } = await who(req, "read");                      // plan.prepare in the book: ops guard
    const b = z.object({ note: z.string().min(3).max(500) }).parse(req.body);
    return cell.ops.schedules.dismissException(tenant, req.params.id, principal, b.note);
  });
  // Run due occurrences now (the same runner as `ops run-schedules`); postings are made as system:scheduler under each approval.
  app.post<P>("/v1/tenants/:tenant/books/:book/schedules/run", async (req) => {
    const { tenant } = await who(req, "plan.approve.period");
    const b = z.object({ asOf: IsoDate.optional() }).parse(req.body ?? {});
    return cell.ops.runSchedules(tenant, b.asOf);
  });

  // ------------------------------------------------------------ suspense (FIN-GL-05)
  app.get<R>("/v1/tenants/:tenant/books/:book/suspense/items", async (req) => {
    const t = await reader(req);
    const q = z.object({ status: z.enum(["open", "resolved"]).optional(), asOf: IsoDate.optional() }).passthrough().parse(req.query);
    return cell.agent.suspense.list(t, req.params.book, { status: q.status, asOf: q.asOf });
  });
  app.get<R>("/v1/tenants/:tenant/books/:book/suspense/roll-forward", async (req) => {
    const t = await reader(req);
    // default: the book's fiscal year to date (FIN-MDM-01 fiscal year start)
    const q = z.object({ from: IsoDate.optional(), to: IsoDate.optional() }).parse(req.query);
    const to = q.to ?? clock();
    const from = q.from ?? financialYear(to, fiscalStart(await cell.gl.state(t, req.params.book))).from;
    return cell.agent.suspense.rollForward(t, req.params.book, from, to);
  });
  app.post<T>("/v1/tenants/:tenant/suspense/items/:id/assign", async (req) => {
    const { tenant, principal } = await who(req, "draft.decide");
    const b = z.object({ owner: z.string().min(1).max(200) }).parse(req.body);
    return cell.agent.suspense.assign(tenant, req.params.id, b.owner, principal);          // book scope: module guard
  });

  // INT-ANCHOR-01: proof that an event and its workflow sit under heads anchored on the distributed ledger.
  app.get<{ Params: { tenant: string; eventId: string } }>("/v1/tenants/:tenant/audit/events/:eventId/certificate", async (req, reply) => {
    const { tenant } = await who(req, "read", { allBooks: true });
    if (!cell.anchorer) return reply.code(409).send({ error: "anchoring_off", message: "ledger anchoring is not configured on this deployment" });
    const eventId = z.string().uuid().parse(req.params.eventId);
    const cert = await auditCertificate(cell.store, cell.anchorer.namespace, tenant, eventId);
    if (!cert) return reply.code(404).send({ error: "not_found", message: "no such event in this workspace" });
    return cert;
  });

  app.get<P>("/v1/tenants/:tenant/books/:book/verify", async (req) => {
    const broken = await cell.gl.verify((await who(req, "read")).tenant, req.params.book);
    return { intact: broken === null, firstBrokenJournal: broken };
  });

  // ------------------------------------------------------------ finance controls (FIN-MDM-04/05, FIN-OPS-02/03)
  /** The authenticated person, no action check: for services that check a named action themselves. */
  const authn = async (req: FastifyRequest) => {
    const c = claimsOf.get(req);
    if (!c?.tenant) throw new AuthError("unauthenticated", "request is not authenticated");
    if (!c.principal) throw new AuthError("unauthenticated", "this request needs a signed-in person");
    return { tenant: c.tenant, principal: Principal.parse(c.principal) };
  };
  registerFinRoutes(app, cell, who, attestFor, signatureRequired, Assertion, authn, (req) => claimsOf.get(req)?.su);
  const governance = opts.governance ?? createGovernance(cell);
  registerAgentRoutes(app, cell, governance, authn);
  registerBlogRoutes(app, cell, who);
  registerAdminRoutes(app, cell, who, (req) => claimsOf.get(req)?.su, () => governance.register());
  registerUiSeedRoutes(app, cell, who);
  // ------------------------------------------------------------ external roles (role model v2)
  registerPortalRoutes(app, cell, who);
  // ------------------------------------------------------------ group consolidation (FIN-GRP-01..04)
  registerGroupRoutes(app, cell, who);
  // ------------------------------------------------------------ period close (FIN-CLS-01..04)
  registerCloseRoutes(app, cell, who);
  // ------------------------------------------------------------ cash and banks (FIN-CASH-01..03)
  registerBankRoutes(app, cell, who, attestFor, signatureRequired, Assertion);
  registerSubledgerRoutes(app, cell, who);
  registerTaxRoutes(app, cell, who);
  registerAssetRoutes(app, cell, who);
  registerCashRoutes(app, cell, who);
  registerPlanningRoutes(app, cell, who);
  registerStockRoutes(app, cell, who);
  registerFundRoutes(app, cell, who);
  registerLoanRoutes(app, cell, who);
  registerInvestmentRoutes(app, cell, who);
  registerValuationRoutes(app, cell, who);
  registerPurchasingRoutes(app, cell, who);
  registerQuantumRoutes(app, cell, who, () => clock());
  registerSalesRoutes(app, cell, who);
  registerRatesRoutes(app, cell, who);
  // ------------------------------------------------------------ mapped statements and KPIs (FIN-RPT-01/02)
  registerReportRoutes(app, cell, who, clock);
  app.register(zteRoutes, { cell, who, stepUpAt: (req) => claimsOf.get(req)?.su, signed: (req) => {
    const c = claimsOf.get(req);
    if (!c?.tenant || !c.principal) throw new AuthError("unauthenticated", "request is not authenticated");
    return { tenant: c.tenant, principal: Principal.parse(c.principal) };
  } });
  registerSubscriptionRoutes(app, cell, { who: (req, a, sc) => who(req, a, sc), today: clock, enforced: community,
    gateway: opts.payments === undefined ? razorpayFromEnv() : opts.payments, usdToInr: Number(process.env.USD_TO_INR_RATE ?? "83"), salesMailer: platformMailer });
  // ------------------------------------------------------------ legacy migration (FIN-MIG-01..03)
  registerMigrationRoutes(app, cell, who, attestFor, signatureRequired, Assertion);

  return app;
}
