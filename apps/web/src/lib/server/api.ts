/**
 * Server-side client for the Q-Kuber core API. The browser never talks to the core directly:
 * this backend-for-frontend signs each request (tenant and principal from the encrypted session,
 * method, path, body hash, time, nonce) with CORE_AUTH_SECRET, which the core verifies (F01).
 */
import type { BillingPeriod, Edition, computeOrder } from "@kuber/contracts/edition";
import { readFileSync } from "node:fs";
import type { Licence, OrganisationProfile, OrganisationProfileInput } from "@kuber/contracts/organisation";
import type { IntegrationsView, TenantKeyView } from "@kuber/contracts/integrations";
export type { IntegrationsView } from "@kuber/contracts/integrations";
export interface KeyStoreView { keys: TenantKeyView[]; known: { name: string; label: string; usedBy: string }[] }
/** ORG-13: a workspace snapshot (Settings → Admin → Backups). */
export interface SnapshotView { snapshotId: string; kind: "manual" | "pre-restore" | "imported"; takenAt: string; takenBy: string; storedBy: string; createdAt: string;
  bytes: number; rows: number; tables: number; pinnedUntil: string | null; fileName: string; restorePhrase: string }
export interface SnapshotsView { snapshots: SnapshotView[]; limits: { maxBytes: number; chunkBytes: number } }
/** What a restore of one snapshot would do, and every check it makes first. */
export interface SnapshotCheck { ok: boolean; problems: string[]; phrase: string; removedEvents: number; reinsertedEvents: number; takenAt: string; takenBy: string;
  kind: string; eventHead: { position: string; events: number }; tables: { name: string; rows: number }[]; excluded: Record<string, string> }
export interface RestoreOutcome { restoreId: string; snapshotId: string; preRestoreSnapshotId: string; removedEvents: number; reinsertedEvents: number; rows: number }
import { env } from "$env/dynamic/private";
import { AUTH_HEADER, authKey, signRequest } from "@kuber/auth";
import type { Session } from "./session";

import type { BlogRights, Post, Studio } from "$lib/blog";
import type { SavedTurn } from "../saved-turn.ts";
const visitor = {tenant: "public", principal: null};
export const publicBlog = {
  read: (p = 1, id?: string, featured = false) => call<{post: Post | null; posts: Post[]; more: boolean}>(visitor, "GET",
    `/blog/published?p=${p}${id ? "&id=" + encodeURIComponent(id) : ""}${featured ? "&featured=1" : ""}`),
  banner: (id: string) => call<{jpeg: string}>(visitor, "GET", `/blog/published/${encodeURIComponent(id)}/banner`),
  sitemap: () => call<{slug: string; date: string}[]>(visitor, "GET", "/blog/sitemap"),
};
export const blog = (s: Session) => ({
  access: () => call<BlogRights>(s, "GET", "/blog"),
  studio: (view: string, p: number) => call<Studio>(s, "GET", `/blog?view=${encodeURIComponent(view)}&p=${p}`),
  author: (author: string, enabled: boolean) => call(s, "PUT", "/blog/authors", {author, enabled}),
  submit: (input: {title: string; body: string; summary: string; alt: string; banner?: string} | {parentId: string; body: string}) => call(s, "POST", "/blog", input),
  moderate: (id: string, decision: string, note: string) => call(s, "POST", "/blog/moderate", {id, decision, note}),
  feature: (id: string, slot: number | null) => call(s, "POST", "/blog/feature", {id, slot}),
});

const CORE = env.CORE_URL ?? "http://localhost:8080";

// Read lazily: the build imports this module without runtime secrets.
let key: Buffer | null = null;
function coreKey(): Buffer {
  if (key) return key;
  const secret = env.CORE_AUTH_SECRET_FILE ? readFileSync(env.CORE_AUTH_SECRET_FILE, "utf8").trim() : env.CORE_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("CORE_AUTH_SECRET is not set: the web tier cannot authenticate to the core (run ./scripts/secure-setup.sh)");
  return (key = authKey(secret));
}

export type TaskProgressLine={at:string;level:'info'|'ok'|'error';text:string};
/** The agent's task brief and step plan (AGT-17). */
export type AgentPlan={objective:string;deliverables:string[];doneChecks:string[];assumptions:string[];steps:{title:string;status:'pending'|'in_progress'|'done'|'skipped'|'blocked'}[]};
/** A question a waiting task asks the person. */
export type AgentQuestion={question:string;why?:string;options?:string[]};
export type TaskProgress={attempt:number;startedAt:string;finishedAt?:string;mode?:'administration'|'finance';stepLimit?:number;deadline?:string;step:number;current:string;
  counts:{tools:number;succeeded:number;failed:number;plans:number;writes:number;files:number};log:TaskProgressLine[];error?:string;outcome?:string;plan?:AgentPlan;question?:AgentQuestion;check?:CheckResult};
/** AGT-18/19/12: the approval inbox, hand-offs and agent memory. */
export type CheckResult={verdict:'pass'|'fail';by:'rules'|'rules+model';findings:string[];note?:string;outcomes?:{status:string;ruleId:string;reasonCode:string;actionable:boolean;text:string}[];limitations?:string[]};
export type HandOff={kind?:'handoff'|'capability';id:string;book:string;from:string;toRole:string;taskId:string|null;planIds:string[];title:string;detail:string;status:'open'|'done'|'declined';decidedBy:string|null;decision:string|null;createdAt:string;decidedAt:string|null};
export type MemoryItem={id:string;book:string;principal:string;scope:'person'|'book';status:'active'|'proposed'|'forgotten';text:string;source:string|null;confirmedBy:string|null;createdAt:string;expiresAt:string|null};
export type InboxPlan={planId:string;op:string;title:string;summary:string;createdAt:string;preparedBy:string;preparedByAgent:boolean;reason?:string;plan?:Plan};
export type Inbox={forYou:InboxPlan[];notYours:InboxPlan[];yours:InboxPlan[];handOffs:{toMe:HandOff[];fromMe:HandOff[]};memory:MemoryItem[];mayConfirmMemory:boolean;tasksWaiting:number};
export type OrchestratorTask={id:string;project:string;status:string;goal:string;mode:string;attempts:number;createdAt:string;updatedAt:string;result:CopilotReply|null;progress:TaskProgress|null;progressAt:string|null;leaseUntil:string|null;
  question?:AgentQuestion|null;plan?:AgentPlan|null;stopRequested?:boolean;parentId?:string|null;resources?:string[]};
export type ChangeGateCheck={id:'tests'|'size'|'protected'|'secrets'|'check'|'reviewer';ok:boolean;label:string;detail:string};
/** FDE workbench (AGT-22): a sandbox code change proposed for review, with its test run and release gate. */
export type AgentChange={id:string;book:string;principal:string;taskId:string|null;project:string;baseCommit:string;tree:string;diffSha:string;title:string;summary:string;testCommand:string;
 files:{path:string;added:number;deleted:number}[];diff:string;truncated:boolean;test:{state:'queued'|'running'|'succeeded'|'failed'|'unavailable';exitCode:number|null;output:string|null};
 status:'proposed'|'released'|'rejected'|'withdrawn';decidedBy:string|null;decision:string|null;createdAt:string;decidedAt:string|null;gate:ChangeGateCheck[];releasable:boolean};
/** AGT-23: policy triggers that start owned agent work on statutory due dates, period ends and new bank statements. */
/** AGT-28: notifications for the person who must act, and the workspace webhook they are forwarded to. */
export type AgentNotification={id:string;book:string;kind:'task_waiting'|'task_blocked'|'task_failed'|'task_completed'|'plans_for_you'|'handoff'|'handoff_closed'|'change_review'|'change_decided'|'task_message'|'zte_alert';title:string;detail:string;href:string;read:boolean;createdAt:string};
export type NotificationSettings={webhook:string|null;signingKey?:string};
/** AGT-29: a task's shared thread. */
export type ThreadMessage={seq:number;author:string;kind:'person'|'agent';text:string;at:string;readOnAttempt:number|null};
export type TaskThreadView={owner:string;status:string;goal:string;messages:ThreadMessage[]};
/** AGT-31: a request to install a skill or connector tool, pinned to the version the agent found. */
export type CapabilityInstall={id:string;book:string;kind:'skill'|'connector';ref:string;name:string;tool:string|null;version:string;endpoint:string|null;requestedBy:string;taskId:string|null;handOffId:string;status:'requested'|'installed'|'declined'|'stale';mode:'auto'|'approve'|null;decidedBy:string|null;decidedAt:string|null;createdAt:string;decider:'admin'|'system_owner'};
export type PolicyTrigger={id:string;policy:string;title:string;roles:string[];kind:'calendar'|'event';leadDays:number;status:'active'|'paused'|'off';owner:string|null;lastDue:string|null;lastTask:string|null;lastError:string|null;next:{due:string;runOn:string;label:string}|null};
/** AGT-25: Canvas chat saved on the server, sealed and scoped to the person and book. */
export type SavedConversation={id:string;book:string;title:string;turns:number;createdAt:string;updatedAt:string};
export type { SavedTurn };
/** AGT-26: what the model saw at each step. */
export type ContextManifest={conversation?:{conversationId:string;verbatimTurns:number;summarisedTurns:number;summaryChars:number};history:number;memoryItems:number;threadMessages?:number;tier?:'small'|'standard'|'large';check?:{tier:'small'|'standard'|'large';model?:string;steps:number};
 steps:{step:number;prompt:string;mandateHash:string;tools:number;toolsHash:string;priorSteps:number;compactedCalls:number;evidence:number;chars:number;model?:string}[]};
/** AGT-20: scheduled agent work. */
export type Schedule={id:string;book:string;principal:string;goal:string;mode:string;cadence:'once'|'weekly'|'monthly';day:number|null;nextDue:string;nextRun:string;leadDays:number;status:'active'|'paused'|'ended';lastRun:string|null;lastTask:string|null;lastError:string|null;createdBy:string};
export type SubscriptionStatus = Edition & { seatsInUse: number; seats: number | null; tiers: { maxUsers: number; centsPer: number }[]; usdToInr: number; checkout: boolean };
export type CheckoutOrder = { orderId: string; amount: number; currency: string; keyId: string; price: ReturnType<typeof computeOrder> };
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/**
 * One signed call. `principal` is null only for sign-in ceremonies, before anyone is signed in.
 * `sid` is the web session the call is made for (a ceremony: the session it is about to start).
 * `stepUpAt`: the person's last passkey step-up (see stepup.ts), for sensitive approvals.
 */
async function call<T>(s: { tenant: string; principal: string | null; sid?: string | null; stepUpAt?: number }, method: string, path: string, body?: unknown, contentType = "application/json", signal?: AbortSignal): Promise<T> {
  const target = `/v1/tenants/${encodeURIComponent(s.tenant)}${path}`;
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const res = await fetch(`${CORE}${target}`, {
    method,
    headers: {
      [AUTH_HEADER]: signRequest(coreKey(), { method, path: target, body: payload, tenant: s.tenant, principal: s.principal, session: s.sid ?? null, stepUpAt: s.stepUpAt }),
      ...(payload !== undefined ? { "content-type": contentType } : {}),
    },
    body: payload, signal,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const json = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, json?.error ?? "error", json?.message ?? `Request failed (${res.status})`);
  return json as T;
}

/**
 * AGT-36: a signed chat turn answered as a stream (NDJSON: `route`, `progress` lines, then `answer` or `error`).
 * The core's body is handed back unread so the browser sees progress as it happens.
 */
export async function askStream(s: { tenant: string; principal: string | null; sid?: string | null }, book: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  const target = `/v1/tenants/${encodeURIComponent(s.tenant)}/books/${encodeURIComponent(book)}/copilot`;
  const payload = JSON.stringify({ ...body, stream: true });
  const res = await fetch(`${CORE}${target}`, { method: "POST", signal, body: payload,
    headers: { [AUTH_HEADER]: signRequest(coreKey(), { method: "POST", path: target, body: payload, tenant: s.tenant, principal: s.principal, session: s.sid ?? null }), "content-type": "application/json" } });
  if (!res.ok) { const text = await res.text(); const j = (() => { try { return JSON.parse(text); } catch { return null; } })(); throw new ApiError(res.status, j?.error ?? "error", j?.message ?? `Request failed (${res.status})`); }
  return res;
}

/** A signed GET returning the core's bytes unparsed (CSV / JSON exports carry their SHA-256 in x-content-sha256). */
export async function coreFile(s: { tenant: string; principal: string | null; sid?: string | null }, path: string) {
  const target = `/v1/tenants/${encodeURIComponent(s.tenant)}${path}`;
  const res = await fetch(`${CORE}${target}`, { headers: { [AUTH_HEADER]: signRequest(coreKey(), { method: "GET", path: target, tenant: s.tenant, principal: s.principal, session: s.sid ?? null }) } });
  const body = await res.text();
  if (!res.ok) { const j = (() => { try { return JSON.parse(body); } catch { return null; } })(); throw new ApiError(res.status, j?.error ?? "error", j?.message ?? `Request failed (${res.status})`); }
  return { body, contentType: res.headers.get("content-type") ?? "application/octet-stream", sha256: res.headers.get("x-content-sha256") ?? "", disposition: res.headers.get("content-disposition") ?? "" };
}

/** A signed GET returning the core's bytes as they are (binary downloads: workspace snapshots). `stepUpAt` for downloads that need one. */
export async function coreBytes(s: { tenant: string; principal: string | null; sid?: string | null; stepUpAt?: number }, path: string, body?: unknown) {
  const target = `/v1/tenants/${encodeURIComponent(s.tenant)}${path}`;
  const method = body === undefined ? "GET" : "POST";
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(`${CORE}${target}`, { method, body: payload, headers: {
    ...(payload === undefined ? {} : { "content-type": "application/json" }),
    [AUTH_HEADER]: signRequest(coreKey(), { method, body: payload, path: target, tenant: s.tenant, principal: s.principal, session: s.sid ?? null, stepUpAt: s.stepUpAt }) } });
  if (!res.ok) { const text = await res.text(); const j = (() => { try { return JSON.parse(text); } catch { return null; } })(); throw new ApiError(res.status, j?.error ?? "error", j?.message ?? `Request failed (${res.status})`); }
  return { body: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? "application/octet-stream",
    sha256: res.headers.get("x-content-sha256") ?? "", disposition: res.headers.get("content-disposition") ?? "" };
}

// ---------------------------------------------------------------- types returned by the core
/** FIN-MDM-05: the periodic access and master-change review. */
export type AccessDecision = "appropriate" | "revoke" | "investigate" | "accepted";
export interface AccessReviewItem {
  itemId: string; kind: "removed" | "dormant" | "role_change" | "identity_change"; type: string; subject: string | null; actor: string | null; at: string;
  detail: Record<string, unknown>; disposition: { decision: AccessDecision; note: string; reviewer: string; decidedAt: string } | null;
}
export interface AccessReviewReport { tenant: string; since: string; asOf: string; dormantDays: number; removed: AccessReviewItem[]; dormant: AccessReviewItem[];
  roleChanges: AccessReviewItem[]; changes: AccessReviewItem[]; unreviewed: number; items: number }
/** FIN-OPS-02: the financial incident register. */
export interface IncidentView {
  incidentId: string; status: "open" | "contained" | "closed"; title: string; description: string; books: string[]; periods: string[]; possibleLossPaise: string;
  duplication: boolean; owner: string; containment: string | null; corrections: string[]; notes: string[]; reconciliationRef: string | null;
  openedBy: string; openedAt: string; closedBy: string | null; closedAt: string | null;
}
/** FIN-GRP-01..04: a group, its register, runs and certified closes. */
export interface GroupDetail {
  groupId: string; name: string; bookId: string; parentEntityId: string; registerVersion: number;
  entities: { entityId: string; name: string; bookId: string | null }[];
  ownership: { recordId: string; parentEntityId: string; childEntityId: string; effectiveFrom: string; ownershipBp: number; votingBp: number; control: string; method: string; exclusionReason?: string }[];
  icLinks: { entityId: string; partyId: string; counterpartyEntityId: string }[];
  runs: { runId: string; periodEnd: string; version: number; inputHash: string; registerVersion: number; status: "active" | "superseded"; journals: { journalId: string }[]; planId: string }[];
  closes: { snapshot_id: string; period_end: string; version: number; content_hash: string; previous_snapshot_id: string | null; run_id: string; taken_by: string; taken_at: string }[];
}
export interface IcDispute { disputeId: string; itemKey: string; status: "open" | "resolved"; agreedPaise: string | null; senderEntityId: string; receiverEntityId: string;
  positions: { entityId: string; principal: string; agreedPaise: string }[] }
export const controlsApi = (s: { tenant: string; principal: string | null; sid?: string | null }) => ({
  accessReview: (q: { since?: string; dormantDays?: number } = {}) => call<AccessReviewReport>(s, "GET", `/access-review${Object.keys(q).length ? "?" + new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])) : ""}`),
  dispose: (itemId: string, decision: AccessDecision, note: string) => call(s, "POST", "/access-review/dispositions", { itemId, decision, note }),
  incidents: (status?: string) => call<IncidentView[]>(s, "GET", `/incidents${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  openIncident: (b: { title: string; description: string; books: string[]; periods: string[]; possibleLossPaise: string; duplication: boolean; owner?: string }) => call<IncidentView>(s, "POST", "/incidents", b),
  updateIncident: (id: string, b: { containment?: string; corrections?: string[]; owner?: string; note?: string }) => call<IncidentView>(s, "POST", `/incidents/${encodeURIComponent(id)}/update`, b),
  closeIncident: (id: string, b: { reconciliationRef: string; note?: string }) => call<IncidentView>(s, "POST", `/incidents/${encodeURIComponent(id)}/close`, b),
});
export const groupApi = (s: { tenant: string; principal: string | null; sid?: string | null }, groupId: string) => {
  const g = `/groups/${encodeURIComponent(groupId)}`;
  return {
    detail: () => call<GroupDetail>(s, "GET", g),
    consolidate: (periodEnd: string) => call<Plan>(s, "POST", `${g}/consolidate`, { periodEnd }),
    certify: (periodEnd: string) => call<Plan>(s, "POST", `${g}/certify`, { periodEnd }),
    icMatches: (periodEnd: string) => call<Plan>(s, "GET", `${g}/ic-matches?periodEnd=${encodeURIComponent(periodEnd)}`),
    disputes: () => call<IcDispute[]>(s, "GET", `${g}/disputes`),
    openDispute: (b: { itemKey: string; periodEnd: string; reason: string }) => call<IcDispute>(s, "POST", `${g}/disputes`, b),
    position: (id: string, b: { entityId: string; agreedPaise: string; note: string }) => call(s, "POST", `${g}/disputes/${encodeURIComponent(id)}/positions`, b),
    reproduce: (id: string) => call<{ snapshotId: string; version: number; storedHash: string; recomputedHash: string; matches: boolean }>(s, "GET", `${g}/closes/${encodeURIComponent(id)}/reproduce`),
  };
};
/** FIN-RPT-04/10/17: a frozen report run: its manifest, standing, checks, gaps and bridge (in the review view). */
export type ReportRunStatus = "draft" | "reviewed" | "issued" | "superseded" | "discarded";
export interface ReportRunView {
  runId: string; bookId: string; seriesId: string; version: number; supersedes: string | null; supersededBy: string | null; title: string; status: ReportRunStatus;
  context: { purpose: string; framework: string; basis: string; entity: string | null; currency: string; period: { from: string; to: string }; comparative: { from: string; to: string } | null };
  sources: { ledgerSeq: number; ledgerHash: string | null; mapping: { id: string; version: number; hash: string } | null; engine: string };
  outputHash: string; checksFailed: number; gaps: number; reason: string | null;
  preparedBy: string; preparedAt: string; reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null;
  issuedBy: string | null; issuedAt: string | null; discardedBy: string | null; discardedAt: string | null; discardNote: string | null;
  standing: { state: "current" | "stale"; laterJournals: number; mappingChanged: boolean; frameworkChanged: boolean; reasons: string[] } | null;
  checks: { statement: string; label: string; column: string; detail: string | null }[];
  gapList: { statement: string; kind: "exception" | "unavailable"; text: string }[];
  bridge: { changed: number; unchanged: number; journals: number; mappingChange: { from: string | null; to: string | null } | null } | null;
}
export interface ReportRunImpact {
  changed: { statement: string; row: string; label: string; column: "current" | "comparative"; before: string | null; after: string | null; delta: string | null }[];
  unchanged: number; journals: { journalId: string; seq: number; date: string; narration: string; voucherType: string; lines: { accountId: string; amount: string }[] }[];
  journalsMore: number; mappingChange: { from: string | null; to: string | null } | null; ledgerSeqFrom: number; ledgerSeqTo: number;
}
export const reportRunsApi = (s: { tenant: string; principal: string | null; sid?: string | null }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/report-runs`;
  return {
    view: () => call<{ bookId: string; runs: ReportRunView[]; attention: { staleIssued: string[]; awaitingReview: string[]; awaitingIssue: string[] } }>(s, "GET", b),
    prepare: (q: Record<string, string>, body: { purpose: string; title?: string }) => call<ReportRunView>(s, "POST", `${b}?${new URLSearchParams(q)}`, body),
    impact: (id: string) => call<ReportRunImpact>(s, "GET", `${b}/${encodeURIComponent(id)}/impact`),
    replay: (id: string) => call<{ matches: boolean; ledgerMatches: boolean; mappingMatches: boolean; engineMatches: boolean; expected: string; reproduced: string | null; problem: string | null }>(s, "GET", `${b}/${encodeURIComponent(id)}/replay`),
    review: (id: string, note: string) => call<ReportRunView>(s, "POST", `${b}/${encodeURIComponent(id)}/review`, { note }),
    issue: (id: string) => call<ReportRunView>(s, "POST", `${b}/${encodeURIComponent(id)}/issue`, {}),
    discard: (id: string, note: string) => call<ReportRunView>(s, "POST", `${b}/${encodeURIComponent(id)}/discard`, { note }),
    reissue: (id: string, reason: string) => call<ReportRunView>(s, "POST", `${b}/${encodeURIComponent(id)}/reissue`, { reason }),
  };
};
/** `basis`: how far the reporting projection has caught up with the ledger when the statement was computed. */
export interface ReportBasis { projectedSeq: number; ledgerSeq: number; lag: number; contiguous: boolean; fresh: boolean; computedAt: string }
export interface Statement { title: string; rows: { label: string; amount: string; accountId?: string; section?: string }[]; totals: Record<string, string>; unit: "paise"; basis?: ReportBasis }
/** FIN-RPT-01/02: mapped statements and KPIs (paise strings; null = unavailable, never zero). */
export type OutputStatus = "preliminary" | "certified" | "unavailable";
export interface FinColumn { key: "current" | "comparative"; from: string; to: string; label: string; status: OutputStatus; reasons: string[] }
export interface FinRow { key: string; label: string; kind: "line" | "subtotal" | "total" | "exception" | "check" | "note"; group?: string; section?: string; amounts: (string | null)[]; accounts?: string[]; text?: string }
export interface FinStatement { kind: string; title: string; status: OutputStatus; reasons: string[]; columns: FinColumn[]; rows: FinRow[]; checks: { label: string; ok: boolean; column: string; detail?: string }[]; exceptions: string[] }
export interface StatementBundle {
  bookId: string; book: { framework: string; basis: string; fiscalYearStartMonth: number; functionalCurrency?: { code: string }; reportingCurrency?: string };
  /** FIN-FX-04: the currency of every amount, and how it was translated from the functional currency. */
  currency?: string;
  translation?: { from: string; to: string; reserveAccount: string; closingRates: { date: string; rate: string; rateType: string; rateSource: string }[]; journals: { lineReporting: number; spot: number; average: number } };
  mapping: { id: string; version: number; status: string; label: string; reviewNote: string } | null;
  periods: { from: string; to: string }[];
  statements: Record<import("@kuber/contracts").FinancialStatementKey, FinStatement>;
}
export interface KpiColumn { key: string; from: string; to: string; status: OutputStatus; value: string | null; exact: string | null; reasons: string[]; notes: string[] }
export interface KpiReport { periods: { from: string; to: string }[]; periodStatus: FinColumn[]; metrics: { id: string; name: string; version: number; unit: string; owner: string; definitionStatus: string; basis?: string; columns: KpiColumn[] }[];
  /** Draft metrics not shown to this reader (design 8.4), with the reason. */
  withheld?: { id: string; name: string; version: number; owner: string; reason: string }[] }
export interface Account { account_id: string; name: string; nature: "asset" | "liability" | "equity" | "income" | "expense"; parent_id: string | null; balance: string;
  is_group_account?: boolean; is_contra?: boolean; subledger_type?: "receivable" | "payable" | null; taxonomy_tag?: string | null;
  is_control?: boolean; is_cash_like?: boolean; required_dims?: string[] }
export interface Line { accountId: string; amount: string; partyId?: string | null; memo?: string | null }
/** A day book search result (core: modules/reporting/src/daybook.ts). fx is the line's foreign-currency detail when it has one. */
export interface LineFx { currency: string; amount: string; rate?: string; kind: string; rateId?: string; rateType?: string; rateDate?: string; rateSource?: string }
export interface LineReporting { currency: string; amount: string; rate?: string; rateId?: string; rateType?: string; rateDate?: string; rateSource?: string }
export interface DaybookLine { accountId: string; amount: string; partyId: string | null; memo: string | null; dimensions: Record<string, string>; fx: LineFx | null; reporting: LineReporting | null }
export interface DaybookJournal { journal_id: string; seq: number; txn_date: string; narration: string; provisional: boolean; reverses: string | null; principal: string;
  voucher_type: string; status: "posted" | "provisional" | "reversal" | "reversed"; reversed_by: string | null; total: string; currencies: string[]; lines: DaybookLine[] }
export interface DaybookPage { items: DaybookJournal[]; next: string | null; scanned: number; summary: { count: number; total: string } | null;
  facets: { voucherTypes: { type: string; count: number }[]; currencies: string[] } }
export interface DaybookView { viewId: string; name: string; query: string; shared: boolean; owner: string; createdAt: string }
export interface Journal { journal_id: string; seq: number; txn_date: string; narration: string; provisional: boolean; reverses: string | null; principal: string; voucher_type?: string; lines: Line[] }
export interface ReportingStepRecord { stepId: string; groupId: string; parentGroupId: string | null; periodEnd: string; version: number; contentHash: string; previousStepId: string | null; status: "active" | "superseded"; createdBy: string; createdAt: string }
export interface ReportingStepBalance { accountId: string; amountPaise: string }
export interface ReportingStepInput { kind: "entity" | "group"; sourceId: string; snapshotId: string; snapshotHash: string; periodEnd: string; balances: ReportingStepBalance[] }
export interface ReportingStepAdjustment { adjustmentId: string; kind: "adjustment" | "correction"; accountId: string; amountPaise: string; reason: string; preparedBy: string; supersedesAdjustmentId?: string }
export interface ReportingStep { stepId: string; groupId: string; parentGroupId?: string; periodEnd: string; inputs: ReportingStepInput[]; adjustments: ReportingStepAdjustment[]; output: ReportingStepBalance[]; postingPolicy: "reporting_only"; sourceOwnershipPreserved: true; contentHash: string }
export interface PartyOption { partyId: string; name: string; kind: string; entityId: string; hold: boolean }
/** A party's master record as the core shows it to staff: bank details masked, the open bank-detail change (if any) with its proposed account masked. */
export interface MaskedBank { ifsc: string; holderName: string; accountNumber: string }
export interface BankChangeView { changeId: string; effectiveFrom: string; accountIdx: string; status: "pending" | "verified" | "released" | "rejected";
  requestedBy: string; verifiedBy?: string; resolvedBy?: string; proposed: MaskedBank }
export interface PartyDetail { name: string | null; hold: boolean; bank: MaskedBank | null; openChange: BankChangeView | null; version: number }
export type BankVerifyMethod = "call_back" | "penny_drop" | "name_match" | "document";

/** FIN-MDM-04 authority matrix: POL-002 amount bands by action, book and role; temporary delegations; related-party conflicts. */
export interface AuthorityMatrix { enabled: boolean; source: string; defaults: Record<string, Record<string, string | null>>;
  bands: { action: string; book: string | null; role: string; maxPaise: string | null }[] }
export interface DelegationView { delegationId: string; grantor: string; grantee: string; action: string; books: string[] | null; maxPaise: string;
  validFrom: string; validTo: string; status: string; current: boolean }
/** FIN-GL-02/03: recurring journals and prepaid/accrual recognition schedules (amounts in paise; dates ISO). */
export interface JournalScheduleView {
  scheduleId: string; bookId: string; kind: "recurring" | "recognition"; status: "submitted" | "approved" | "cancelled";
  definition: { name: string; kind: "recurring" | "recognition"; start: string; end: string; day: number | "last"; autoReverse?: boolean;
    lines?: { accountId: string; amount: string; partyId?: string }[];
    recognition?: { type: "prepaid" | "accrual"; total: string; expenseAccount: string; balanceAccount: string } };
  hash: string; policyVersion: string; createdBy: string; approvedAmount: string | null; approvalPlanId: string | null; approvedBy: string | null;
  cancelledOn: string | null;
  occurrences: { occurrenceId: string; period: string; kind: "post" | "reverse"; dueOn: string; amount: string; journalId: string;
    status: "due" | "scheduled" | "posted" | "exception" | "dismissed" | "cancelled"; reason: string | null }[];
}
export interface ScheduleException { occurrence_id: string; schedule_id: string; period: string; kind: string; due_on: string; status: string; journal_id: string; amount: string; reason: string | null }
export interface RelatedPartyView { principal: string; partyId: string; note: string; flaggedBy: string; flaggedAt: string }
export interface Draft {
  draft_id: string; txn_id: string; book_id: string; status: "queued" | "awaiting_approval" | "rejected_by_gl"; created_at: string;
  /** Why the ledger refused the posting, when status is rejected_by_gl. */
  gl_rejection: string | null;
  proposal: { txnDate: string; narration: string; accountId: string; confidence: number; classifiedBy: string; partyName?: string | null;
    amount: string; direction: "in" | "out"; lines: Line[]; provisional: boolean };
  decision: { level: string; action: string; reasons: string[]; policyIds: string[]; approver: string };
}
export interface Ratification { request_id: string; journal_id: string; txn_id: string; due_by: string; narration: string }
// ------------------------------------------------------------------ document understanding (design 13.10)
export interface ExtractedLine { description: string; quantity?: string; rate?: string; amount: string; taxRate?: number }
export interface ExtractedDocument {
  documentType: string; vendor?: { name: string; gstin?: string }; docNumber?: string; docDate?: string;
  direction?: "in" | "out"; instrumentAccount?: string; paymentMethod?: string; reference?: string; challanNumber?: string; chequeNumber?: string;
  lines: ExtractedLine[]; taxableValue?: string; cgst?: string; sgst?: string; igst?: string; total: string; fieldConfidence: Record<string, number>;
}
export interface DocumentCheck { label: string; ok: boolean; blocking: boolean; detail?: string }
export interface DocumentDraft {
  draftId: string; docId: string; bookId: string; status: "queued" | "approved" | "rejected";
  proposal: { txnDate: string; narration: string; voucherType: string; lines: Line[]; reference?: string };
  extraction: ExtractedDocument; checks: DocumentCheck[]; overallConfidence: number;
}
export interface DrillLine { line_no?:number;running?:string; journal_id: string; seq: number; txn_date: string; amount: string; party_id: string | null; narration: string; provisional: boolean; reverses: string | null; principal: string }

export interface PlanCheck { label: string; ok: boolean; blocking: boolean; detail?: string }
export interface PlanSection { title: string; kind: "kv" | "table"; columns?: string[]; rows: (string | number | null)[][]; money?: number[] }
export interface Plan {
  planId: string; op: string; bookId: string; kind: "read" | "write"; gate: "policy" | "human"; title: string; summary: string;
  policy: { ids: string[]; level: string; approver: string; reasons: string[] } | null;
  checks: PlanCheck[]; journals: { journalId: string; txnDate: string; narration: string; voucherType: string; lines: { accountId: string; name: string; amount: string; dimensions?: Record<string, string> }[] }[];
  effects: { accountId: string; name: string; nature: string; before: string; after: string }[];
  sections: PlanSection[]; data?: unknown; notes: string[]; links: [string, string][];
  basisSeq: number; createdAt: string; createdBy: string; hash: string; status: "preview" | "proposed" | "committed" | "discarded" | "stale"; blocked: boolean; needsPerson: boolean;
}
export interface CopilotReply {
  /** The person asked for a file (core copilot/output-format.ts): the Canvas saves the report cards with the one Excel writer. */
  output?: { format: 'xlsx' | 'pdf' | 'chart' };
  task?:{id:string;status:string;project:string};
  /** AGT-36: why this turn was handed to the Orchestrator instead of being answered in the chat. */
  queued?:{reason:'development'|'background_requested'|'busy';message:string}; stopReason?:string;
  /** AGT-36: the turn ran out of its chat budget; Q-Kuber asks whether to run it in the background (`text` is the message to send for yes). */
  offer?:{kind:'background';message:string;text:string};
  conversation?:{id:string;turn:number}; manifest?: ContextManifest;
 configurations?: {title:string;hash:string;body:Record<string,unknown>}[]; effectUncertain?: boolean; outcome?: string;
  plan?: AgentPlan; waitingFor?: AgentQuestion; check?: CheckResult; stoppedByUser?: boolean; mandate?: { role: string; roleTitle: string; approvalLimit: string; hash: string };
  answeredFrom:string[]; turnId?:string; accountingContext?:{from:string;to:string;postingDate:string};accountingContextChanged?:boolean; reply: string; cards: Plan[]; suggestions?: string[]; engine: string; trace: { tool: string; ok: boolean }[] }
export interface VoiceTranscript { transcript: string; language: string; inputProvider: string; confidence?: number }
export interface VoiceSpeech { audioBase64: string; audioContentType: string; outputProvider: string }

/** `stepUpAt`: the person's last passkey step-up (see stepup.ts), for sensitive approvals. */
/** A structured decision reason (codes plus optional text). */
export type Reason = { codes: string[]; text?: string };
export interface FinanceReview {
 period:{from:string;to:string};comparison:{from:string;to:string;label:string};ledgerSeq:number;readAt:string;basis:string;
 metrics:{id:string;label:string;basis:string;current:string;prior:string;change:string;href:string}[];
 expenses:{accountId:string;name:string;current:string;prior:string;change:string;href:string}[];
}

/** AGT-32..35: the agent's in-app learning (experience, examples, runs, versions, workspace skills). */
export type LearningProgram='next_step'|'compose'|'classify';
export type LearningArtifact={id:string;program:LearningProgram;version:number;sha256:string;bytes:number;runId:string|null;scores:{before:number;after:number};
  evaluation:{metric:string;examples:number;incumbent:number;candidate:number;hardFailures:{incumbent:number;candidate:number};regressions:string[];perExample:{id:string;incumbent:number;candidate:number}[]};
  gate:{passed:boolean;reasons:string[]};status:'candidate'|'blocked'|'active'|'superseded'|'rejected'|'rolled_back';incumbent:string|null;proposedBy:string;createdAt:string;decidedBy:string|null;decidedAt:string|null;note:string|null;activatedAt:string|null;
  instructions?:{predictor:string;instructions:string;demos:number}[]};
export type LearningOverview={optIn:boolean;configured:boolean;settings:{schedule:'off'|'weekly';minNewExamples:number;updatedBy:string|null;updatedAt:string|null};
  gate:{minRegressionExamples:number;maxHardFailures:number;maxRegressedShare:number;maxContentBytes:number};traces:{n:number;rated:number};
  examples:{program:LearningProgram;candidate:number;accepted:number;rejected:number;unlabelled:number}[];
  runs:{id:string;program:LearningProgram;optimizer:string;trigger:string;requestedBy:string;status:string;examples:number;artifactId:string|null;error:string|null;createdAt:string;finishedAt:string|null}[];
  artifacts:LearningArtifact[];active:Record<LearningProgram,string|null>};
export type LearningExample={id:string;program:LearningProgram;source:string;signal:string;labelled:boolean;status:string;book:string;turnId:string|null;taskId:string|null;createdBy:string;createdAt:string;
  decidedBy:string|null;note:string|null;utterance:string;priorTools:string[];gold:{tool?:string;args?:Record<string,unknown>;action?:string}|null;facts:string[]|null;comment:string|null;tools:string[]};
export type WorkspaceSkill={id:string;version:number;digest:string;status:'proposed'|'approved'|'rejected'|'superseded';name:string;description:string;instructions:string;rationale:string;
  proposedFor:string;taskId:string|null;createdAt:string;decidedBy:string|null;decidedAt:string|null;mode:'auto'|'approve'|null;note:string|null};
export const api = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }) => ({
  /** AGT-32: rate one of your own answers; a correction is optional. */
  rateTurn:(turn:string,body:{rating:'up'|'down';correction?:string})=>call<{examples:number}>(s,"POST",`/agent/turns/${encodeURIComponent(turn)}/feedback`,body),
  learning:()=>call<LearningOverview>(s,"GET","/agent/learning"),
  learningExamples:(status?:'candidate'|'accepted'|'rejected')=>call<LearningExample[]>(s,"GET",`/agent/learning/examples${status?`?status=${status}`:""}`),
  decideExample:(id:string,body:{action:'accept'|'reject';gold?:{tool:string;args:Record<string,unknown>}|{action:'final'};facts?:string[];note?:string})=>call<unknown>(s,"POST",`/agent/learning/examples/${encodeURIComponent(id)}`,body),
  startLearningRun:(body:{program:LearningProgram;optimizer?:'gepa'|'miprov2'})=>call<{id:string}>(s,"POST","/agent/learning/runs",body),
  cancelLearningRun:(id:string)=>call<unknown>(s,"POST",`/agent/learning/runs/${encodeURIComponent(id)}/cancel`,{}),
  learningVersion:(id:string)=>call<LearningArtifact>(s,"GET",`/agent/learning/versions/${encodeURIComponent(id)}`),
  decideLearningVersion:(id:string,body:{action:'approve'|'reject';note?:string})=>call<unknown>(s,"POST",`/agent/learning/versions/${encodeURIComponent(id)}`,body),
  rollbackLearning:(program:LearningProgram,reason:string)=>call<unknown>(s,"POST","/agent/learning/rollback",{program,reason}),
  setLearningSettings:(body:{schedule:'off'|'weekly';minNewExamples:number})=>call<unknown>(s,"PUT","/agent/learning/settings",body),
  workspaceSkills:()=>call<WorkspaceSkill[]>(s,"GET","/agent/workspace-skills"),
  decideWorkspaceSkill:(id:string,version:number,body:{action:'approve'|'reject';mode?:'auto'|'approve';note?:string})=>call<unknown>(s,"POST",`/agent/workspace-skills/${encodeURIComponent(id)}/${version}`,body),
  financeReview:(book:string,period:{from:string;to:string})=>call<FinanceReview>(s,"GET",`/books/${encodeURIComponent(book)}/finance/review?${new URLSearchParams(period)}`),
  /** Sign-out: the core revokes this session id, so a copied cookie stops working too. */
  signOut: () => call<void>(s, "POST", "/sessions/revoke", {}),
  groups: () => call<{ groupId: string; bookId: string; name: string }[]>(s, "GET", "/groups"),
  reportingSteps: (groupId: string, periodEnd?: string) => call<ReportingStepRecord[]>(s, "GET", `/groups/${encodeURIComponent(groupId)}/reporting-steps${periodEnd ? `?periodEnd=${encodeURIComponent(periodEnd)}` : ""}`),
  reportingStep: (groupId: string, stepId: string) => call<{ record: ReportingStepRecord; step: ReportingStep; verified: boolean }>(s, "GET", `/groups/${encodeURIComponent(groupId)}/reporting-steps/${encodeURIComponent(stepId)}`),
  suspense: (book: string) => call<SuspenseItem[]>(s, "GET", `/books/${encodeURIComponent(book)}/suspense/items?status=open`),
  assignSuspense: (id: string, owner: string) => call(s, "POST", `/suspense/items/${encodeURIComponent(id)}/assign`, { owner }),
  accountingContext: (book: string) => call<import("@kuber/contracts/accounting-period").AccountingPeriod & {basis:string;locks:unknown[];closes:unknown[]}>(s,"GET",`/books/${encodeURIComponent(book)}/accounting-context`),
  periodBalances: (book: string, account: string, period: {from:string;to:string}) => call<{opening:string;closing:string;debits:string;credits:string}>(s,"GET",`/books/${encodeURIComponent(book)}/accounts/${encodeURIComponent(account)}/period-balances?${new URLSearchParams(period)}`),
  books: () => call<{ book_id: string; accounts: number }[]>(s, "GET", "/books"),
  openBook: (bookId: string, entityId: string, entityType: string, fiscalYearStartMonth=4) => call(s, "POST", "/books", { bookId, entityId, entityType,fiscalYearStartMonth }),
  accounts: (book: string, period?: string | { asOf?: string; from?: string; to?: string }) => {
    const q = typeof period === "string" ? { asOf: period } : period ?? {};
    const params = new URLSearchParams(Object.fromEntries(Object.entries(q).filter((e): e is [string, string] => !!e[1])));
    const query = params.toString();
    return call<Account[]>(s, "GET", `/books/${encodeURIComponent(book)}/accounts${query ? `?${query}` : ""}`);
  },
  createAccount: (book: string, account: {accountId:string;name:string;nature:Account["nature"];parentId?:string;isGroupAccount:boolean;isContra:boolean;subledgerType?:"receivable"|"payable";isControl:boolean;isCashLike:boolean;taxonomyTag?:string;requiredDims:string[]}) => call<{accountId:string}>(s,"POST",`/books/${encodeURIComponent(book)}/accounts`,account),
  /** The day book search (transactions page): `query` is the filter's URL form plus from, to, limit and cursor. */
  searchJournals: (book: string, query: URLSearchParams) => call<DaybookPage>(s, "GET", `/books/${encodeURIComponent(book)}/journals/search?${query}`),
  /** ZTE: the signed-in person approves or declines an action the agent proposed for them (approval needs a fresh step-up). */
  answerZteEscalation: (book: string, turnId: string, requestId: string, body: { approve: boolean; reason: string }) =>
    call<{ approve: boolean; expiresAt: string }>(s, "POST", `/books/${encodeURIComponent(book)}/zte/escalations/${encodeURIComponent(turnId)}/${encodeURIComponent(requestId)}`, body),
  journalViews: (book: string) => call<DaybookView[]>(s, "GET", `/books/${encodeURIComponent(book)}/journal-views`),
  saveJournalView: (book: string, body: { name: string; query: string; shared: boolean }) => call<DaybookView>(s, "POST", `/books/${encodeURIComponent(book)}/journal-views`, body),
  deleteJournalView: (book: string, viewId: string) => call<void>(s, "DELETE", `/books/${encodeURIComponent(book)}/journal-views/${encodeURIComponent(viewId)}`),
  journals: (book: string, limit = 20, before?: number, period: {from?:string;to?:string;focus?:string} = {}) => call<Journal[]>(s, "GET", `/books/${book}/journals?limit=${limit}${before ? `&before=${before}` : ""}&${new URLSearchParams(period as Record<string,string>)}`),
  parties: () => call<PartyOption[]>(s, "GET", "/parties"),
  createParty: (b: { partyId: string; entityId: string; kind: "vendor" | "customer" | "both"; name: string }) => call<PartyOption>(s, "POST", "/parties", b),
  party: (partyId: string) => call<PartyDetail>(s, "GET", `/parties/${encodeURIComponent(partyId)}`),
  journalSchedules: (book: string) => call<JournalScheduleView[]>(s, "GET", `/books/${encodeURIComponent(book)}/schedules`),
  scheduleExceptions: (book: string) => call<ScheduleException[]>(s, "GET", `/books/${encodeURIComponent(book)}/schedules/exceptions`),
  /** Lines take debit/credit in rupees and a recognition total in rupees, like /journals. Approval is a separate schedule_approve plan by another person. */
  createJournalSchedule: (book: string, body: unknown) => call<JournalScheduleView>(s, "POST", `/books/${encodeURIComponent(book)}/schedules`, body),
  dismissScheduleException: (id: string, note: string) => call<unknown>(s, "POST", `/schedules/exceptions/${encodeURIComponent(id)}/dismiss`, { note }),
  authority: () => call<AuthorityMatrix>(s, "GET", "/authority"),
  /** Authority changes need a fresh passkey step-up (the core refuses with step_up_required). */
  setAuthorityEnabled: (enabled: boolean) => call<AuthorityMatrix>(s, "PUT", "/authority", { enabled }),
  setBand: (b: { action: string; book: string | null; role: string; maxPaise: string | null }) => call<AuthorityMatrix>(s, "PUT", "/authority/bands", b),
  delegations: () => call<DelegationView[]>(s, "GET", "/delegations"),
  delegate: (d: { grantee: string; action: string; books: string[] | null; maxPaise: string; validFrom?: string; validTo: string }) => call<DelegationView>(s, "POST", "/delegations", d),
  revokeDelegation: (id: string, reason: string) => call<void>(s, "POST", `/delegations/${encodeURIComponent(id)}/revoke`, { reason }),
  conflicts: () => call<RelatedPartyView[]>(s, "GET", "/conflicts"),
  flagConflict: (b: { principal: string; partyId: string; note: string }) => call<void>(s, "POST", "/conflicts", b),
  clearConflict: (b: { principal: string; partyId: string; note: string }) => call<void>(s, "POST", "/conflicts/clear", b),
  /** FIN-MDM-03 / POL-501: a checker records how the new details were confirmed out of band; release then lifts the hold (passkey step-up). */
  verifyBankChange: (partyId: string, changeId: string, b: { method: BankVerifyMethod; reference: string }) =>
    call<{ changeId: string; status: string; hold: boolean }>(s, "POST", `/parties/${encodeURIComponent(partyId)}/bank-changes/${encodeURIComponent(changeId)}/verify`, b),
  releaseBankChange: (partyId: string, changeId: string) =>
    call<{ changeId: string; status: string; hold: boolean }>(s, "POST", `/parties/${encodeURIComponent(partyId)}/bank-changes/${encodeURIComponent(changeId)}/release`, {}),
  rejectBankChange: (partyId: string, changeId: string, reason: string) =>
    call<{ changeId: string; status: string; hold: boolean }>(s, "POST", `/parties/${encodeURIComponent(partyId)}/bank-changes/${encodeURIComponent(changeId)}/reject`, { reason }),
  // A book-scoped member lists the drafts of one book (the core refuses a tenant-wide list for them).
  drafts: (book?: string) => call<Draft[]>(s, "GET", book ? `/drafts?book=${encodeURIComponent(book)}` : "/drafts"),
  /** `assertion`: the passkey signature over this approval, when it is above the approval limit (signed commands). */
  /** `correction`: the structured reason when the draft is approved to another account (required above the approval limit). */
  approve: (id: string, accountId?: string, assertion?: unknown, correction?: Reason) => call(s, "POST", `/drafts/${id}/approve`, { ...(accountId ? { accountId } : {}), ...(assertion ? { assertion } : {}), ...(correction ? { correction } : {}) }),
  reject: (id: string, reason: string, codes?: string[]) => call(s, "POST", `/drafts/${id}/reject`, { reason, ...(codes?.length ? { codes } : {}) }),
  ratifications: () => call<Ratification[]>(s, "GET", "/ratifications"),
  ratify: (journalId: string, assertion?: unknown) => call(s, "POST", `/journals/${journalId}/ratify`, assertion ? { assertion } : {}),
  correct: (journalId: string, toAccount: string, learn: boolean, reason?: Reason) => call(s, "POST", `/journals/${journalId}/correct`, { toAccount, learn, ...(reason ? { reason } : {}) }),
  editPosted: (book: string, journalId: string, body: { txnDate?: string; narration?: string; reason: string }) =>
    call<{ journalId: string; reversalJournalId: string; replacementJournalId: string; events: string[] }>(s, "POST", `/books/${encodeURIComponent(book)}/journals/${encodeURIComponent(journalId)}/edit`, body),
  chat: (book: string, text: string) => call<{ accepted: number; duplicate: boolean }>(s, "POST", `/books/${book}/chat`, { text }),
  captureMessage: (book: string, channel: "sms" | "email" | "notification", text: string, on?: string) =>
    call<{ signalId: string; duplicate: boolean; accepted: number; txnIds: string[] }>(s, "POST", `/books/${book}/messages`, { channel, text, ...(on ? { on } : {}) }),
  statement: (book: string, csv: string, instrument: string) =>
    call<{ accepted: number; skipped: number; duplicate: boolean }>(s, "POST", `/books/${book}/statements?instrument=${encodeURIComponent(instrument)}`, csv, "text/csv"),
  submitDocument: (book: string, base64: string, contentType: string, filename?: string, transcription?: unknown) =>
    call<{ docId: string; duplicate: boolean }>(s, "POST", `/books/${book}/documents`, { base64, contentType, filename, transcription }),
  documentOriginal: (docId: string) => call<{ base64: string; contentType: string }>(s, "GET", `/documents/${docId}/original`),
  documentDrafts: (book?: string) => call<DocumentDraft[]>(s, "GET", book ? `/document-drafts?book=${encodeURIComponent(book)}` : "/document-drafts"),
  approveDocumentDraft: (id: string, partyByLine: Record<number, string>) => call(s, "POST", `/document-drafts/${id}/approve`, { partyByLine }),
  rejectDocumentDraft: (id: string, reason: string) => call(s, "POST", `/document-drafts/${id}/reject`, { reason }),
  openingBalance: (book: string, accountId: string, amount: string, asOf: string) => call(s, "POST", `/books/${book}/opening-balances`, { accountId, amount, asOf }),
  report: (book: string, kind: string, q: Record<string, string> = {}) =>
    call<Statement>(s, "GET", `/books/${book}/reports/${kind}${Object.keys(q).length ? "?" + new URLSearchParams(q) : ""}`),
  frameworkInfo: (book: string) => call<FrameworkInfo>(s, "GET", `/books/${book}/framework`),
  setFramework: (book: string, framework: string, reason?: string) => call<{ framework: string; mapped: boolean }>(s, "POST", `/books/${book}/framework`, { framework, ...(reason ? { reason } : {}) }),
  setFiscalYear: (book: string, fiscalYearStartMonth: number, reason?: string) => call<{ fiscalYearStartMonth: number; transitions: { from: string; startMonth: number; previous: number }[] }>(s, "POST", `/books/${book}/fiscal-year`, { fiscalYearStartMonth, ...(reason ? { reason } : {}) }),
  setEntityType: (book: string, entityType: string, reason?: string) => call<{ entityType: string }>(s, "POST", `/books/${book}/entity-type`, { entityType, ...(reason ? { reason } : {}) }),
  finStatements: (book: string, q: Record<string, string> = {}) =>
    call<StatementBundle>(s, "GET", `/books/${book}/statements${Object.keys(q).length ? "?" + new URLSearchParams(q) : ""}`),
  kpis: (book: string, q: Record<string, string> = {}) =>
    call<KpiReport>(s, "GET", `/books/${book}/metrics${Object.keys(q).length ? "?" + new URLSearchParams(q) : ""}`),
  drillPage: (book:string,account:string,q:Record<string,string>) => call<{items:DrillLine[];next:string|null}>(s,"GET",`/books/${encodeURIComponent(book)}/accounts/${encodeURIComponent(account)}/lines?${new URLSearchParams({...q,envelope:"true"})}`),
  drill: (book: string, account: string, q: Record<string, string> = {}) =>
    call<DrillLine[]>(s, "GET", `/books/${book}/accounts/${encodeURIComponent(account)}/lines${Object.keys(q).length ? "?" + new URLSearchParams(q) : ""}`),
  instance:()=>call<InstanceStatus>(s,"GET","/instance"),
  instancePrepare:(body:unknown)=>call(s,"POST","/instance/proposals",body),
  instanceDecide:(id:string,body:{planHash:string;approve:boolean})=>call(s,"POST",`/instance/proposals/${encodeURIComponent(id)}`,body),
  centres: (book:string)=>call<CentreCatalogue>(s,"GET",`/books/${encodeURIComponent(book)}/centres`),
  configureCentre:(book:string,body:unknown)=>call(s,"POST",`/books/${encodeURIComponent(book)}/centres`,body),
  centreReport:(book:string,kind:string,period:{from:string;to:string})=>call<CentreReport>(s,"GET",`/books/${encodeURIComponent(book)}/centres/report?${new URLSearchParams({kind,...period})}`),
  developmentArtifact:(book:string,request:string)=>call<{files:Record<string,string>;digest:string;commit:string}>(s,"GET",`/books/${encodeURIComponent(book)}/agent/development/${encodeURIComponent(request)}/artifact`),
  orchestrator:(book:string)=>call<{workerEnabled:boolean;concurrency:number;tasks:OrchestratorTask[]}>(s,"GET",`/books/${encodeURIComponent(book)}/orchestrator`),
  createTask:(book:string,body:unknown)=>call(s,"POST",`/books/${encodeURIComponent(book)}/orchestrator`,body),
  changes:()=>call<AgentChange[]>(s,"GET",`/agent-changes`),
  decideChange:(id:string,body:{action:'release'|'reject'|'withdraw';note?:string;diffSha?:string})=>call<AgentChange>(s,"POST",`/agent-changes/${encodeURIComponent(id)}`,body),
  schedules:(book:string)=>call<Schedule[]>(s,"GET",`/books/${encodeURIComponent(book)}/orchestrator-schedules`),
  createSchedule:(book:string,body:unknown)=>call<Schedule>(s,"POST",`/books/${encodeURIComponent(book)}/orchestrator-schedules`,body),
  triggers:(book:string)=>call<PolicyTrigger[]>(s,"GET",`/books/${encodeURIComponent(book)}/agent-triggers`),
  setTrigger:(book:string,id:string,body:{action:'on'|'pause'|'off';owner?:string})=>call<PolicyTrigger>(s,"POST",`/books/${encodeURIComponent(book)}/agent-triggers/${encodeURIComponent(id)}`,body),
  decideSchedule:(book:string,id:string,action:'pause'|'resume'|'end')=>call<Schedule>(s,"POST",`/books/${encodeURIComponent(book)}/orchestrator-schedules/${encodeURIComponent(id)}`,{action}),
  notifications:(book:string,opts:{unread?:boolean;limit?:number}={})=>call<{unread:number;items:AgentNotification[]}>(s,"GET",`/books/${encodeURIComponent(book)}/notifications?${new URLSearchParams({...(opts.unread?{unread:'1'}:{}),...(opts.limit!==undefined?{limit:String(opts.limit)}:{})})}`),
  markNotificationRead:(book:string,id:string)=>call<{marked:number}>(s,"POST",`/books/${encodeURIComponent(book)}/notifications/read`,{id}),
  notificationSettings:()=>call<NotificationSettings>(s,"GET","/notification-settings"),
  setNotificationSettings:(webhook:string|null)=>call<NotificationSettings>(s,"PUT","/notification-settings",{webhook}),
  taskThread:(book:string,id:string)=>call<TaskThreadView>(s,"GET",`/books/${encodeURIComponent(book)}/orchestrator/${encodeURIComponent(id)}/thread`),
  postTaskMessage:(book:string,id:string,text:string)=>call<{message:ThreadMessage|null;answered:boolean}>(s,"POST",`/books/${encodeURIComponent(book)}/orchestrator/${encodeURIComponent(id)}/thread`,{text}),
  capabilityInstalls:()=>call<CapabilityInstall[]>(s,"GET","/capability-installs"),
  decideCapabilityInstall:(id:string,body:{action:'install'|'decline';mode?:'auto'|'approve';note?:string})=>call<CapabilityInstall>(s,"POST",`/capability-installs/${encodeURIComponent(id)}`,body),
  inbox:(book:string)=>call<Inbox>(s,"GET",`/books/${encodeURIComponent(book)}/inbox`),
  decideHandOff:(book:string,id:string,status:'done'|'declined',note:string)=>call<HandOff>(s,"POST",`/books/${encodeURIComponent(book)}/handoffs/${encodeURIComponent(id)}`,{status,note}),
  memoryAction:(book:string,id:string,action:'confirm'|'forget')=>call<MemoryItem>(s,"POST",`/books/${encodeURIComponent(book)}/agent-memory/${encodeURIComponent(id)}`,{action}),
  decideTask:(book:string,id:string,action:string,answer?:string)=>call(s,"POST",`/books/${encodeURIComponent(book)}/orchestrator/${encodeURIComponent(id)}`,answer===undefined?{action}:{action,answer}),
  development: (book:string) => call<DevelopmentStatus>(s,"GET",`/books/${encodeURIComponent(book)}/agent/development`),
  copilotInfo: () => call<{ engine: string; suggestions: string[] }>(s, "GET", "/copilot"),
  ask: (book: string, text: string, history: { role: "user" | "assistant"; text: string }[], accounting?: {from:string;to:string;postingDate:string}, mode?:"auto"|"finance"|"administration",requestId?:string,project?:string,conversationId?:string) => call<CopilotReply>(s, "POST", `/books/${book}/copilot`, { text, history,accounting,mode,requestId,project,conversationId }),
  conversations:(book:string)=>call<SavedConversation[]>(s,"GET",`/books/${encodeURIComponent(book)}/conversations`),
  conversation:(id:string)=>call<SavedConversation&{items:SavedTurn[]}>(s,"GET",`/conversations/${encodeURIComponent(id)}`),
  forgetConversation:(id:string)=>call<void>(s,"POST",`/conversations/${encodeURIComponent(id)}/forget`,{}),
  transcribeVoice: (book: string, body: unknown, signal: AbortSignal) =>
    call<VoiceTranscript>(s, "POST", `/books/${encodeURIComponent(book)}/voice/transcribe`, body, "application/json", signal),
  submitVoice: (book: string, body: unknown, signal: AbortSignal) =>
    call<OrchestratorTask>(s, "POST", `/books/${encodeURIComponent(book)}/voice/submit`, body, "application/json", signal),
  speakVoiceTask: (book: string, id: string, body: unknown, signal: AbortSignal) =>
    call<VoiceSpeech>(s, "POST", `/books/${encodeURIComponent(book)}/voice/tasks/${encodeURIComponent(id)}/speech`, body, "application/json", signal),
  getTask: (book: string, id: string, signal: AbortSignal) =>
    call<OrchestratorTask>(s, "GET", `/books/${encodeURIComponent(book)}/orchestrator/${encodeURIComponent(id)}`, undefined, "application/json", signal),
  plan: (book: string, op: string, input: unknown = {}) => call<Plan>(s, "POST", `/books/${book}/ops/${op}`, input),
  plans: (book: string) => call<Plan[]>(s, "GET", `/books/${book}/plans`),
  attention: (book: string) => call<{ drafts: number; awaitingApproval: number; ratifications: number; plans: number; closeTasksOverdue?: number }>(s, "GET", `/books/${book}/attention`),
  /** `assertion`: the passkey signature over this plan (step-up-class plans; see signing options). */
  commit: (id: string, hash: string, assertion?: unknown) =>
    call<{ planId: string; status: string; steps?: string[]; message?: string }>(s, "POST", `/plans/${id}/commit`, { hash, ...(assertion ? { assertion } : {}) }),
  discard: (id: string, reason?: Reason) => call(s, "POST", `/plans/${id}/discard`, reason ? { reason } : {}),
  /** The book moved since this plan was simulated: simulate it again as it is now (the old one is withdrawn). */
  refreshPlan: (id: string) => call<Plan>(s, "POST", `/plans/${id}/refresh`, {}),
  verify: (book: string) => call<{ intact: boolean; firstBrokenJournal: string | null }>(s, "GET", `/books/${book}/verify`),
  // Period close (FIN-CLS-01..04): plans returned here are committed through commit() like any other.
  closeCreateChecklist: (book: string, body: { periodEnd: string; periodStart?: string; defaultOwner?: string }) => call<unknown>(s, "POST", `/books/${book}/close/checklists`, body),
  closeOverview: (book: string) => call<CloseOverview>(s, "GET", `/books/${book}/close`),
  closeStatus: (book: string, periodEnd: string) => call<CloseStatus>(s, "GET", `/books/${book}/close/${periodEnd}`),
  closeCertify: (book: string, periodEnd: string) => call<Plan>(s, "POST", `/books/${book}/close/${periodEnd}/certify`, {}),
  closeReopen: (book: string, periodEnd: string, reason: string) => call<Plan>(s, "POST", `/books/${book}/close/${periodEnd}/reopen`, { reason }),
  closeComplete: (book: string, periodEnd: string, taskId: string, evidence: EvidenceRef[]) => call<Plan>(s, "POST", `/books/${book}/close/${periodEnd}/tasks/${encodeURIComponent(taskId)}/complete`, { evidence }),
  closeSubstantiate: (book: string, periodEnd: string, accountId: string, body: { sourceBalance?: string; evidence?: EvidenceRef[]; note?: string }) =>
    call<Plan>(s, "POST", `/books/${book}/close/${periodEnd}/substantiations/${encodeURIComponent(accountId)}`, body),
});

// ---------------------------------------------------------------- period close (FIN-CLS-01..04)
export interface EvidenceRef { kind: "bank_reconciliation" | "schedule_reconciliation" | "suspense_roll_forward" | "fx_revaluation" | "document"; id: string; hash: string }
export interface CloseTask { taskId: string; area: string; title: string; owner: string | null; deadline: string; dependsOn: string[]; evidenceKinds: EvidenceRef["kind"][];
  applicable: boolean; reason: string | null; status: "open" | "done" | "not_applicable"; state: "open" | "awaiting_review" | "done" | "not_applicable"; overdue: boolean;
  evidence: EvidenceRef[]; completedBy: string | null; reviewedBy: string | null; withdrawnReason: string | null }
export interface CloseRecord { closeId: string; periodEnd: string; version: number; status: "certified" | "withdrawn"; closeSeq: number; contentHash: string;
  certifiedBy: string; certifiedAt: string; withdrawnReason: string | null }
export interface CloseStatus {
  bookId: string; periodEnd: string; periodStart: string;
  checklist: { tasks: CloseTask[] } | null;
  substantiations: { accountId: string; name: string; glBalance: string; status: "missing" | "stale" | "approved"; preparedBy: string | null; approvedBy: string | null; source: string | null }[];
  findings: { code: string; label: string; detail: string; blocking: boolean }[];
  certified: CloseRecord | null; closes: CloseRecord[]; blockers: string[]; hardLocked: boolean;
}
export interface CloseOverview { checklists: { periodEnd: string; periodStart: string }[]; closes: CloseRecord[]; overdue: { periodEnd: string; taskId: string; owner: string | null; deadline: string }[];
  bankReconciliationService: boolean }

// ---------------------------------------------------------------- identity (passkeys, members)
export interface Member { tenant: string; principal: string; role: string; books: string[] | null; displayName: string; status: string; source: string }
/** WebAuthn options as JSON, passed through to the browser unchanged. */
export type CeremonyOptions = Record<string, unknown> & { challenge: string };

/**
 * Sign-in ceremonies: signed by the BFF without a principal; the core verifies the passkey.
 * `sid`: the session the ceremony will start, which the core binds to the verified passkey.
 */
export const identity = (tenant: string, sid: string | null = null) => {
  const c = { tenant, principal: null, sid };
  return {
    registrationOptions: (displayName: string, enrolment?: string, email?: string, signup?: string) => call<CeremonyOptions>(c, "POST", "/identity/registration/options", { displayName, ...(enrolment ? { enrolment } : {}), ...(email ? { email } : {}), ...(signup ? { signup } : {}) }),
    register: (displayName: string, response: unknown, enrolment?: string, email?: string, signup?: string) => call<Member>(c, "POST", "/identity/registration/verify", { displayName, response, ...(enrolment ? { enrolment } : {}), ...(email ? { email } : {}), ...(signup ? { signup } : {}) }),
    /** ORG-14: whether self sign-up starts with an emailed link; asking for one; what an opened link stands for. */
    signupMode: () => call<{ emailFirst: boolean }>(c, "POST", "/identity/signup/mode", {}),
    requestSignup: (email: string, name: string) => call<{ message: string }>(c, "POST", "/identity/signup/request", { email, name }),
    inspectSignup: (code: string) => call<{ email: string; name: string }>(c, "POST", "/identity/signup/inspect", { code }),
    authenticationOptions: () => call<CeremonyOptions>(c, "POST", "/identity/authentication/options", {}),
    authenticate: (response: unknown) => call<Member>(c, "POST", "/identity/authentication/verify", { response }),
    devSignIn: (name: string) => call<Member>(c, "POST", "/identity/dev-signin", { name }),
    /** Demo organisations: whether details are asked first, and the emailed code for them. */
    demoContactMode: () => call<{ required: boolean }>(c, "POST", "/identity/demo-contact/mode", {}),
    requestDemoCode: (d: { name: string; email: string; phone: string; organisation: string }) => call<{ contact: string; email: boolean; whatsapp: boolean }>(c, "POST", "/identity/demo-contact/code", d),
    guestSignIn: (contact?: string, code?: string) => call<Member>(c, "POST", "/identity/guest-signin", { ...(contact ? { contact } : {}), ...(code ? { code } : {}) }),
    /** A paired device's one-time web sign-in code (the iOS app's Workspace tab): the session is bound to that device. */
    redeemDeviceHandoff: (code: string) => call<Member>(c, "POST", "/identity/devices/web-handoff/redeem", { code }),
    /** ORG-07: ask for a reset link (the core answers the same whether or not the address matched). */
    requestRecovery: (email: string) => call<{ accepted: boolean; message: string }>(c, "POST", "/identity/recovery/request", { email }),
    /** ORG-07: open a recovery-email confirmation link. */
    confirmRecoveryEmail: (code: string) => call<{ principal: string; email: string }>(c, "POST", "/identity/recovery-email/confirm", { code }),
  };
};
/** ORG-07: the signed-in member's recovery email. */
export interface RecoveryEmailStatus { email: string | null; verifiedAt: string | null; pending: string | null; pendingExpiresAt: string | null; emailRecovery: boolean; mailConfigured: boolean }

// ---------------------------------------------------------------- member management and step-up
export interface Me extends Member {
  permissions: string[];
  /** Bound in KUBER_PLATFORM_OPERATORS: may open the platform console (every workspace's licence). */
  platformOperator?: boolean;
  /** Runs this deployment (bound instance or platform operator): may seed the interface languages. */
  languageAdmin?: boolean;
  /** Active passkeys, and warnings such as an owner or controller with only one (design 16.4). */
  passkeys: number; requireTwoAuthenticators: boolean; warnings: { code: string; message: string }[];
}
export interface Credential { credentialId: string; principal: string; transports: string[]; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
export interface Invitation { token: string; principal: string; role: string; books: string[] | null; expiresAt: string }
/** `soloSuperuser`: the single-superuser exception (role model v2); `soloOwner` is its earlier name, still returned. */
export interface Separation { soloSuperuser?: boolean; soloOwner?: boolean; sodLimitPaise: string | null; requireTwoAuthenticators?: boolean; emailRecovery?: boolean; selfApproveFallback?: boolean; requireSecondApprover?: boolean }
/** ORG-10 reporting lines: the one Head of Staff and every person's manager (null only for the Head of Staff). */
export interface OrgChart { headOfStaff: string | null; headOfStaffSet: boolean; reportsTo: Record<string, string | null>; explicit: Record<string, boolean> }
/** The workspace's AI integration settings. `hasAnthropicApiKey`: whether one is stored — the key itself is write-only, never read back. */
/** Token usage (Canvas Usage panel): today's workspace total against the daily allowance, by model, and recent turns. */
export type UsageView = {
  today: { from: string; tokensIn: number; tokensOut: number; total: number; modelCalls: number; turns: number; allowance: number | null; allowanceSource: "workspace" | "none"; resetsAt: string; counted: { used: number; limit: number; at: string } | null };
  byModel: { model: string; turns: number; modelCalls: number; tokensIn: number; tokensOut: number }[];
  byMode: { mode: string; turns: number; modelCalls: number; tokensIn: number; tokensOut: number }[];
  recent: { turnId: string; at: string; mode: string; model: string | null; outcome: string; modelCalls: number; tokensIn: number; tokensOut: number; tools: number; ms: number; task: boolean }[];
};
export interface AdminSettings {
  hasAnthropicApiKey: boolean; llmDocumentsEnabled: boolean; llmClassifyEnabled: boolean; llmModel: string | null;
  allowPostedTransactionEdits: boolean;
  processingApproval: { by: string; at: string; location: string } | null;
  /** AGT-37: the workspace's daily model token allowance (null: no limit). */
  agentTokensPerDay: number | null;
  /** AGT-37: rounds in a row without progress before a task stops and asks a person (null: 3). */
  agentStallRounds: number | null;
  /** AGT-37: Development mode reasons with the workspace's model provider instead of the Docker-local model. */
  developmentUsesProvider: boolean;
}
export interface AdminSettingsUpdate {
  apiKey?: string | null; llmDocumentsEnabled?: boolean; llmClassifyEnabled?: boolean; llmModel?: string | null;
  allowPostedTransactionEdits?: boolean;
  approveProcessing?: { location: string } | null;
  agentTokensPerDay?: number | null; agentStallRounds?: number | null; developmentUsesProvider?: boolean;
}

// ---------------------------------------------------------------- signed commands (design 14.4, 16.4)
export type SignedAction = "plan.commit" | "plan.approve" | "draft.approve" | "journal.ratify" | "period.lock" | "migration.golive";
/** The command to sign, as the browser names it; the core derives everything else from the command itself. */
export type SigningRequest =
  | { action: "plan.commit" | "plan.approve"; planId: string; hash: string }
  | { action: "draft.approve"; draftId: string; accountId?: string }
  | { action: "journal.ratify"; journalId: string }
  | { action: "period.lock"; book: string; periodEnd: string; level: "soft" | "hard" }
  | { action: "migration.golive"; projectId: string; comparisonId: string };
/** What the person is shown before their passkey signs: rendered by the core from the command. Amounts are paise. */
export interface CommandSummary {
  action: SignedAction; title: string; book: string; amountPaise: string | null;
  payees: { partyId: string; name: string | null }[];
  accounts: { accountId: string; name: string; debitPaise: string; creditPaise: string }[];
  periods: { periodEnd: string; level: string }[];
  lines: string[];
}
export type SigningOptions = { required: false; reason: string | null }
  | { required: true; reason: string | null; digest: string; expiresAt: string; summary: CommandSummary; options: CeremonyOptions };

export interface LicenceChange { at: string; by: string; seats: number | null; plan: string | null; validUntil: string | null;
  source: "operator" | "key"; licenceId: string | null; graceDays: number; operator: string | null; reason: string | null }
export interface LicenceKeyInspection { verified: boolean; problem: string | null;
  licence: { licenceId: string; tenant: string; seats: number | null; plan: string; validUntil: string | null; graceDays: number; issuedAt: string; issuer: string } }
export interface PlatformWorkspace { tenant: string; name: string | null; licence: Licence; members: number }
export interface WorkspaceTool { name: string; owner: string; reversibility: string; permission: string; dataClasses: string[]; untrustedOutput: boolean;
  enabled: boolean; essential: boolean; workspaceDisabled: boolean; reason: string | null; updatedBy: string | null; updatedAt: string | null }
export interface SavedOrganisation { profile: OrganisationProfile; version: number; updatedBy: string; updatedAt: string }

/** Signed-in calls for the members page and passkey step-up; the core authorizes each one. `stepUpAt`: see stepup.ts. */
export interface LanguagesView {
  total: number;
  languages: { code: string; name: string; translated: number; missing: number }[];
  job: { lang: string; check: boolean; state: "running" | "done" | "stopped" | "failed"; total: number; done: number; stored: number; held: number; failed: number;
    tokens: number; startedAt: string; finishedAt: string | null; message: string | null } | null;
  keyStored: boolean;
  tokensPerWord: { checked: number; unchecked: number };
}

export const members = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }) => {
  const m = (p: string) => `/members/${encodeURIComponent(p)}`;
  return {
    me: () => call<Me>(s, "GET", "/me"),
    list: () => call<Member[]>(s, "GET", "/members"),
    credentials: () => call<Credential[]>(s, "GET", "/credentials"),
    invite: (i: { role: string; displayName: string; books: string[] | null; ttlHours?: number; partyId?: string }) => call<Invitation>(s, "POST", "/members/invitations", i),
    change: (principal: string, c: { role?: string; books?: string[] | null }) => call<Member>(s, "PATCH", m(principal), c),
    revoke: (principal: string) => call<void>(s, "POST", `${m(principal)}/revoke`, {}),
    revokeCredential: (id: string) => call<void>(s, "POST", `/credentials/${encodeURIComponent(id)}/revoke`, {}),
    separation: () => call<Separation>(s, "GET", "/settings/separation"),
    setSeparation: (v: Separation) => call<Separation>(s, "PUT", "/settings/separation", v),
    reporting: () => call<OrgChart>(s, "GET", "/settings/reporting"),
    setHeadOfStaff: (principal: string) => call<OrgChart>(s, "PUT", "/settings/reporting/head-of-staff", { principal }),
    setReportsTo: (principal: string, reportsTo: string | null) => call<OrgChart>(s, "PUT", `${m(principal)}/reports-to`, { reportsTo }),
    stepUpOptions: () => call<CeremonyOptions>(s, "POST", "/identity/stepup/options", {}),
    stepUp: (body: { response: unknown } | { dev: true }) => call<{ principal: string; at: number }>(s, "POST", "/identity/stepup/verify", body),
    /** Signed commands, step 1: WebAuthn options whose challenge is the command digest, and the summary to show. */
    signingOptions: (body: SigningRequest) => call<SigningOptions>(s, "POST", "/signing/options", body),
    /** Another passkey for the signed-in member (needs a fresh step-up when they already have one). */
    addPasskeyOptions: () => call<CeremonyOptions>(s, "POST", "/identity/passkeys/options", {}),
    addPasskey: (response: unknown) => call<Credential>(s, "POST", "/identity/passkeys/verify", { response }),
    /** A short-lived code to pair a device (Phase 3) to THIS signed-in principal — needs a fresh step-up, same as another passkey. */
    requestDevicePairingCode: () => call<{ code: string; expiresAt: string }>(s, "POST", "/identity/devices/pairing-code", {}),
    /** ORG-07: recovery email. Setting or removing one needs a fresh step-up (stepUpAt). */
    recoveryEmail: () => call<RecoveryEmailStatus>(s, "GET", "/me/recovery-email"),
    setRecoveryEmail: (email: string) => call<RecoveryEmailStatus>(s, "PUT", "/me/recovery-email", { email }),
    removeRecoveryEmail: () => call<RecoveryEmailStatus>(s, "POST", "/me/recovery-email/remove", {}),
    skills: (query = "") => call<SkillCatalogue>(s, "GET", "/settings/skills" + query),
    setSkillMode: (id: string, body: { mode: string; digest: string; revision: number }) => call(s, "PUT", `/settings/skills/${encodeURIComponent(id)}`, body),
    decideSkillUse: (id: string, approve: boolean) => call(s, "POST", `/settings/skills/requests/${encodeURIComponent(id)}`, { approve }),
    /** Organisation settings: every member reads them; the core checks who may save what. */
    organisation: () => call<{ organisation: SavedOrganisation | null }>(s, "GET", "/organisation").then((r) => r.organisation),
    /** ORG-14: the name of this firm in another workspace of the same confirmed address, if there is one. */
    sameFirm: (legalName: string) => call<{ legalName: string | null }>(s, "POST", "/me/same-firm", { legalName }),
    saveOrganisation: (profile: OrganisationProfileInput, expectedVersion: number) =>
      call<{ organisation: SavedOrganisation }>(s, "PUT", "/organisation", { profile, expectedVersion }).then((r) => r.organisation),
    /** The seat licence the platform operator set (members.read). */
    licence: () => call<Licence>(s, "GET", "/licence"),
    edition: () => call<Edition>(s, "GET", "/edition"),
    subscriptionStatus: () => call<SubscriptionStatus>(s, "GET", "/subscription/status"),
    createOrder: (users: number, period: BillingPeriod) => call<CheckoutOrder>(s, "POST", "/subscription/create-order", { users, period }),
    verifyPayment: (p: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string }) => call<Edition>(s, "POST", "/subscription/verify-payment", p),
    sendEnquiry: (e: { feature: string; name: string; email: string; message?: string; consent: true }) => call<{ received: boolean }>(s, "POST", "/subscription/enquiry", e),
    licenceHistory: () => call<{ history: LicenceChange[] }>(s, "GET", "/licence/history").then((r) => r.history),
    inspectLicenceKey: (key: string) => call<LicenceKeyInspection>(s, "POST", "/licence/key/inspect", { key }),
    applyLicenceKey: (key: string) => call<Licence>(s, "POST", "/licence/key", { key }),
    /** Interface languages (the UI wiki): coverage, and seeding what is missing. Deployment operator only. */
    languages: () => call<LanguagesView>(s, "GET", "/platform/languages"),
    seedLanguage: (lang: string, check: boolean) => call<LanguagesView>(s, "POST", `/platform/languages/${encodeURIComponent(lang)}/seed`, { check }),
    stopSeeding: () => call<LanguagesView>(s, "POST", "/platform/languages/stop", {}),
    /** Platform console (ORG-04): the core checks the operator binding, and a fresh passkey for changes. */
    platformWorkspaces: () => call<{ workspaces: PlatformWorkspace[] }>(s, "GET", "/platform/workspaces").then((r) => r.workspaces),
    setWorkspaceLicence: (target: string, l: { seats: number | null; plan: string | null; validUntil: string | null; graceDays: number; reason: string }) =>
      call<Licence>(s, "PUT", `/platform/workspaces/${encodeURIComponent(target)}/licence`, l),
    /** Workspace tool switches (ORG-06, agent.system). */
    tools: () => call<{ tools: WorkspaceTool[] }>(s, "GET", "/settings/tools").then((r) => r.tools),
    setToolSwitch: (tool: string, disabled: boolean, reason: string | null) => call<{ tool: string; workspaceDisabled: boolean }>(s, "PUT", `/settings/tools/${encodeURIComponent(tool)}`, { disabled, reason }),
    adminSettings: () => call<AdminSettings>(s, "GET", "/settings/admin"),
    agentUsage: (book: string) => call<UsageView>(s, "GET", `/books/${encodeURIComponent(book)}/agent/usage`),
    updateAdminSettings: (v: AdminSettingsUpdate) => call<AdminSettings>(s, "PUT", "/settings/admin", v),
    /** ORG-08/09: the workspace's own model provider and message service. Changes need a fresh step-up (stepUpAt). */
    integrations: () => call<IntegrationsView>(s, "GET", "/settings/integrations"),
    setIntegration: (kind: "llm" | "mail" | "mailbox" | "otp", settings: unknown, expectedVersion?: number) =>
      call<IntegrationsView>(s, "PUT", `/settings/integrations/${kind}`, { settings, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }),
    removeIntegration: (kind: "llm" | "mail" | "mailbox" | "otp", expectedVersion?: number) =>
      call<IntegrationsView>(s, "POST", `/settings/integrations/${kind}/remove`, expectedVersion !== undefined ? { expectedVersion } : {}),
    /** The workspace's key store: names and hints only. Changes need a fresh step-up (stepUpAt). */
    keyStore: () => call<KeyStoreView>(s, "GET", "/settings/keys"),
    setStoredKey: (name: string, value: string, expectedVersion?: number) =>
      call<KeyStoreView>(s, "PUT", `/settings/keys/${encodeURIComponent(name)}`, { value, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }),
    removeStoredKey: (name: string, expectedVersion?: number) =>
      call<KeyStoreView>(s, "POST", `/settings/keys/${encodeURIComponent(name)}/remove`, expectedVersion !== undefined ? { expectedVersion } : {}),
    /** ORG-13 snapshots: changes, downloads and imports need a fresh step-up (stepUpAt); restore also the typed phrase. */
    snapshots: () => call<SnapshotsView>(s, "GET", "/settings/snapshots"),
    takeSnapshot: () => call<{ snapshot: SnapshotView }>(s, "POST", "/settings/snapshots", {}).then((r) => r.snapshot),
    snapshotCheck: (id: string) => call<SnapshotCheck>(s, "GET", `/settings/snapshots/${encodeURIComponent(id)}/check`),
    restoreSnapshot: (id: string, confirm: string) => call<{ restore: RestoreOutcome }>(s, "POST", `/settings/snapshots/${encodeURIComponent(id)}/restore`, { confirm }).then((r) => r.restore),
    removeSnapshot: (id: string) => call<{ snapshots: SnapshotView[] }>(s, "POST", `/settings/snapshots/${encodeURIComponent(id)}/remove`, {}),
    beginSnapshotUpload: () => call<{ uploadId: string; chunkBytes: number; maxBytes: number }>(s, "POST", "/settings/snapshots/uploads", {}),
    putSnapshotChunk: (upload: string, seq: number, data: string) =>
      call<{ ok: boolean }>(s, "PUT", `/settings/snapshots/uploads/${encodeURIComponent(upload)}/${seq}`, { data }),
    finishSnapshotUpload: (upload: string, sha256: string) =>
      call<{ snapshot: SnapshotView }>(s, "POST", `/settings/snapshots/uploads/${encodeURIComponent(upload)}/finish`, { sha256 }).then((r) => r.snapshot),
    testIntegration: (kind: "llm" | "mail" | "mailbox", to?: string) => call<{ ok: boolean; detail: string }>(s, "POST", `/settings/integrations/${kind}/test`, to ? { to } : {}),
    /** The OTP service: send a test code by SMS, then check it (proves the service end to end). */
    testOtp: (mobile: string) => call<{ ok: boolean; sent?: boolean; detail: string; mobile?: string; expiresAt?: string }>(s, "POST", "/settings/integrations/otp/test", { mobile }),
    verifyOtp: (mobile: string, code: string) => call<{ ok: boolean; detail: string }>(s, "POST", "/settings/integrations/otp/verify", { mobile, code }),
    /** The approved mailbox connector: read new mail from the approved senders now. */
    runMailbox: () => call<{ ok: boolean; detail: string; captured: number; skipped: number; duplicates: number; read: number }>(s, "POST", "/settings/integrations/mailbox/run", {}),
    devices: () => call<{ deviceId: string; principal: string; name: string; createdAt: string; revokedAt: string | null }[]>(s, "GET", "/devices"),
    revokeDevice: (deviceId: string) => call<void>(s, "POST", `/devices/${encodeURIComponent(deviceId)}/revoke`, {}),
  };
};

// ---------------------------------------------------------------- external roles (role model v2)
export interface PortalLine { bookId: string; journalId: string; date: string; voucherType: string; accountId: string; amount: string }
export interface PortalItem extends PortalLine { open: string; status: "open" | "partly_paid" | "paid" }
export interface PortalStatement { partyId: string; name: string | null; balance: string; lines: (PortalLine & { balance: string })[] }
export interface CustomerView { statement: PortalStatement; openItems: PortalItem[]; paymentsReceived: PortalLine[] }
export interface SupplierView { statement: PortalStatement; bills: PortalItem[]; payments: PortalLine[];
  bankChange: { changeId: string; status: string; effectiveFrom: string } | null; paymentsHeld: boolean }
export interface PortalQuery { queryId: string; subject: string; message: string; reference: string | null; openedAt: string }
export interface InvestorSnapshot { snapshotId: string; bookId: string; kind: string; seq: number; contentHash: string; takenAt: string }
export interface GuestShare { shareId: string; itemType: "snapshot" | "report"; itemId: string; expiresAt: string; grantedBy: string }

/** Customers, suppliers, investors and guests: the core filters every call to the member's own party, published snapshots or shares. */
export const portal = (s: Pick<Session, "tenant" | "principal" | "sid">) => ({
  customer: () => call<CustomerView>(s, "GET", "/portal/customer"),
  queries: () => call<PortalQuery[]>(s, "GET", "/portal/customer/queries"),
  query: (q: { subject: string; message: string; reference?: string }) => call<{ queryId: string }>(s, "POST", "/portal/customer/queries", q),
  supplier: () => call<SupplierView>(s, "GET", "/portal/supplier"),
  bankChange: (b: { bank: { accountNumber: string; ifsc: string; holderName: string }; effectiveFrom?: string }) =>
    call<{ changeId: string; status: string; hold: boolean }>(s, "POST", "/portal/supplier/bank-change", b),
  snapshots: () => call<InvestorSnapshot[]>(s, "GET", "/portal/investor/snapshots"),
  shares: () => call<GuestShare[]>(s, "GET", "/shares/mine"),
});

// ---------------------------------------------------------------- cash and banks (FIN-CASH-01..03)
/** FIN-MDM-01: the book's accounting framework and the ones a statement mapping serves. */
export interface FrameworkInfo { framework: string; mapped: boolean; locked: boolean; options: { label: string; mapping: string; status: "illustrative" | "approved" }[];
  fiscalYearStartMonth: number; entityType: string; purpose: "personal" | "business"; basis: string }
export interface BankAccountView { bankAccountId: string; glAccountId: string; bankName: string; masked: string; openingDate: string; staleDays: number; status: string }
export interface BankTimingItem { journalId: string; txnDate: string; narration: string; amount: string; ageDays: number; stale: boolean; source: { voucherType: string; postedBy: string; provisional: boolean } }
export interface BankReconciliationView {
  bankAccountId: string; masked: string; periodFrom: string; periodEnd: string; bankBalance: string | null; bookBalance: string;
  outstandingPayments: BankTimingItem[]; depositsInTransit: BankTimingItem[]; unrecorded: { txnId: string; txnDate: string; narration: string | null; amount: string }[];
  adjustedBank: string | null; adjustedBook: string; difference: string | null; differenceZero: boolean; noOutstandingItems: boolean; outstandingCount: number;
  certifiable: boolean; problems: string[]; staleItems: string[]; hash: string;
}
export interface BankCoverageView { from: string; to: string; complete: boolean; gaps: { from: string; to: string }[]; overlaps: { from: string; to: string }[];
  periods: { statementId: string; status: string; provenance: string; periodFrom: string; periodTo: string; opening: string | null; closing: string | null }[] }
export interface BankCertificationView { reconciliationId: string; bankAccountId: string; periodFrom: string; periodEnd: string; version: number; status: string;
  preparedBy: string; certifiedBy: string; certifiedAt: string; withdrawnReason: string | null; snapshotId: string }
export interface BankExceptionView { caseId: string; requirement: string; cause: string; owner: string; hold: string; dueBy: string; status: string; amount: string | null }

/** Signed-in calls for the /bank page; the core authorizes each one. */
export const bankApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/bank`;
  return {
    accounts: () => call<BankAccountView[]>(s, "GET", `${b}/accounts`),
    register: (i: { bankAccountId: string; glAccountId: string; bankName: string; accountNumber: string; ifsc: string; openingDate: string; currency?: string }) =>
      call<BankAccountView>(s, "POST", `${b}/accounts`, i),
    coverage: (account: string) => call<BankCoverageView>(s, "GET", `${b}/coverage?account=${encodeURIComponent(account)}`),
    reconciliation: (account: string, periodEnd: string) => call<BankReconciliationView>(s, "GET", `${b}/reconciliations/${encodeURIComponent(account)}?periodEnd=${periodEnd}`),
    certifications: (account: string) => call<BankCertificationView[]>(s, "GET", `${b}/reconciliations?account=${encodeURIComponent(account)}`),
    exceptions: () => call<BankExceptionView[]>(s, "GET", `${b}/exceptions?status=open`),
    prepare: (bankAccountId: string, periodEnd: string) => call<{ planId: string; hash: string; blocked: boolean; title: string }>(s, "POST", `${b}/reconciliations`, { bankAccountId, periodEnd }),
    certify: (planId: string, hash: string, assertion?: unknown) => call<{ status: string }>(s, "POST", `${b}/certify`, { planId, hash, ...(assertion ? { assertion } : {}) }),  };
};

// ---------------------------------------------------------------- legacy migration (FIN-MIG-01..03)
export interface MigrationProject { projectId: string; bookId: string; sourceSystem: "tally" | "zoho" | "csv"; cutoff: string; scope: string[]; status: "open" | "live" | "closed";
  bookOfRecord: "source" | "kuber"; goLive: string | null }
export interface MigrationView extends MigrationProject {
  files: { fileId: string; fileHash: string; purpose: string; asOf: string | null; bytes: number; counts: Record<string, number>; problems: number; name: string; at: string }[];
  inventory: { categories: { category: string; inScope: boolean; count: number; detail: Record<string, unknown> }[] };
  mapping: { total: number; approved: number; needed: number; unmapped: number };
  loads: { loadId: string; bookId: string; kind: "rehearsal" | "target"; seq: number; status: "active" | "voided"; reconciled: boolean; voidMethod: string | null }[];
  decisions: { decisionId: string; kind: string; principal: string; at: string; processes?: Record<string, string>[] }[];
  comparisons: { comparisonId: string; from: string; to: string; differences: number; open: number; contentHash: string }[];
}
export interface MappingRowView { sourceKey: string; name: string; group: string | null; nature: string | null; party: string | null; control: string | null; bank: boolean;
  cutoffBalance: string; usedAfterCutoff: boolean; status: "suggested" | "approved"; accountId: string | null; partyId: string | null;
  newAccount: { accountId: string; name: string; nature: string } | null; suggestion: { accountId: string; score: number | null; reason: string | null } | null }
export interface Reconciliation { loadId: string; bookId: string; kind: string; reconciled: boolean; checks: Record<string, boolean>;
  trialBalance: { accountId: string; name: string; source: string; target: string; difference: string }[];
  totals: { source: { debits: string; credits: string }; target: { debits: string; credits: string } };
  openItems: { accountId: string; partyId: string; openItems: string; control: string; difference: string }[]; counts: Record<string, number>;
  problems: { code: string; message: string; blocking: boolean }[] }
export interface Comparison { comparisonId: string; from: string; to: string; contentHash: string; open: number; pnl: Record<"source" | "kuber", { income: string; expense: string; net: string }>;
  differences: { key: string; section: string; accountId: string | null; name: string; source: string; kuber: string; difference: string; process: string; suggestion: string;
    status: "open" | "explained"; explanation: { category: string; note: string; by: string } | null }[] }
export interface GoLiveIntent { checklist: { label: string; ok: boolean; detail: string }[]; ready: boolean; summary: { title: string; lines: string[] } }

/** Migration projects: the core authorizes each call (migration.manage in the book; the go-live authority.manage and a passkey signature). */
export const migration = (s: Pick<Session, "tenant" | "principal" | "sid">) => {
  const p = (id: string) => `/migrations/${encodeURIComponent(id)}`;
  return {
    list: () => call<MigrationProject[]>(s, "GET", "/migrations"),
    create: (b: { bookId: string; sourceSystem: string; cutoff: string }) => call<MigrationProject>(s, "POST", "/migrations", b),
    view: (id: string) => call<MigrationView>(s, "GET", p(id)),
    upload: (id: string, f: { name: string; content: string; encoding: "base64"; purpose: string; asOf?: string }) =>
      call<{ duplicate: boolean; counts: Record<string, number>; problems: string[] }>(s, "POST", `${p(id)}/files`, f),
    mapping: (id: string) => call<{ rows: MappingRowView[]; summary: MigrationView["mapping"] }>(s, "GET", `${p(id)}/mapping`),
    approve: (id: string, b: { rows?: { sourceKey: string; accountId: string }[]; acceptSuggested?: true | string[] }) => call<{ approved: number }>(s, "POST", `${p(id)}/mapping/approve`, b),
    rehearse: (id: string) => call<{ loadId: string; bookId: string; reconciliation: Reconciliation }>(s, "POST", `${p(id)}/rehearse`, {}),
    load: (id: string) => call<{ loadId: string; reconciliation: Reconciliation }>(s, "POST", `${p(id)}/load`, {}),
    delta: (id: string, asOf?: string) => call<{ created: number; duplicates: number; changed: unknown[]; held: { number: string; reason: string }[] }>(s, "POST", `${p(id)}/delta`, asOf ? { asOf } : {}),
    reconciliation: (id: string, load: string) => call<Reconciliation>(s, "GET", `${p(id)}/loads/${encodeURIComponent(load)}/reconciliation`),
    rollback: (id: string, load: string, reason: string) => call<unknown>(s, "POST", `${p(id)}/loads/${encodeURIComponent(load)}/rollback`, { reason }),
    compare: (id: string, from: string, to: string) => call<Comparison>(s, "POST", `${p(id)}/comparisons`, { from, to }),
    comparison: (id: string, c: string) => call<Comparison>(s, "GET", `${p(id)}/comparisons/${encodeURIComponent(c)}`),
    explain: (id: string, c: string, b: { key: string; category: string; note: string }) => call<Comparison>(s, "POST", `${p(id)}/comparisons/${encodeURIComponent(c)}/explain`, b),
    goLiveIntent: (id: string, c: string) => call<GoLiveIntent>(s, "GET", `${p(id)}/go-live/${encodeURIComponent(c)}`),
    goLive: (id: string, comparisonId: string, assertion?: unknown) => call<{ status: string }>(s, "POST", `${p(id)}/go-live`, { comparisonId, ...(assertion ? { assertion } : {}) }),
  };
};

export interface SuspenseItem { itemId: string; bookId: string; journalId: string; amount: string; openedOn: string; source: string; owner: string | null; status: string; ageDays: number }

export type SkillMode = "approve" | "deny" | "auto";
export interface SkillEdition { id: string; name: string; description: string; digest: string; status: string; mode: SkillMode; revision: number; sources: string[]; collection: string; edition: string | null; bytes: number }
export interface SkillEntry { key: string; name: string; title: string; description: string; group: string; groupLabel: string; collections: string[]; mode: SkillMode | "mixed"; editions: SkillEdition[] }
export interface SkillCatalogue {
  definitionCount: number; uniqueCount: number; duplicateCopies: number; entryCount: number; total: number; offset: number; limit: number;
  sort: "name" | "name_desc" | "group" | "enabled" | "relevance";
  groups: { id: string; label: string; blurb: string; count: number }[];
  collections: { label: string; count: number }[];
  modes: Record<SkillMode, number>;
  items: SkillEntry[];
  pending: { request_id: string; skill_id: string; skill_name: string; requested_by: string; book_id: string; task_id: string }[];
}

export interface CentreMaster {kind:"cost"|"profit";code:string;name:string;parent:string|null;owner:string;activeFrom:string;activeTo:string|null;revision:number}
export interface CentreCatalogue {items:CentreMaster[];version:number;installed:Record<string,{digest:string;requestId:string;commit:string}>}
export interface CentreReport {kind:string;period:{from:string;to:string};rows:{centre:string;name:string;owner:string|null;income:string;expense:string;surplus:string;registered:boolean}[];totals:{income:string;expense:string;surplus:string};details:{centre:string;journalId:string;date:string;accountId:string;income:string;expense:string;href:string}[];ledgerSeq:number;masterVersion:number;release:{digest:string;commit:string};readAt:string;basis:string}
export interface DevelopmentStatus {owner:string;executor:{ready:boolean;blocker:string|null;model?:string;stack?:Record<string,string>;tools?:string[]};requests:{requestId:string;title:string;status:string;contractHash:string;contract:string;requestedBy:string;decidedBy?:string;blocker?:string;digest?:string;commit?:string;job?:{id:string;state:string;error?:string;modelCalls?:number;artifact?:{digest:string;commit:string;checks:number};events?:{stage:string;passed?:boolean;command?:string;exitCode?:number}[]}}[];active:Record<string,unknown>}

export interface InstanceStatus {inventory:{project:string;services:{id:string;service:string;image:string;state:string;health:string|null;environmentKeys:string[];resources:{memory:number;nanoCpus:number};networks:string[]}[]};requests:{requestId:string;operation:string;service:string;containerId:string;command:string|null;reason:string;expiresAt:string;planHash:string;status:string;requestedBy:string;decidedBy?:string;receipt?:{state:string;exitCode?:number;output?:string;error?:string;after?:{state:string;health:string|null}};receiptError?:string}[]}

// ---------------------------------------------------------------- payables and receivables (FIN-AP-01..04, AP-06, FIN-REV-04..06)
export type SubledgerSide = "payable" | "receivable";
export interface OpenItemView {
  itemId: string; journalId: string; accountId: string; partyId: string; partyName: string | null; side: SubledgerSide; date: string; dueDate: string; voucherType: string;
  narration: string; docNo: string | null; currency: string; amount: string; open: string; inrAmount: string; inrOpen: string; status: "open" | "partly_settled" | "settled";
  daysOverdue: number; bucket: string; disputed: string; reserved: string; held: boolean; msme: boolean; remindersFrozen: boolean; tax: { accountId: string; name: string; amount: string }[];
}
export interface AgeingRowView { partyId: string; buckets: Record<string, string>; total: string; overdue: string; disputed: string; held: string; unapplied: string }
export interface PartyLedgerView {
  partyName: string; from: string; to: string; currency: string; opening: string; debits: string; credits: string; closing: string;
  count: number; offset: number; previous: number | null; next: number | null;
  rows: { journalId: string; lineNo: number; date: string; narration: string; docNo: string | null; voucherType: string;
    accountId: string; accountName: string; debit: string; credit: string; balance: string }[];
}
export interface SubledgerView {
  side: SubledgerSide; asOf: string; items: OpenItemView[];
  unapplied: { partyId: string; partyName: string | null; currency: string; amount: string; inr: string; journals: string[]; held: boolean }[];
  ageing: { rows: AgeingRowView[]; totals: AgeingRowView };
  possibleDuplicates: { a: string; b: string; partyId: string; amount: string; reason: string }[];
  disputes: { caseId: string; itemId: string; partyId: string; amount: string; reason: string; status: string; raisedBy: string; resolution?: string }[];
  notes: { noteId: string; partyId: string; itemId: string | null; kind: string; note: string; on: string; amount: string | null; promisedFor: string | null; by: string }[];
  cases: { caseId: string; partyId: string; kind: string; docNo: string | null; itemId: string | null; statementAmount: string | null; bookAmount: string | null; status: string }[];
  parties: Record<string, string | null>;
}
/** FIN-AP-05: approved → submitted → acknowledged → settled; unknown (no answer: inquire first), rejected, voided. */
export type PaymentBatchStatus = "approved" | "submitted" | "unknown" | "acknowledged" | "settled" | "rejected" | "voided";
export interface PaymentBatchView {
  batchId: string; planId: string; bankGlAccountId: string; payOn: string; total: string; preparedBy: string; approvedBy: string; status: PaymentBatchStatus;
  items: { itemId: string; partyId: string; amount: string; docNo: string | null }[]; exports: { exportNo: number; fileHash: string; by: string; at: string }[];
  submissions: { exportNo: number; fileHash: string; channel: string; submissionRef: string; by: string; at: string }[];
  inquiries: { submissionRef: string; inquiryRef: string; finding: string; bankReference: string | null; note: string; by: string; at: string }[];
  returns: { itemId: string; amount: string; journalId: string; statementTxnId: string; reason: string; by: string; at: string }[];
  bankReference?: string; voidReason?: string; rejectReason?: string; unknownNote?: string; statementTxnIds?: string[]; legacy?: boolean;
}

/** Signed-in calls for the /payables and /receivables pages; the core authorizes each one. */
export const subledgerApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/subledger`;
  return {
    view: (side: SubledgerSide, q: { asOf?: string; party?: string } = {}) => {
      const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
      return call<SubledgerView>(s, "GET", `${b}/${side}${p.size ? `?${p}` : ""}`);
    },
    partyLedger: (side: SubledgerSide, q: { party: string; from: string; to: string; offset: string }) =>
      call<PartyLedgerView>(s, "GET", `${b}/${side}/ledger?${new URLSearchParams(q)}`),
    dispute: (side: SubledgerSide, i: { itemId: string; amount?: string; reason: string }) => call(s, "POST", `${b}/${side}/disputes`, i),
    resolveDispute: (id: string, resolution: string) => call(s, "POST", `${b}/disputes/${encodeURIComponent(id)}/resolve`, { resolution }),
    note: (side: SubledgerSide, i: { partyId: string; itemId?: string | null; kind: string; note: string; amount?: string | null; promisedFor?: string | null }) => call(s, "POST", `${b}/${side}/notes`, i),
    distinct: (side: SubledgerSide, i: { a: string; b: string; reason: string }) => call(s, "POST", `${b}/${side}/duplicates`, i),
    statement: (side: SubledgerSide, i: { partyId: string; asOf: string; statementBalance: string; lines: { docNo: string | null; date: string; amount: string; kind: string }[] }) =>
      call<{ matched: number; differences: number }>(s, "POST", `${b}/${side}/statements`, i),
    resolveCase: (id: string, resolution: string) => call(s, "POST", `${b}/cases/${encodeURIComponent(id)}/resolve`, { resolution }),
    batches: () => call<PaymentBatchView[]>(s, "GET", `${b}/batches`),
    exportBatch: (id: string) => call<{ batchId: string; exportNo: number; reExport: boolean; fileHash: string; file: string; filename: string }>(s, "POST", `${b}/batches/${encodeURIComponent(id)}/export`, {}),
    voidBatch: (id: string, reason: string) => call(s, "POST", `${b}/batches/${encodeURIComponent(id)}/void`, { reason }),
    submitBatch: (id: string, i: { channel: "bank_portal" | "host_to_host" | "api"; submissionRef: string }) => call<PaymentBatchView>(s, "POST", `${b}/batches/${encodeURIComponent(id)}/submit`, i),
    unknownBatch: (id: string, note: string) => call<PaymentBatchView>(s, "POST", `${b}/batches/${encodeURIComponent(id)}/unknown`, { note }),
    inquireBatch: (id: string, i: { inquiryRef: string; finding: "received" | "not_received" | "rejected"; bankReference?: string | null; note: string }) =>
      call<PaymentBatchView>(s, "POST", `${b}/batches/${encodeURIComponent(id)}/inquiry`, i),
  };
};

// ---------------------------------------------------------------- tax (FIN-TAX-01..04)
export interface TaxRuleView {
  ruleId: string; version: number; kind: "gst" | "tds"; code: string; title: string; rateBp: number; rateNoPanBp: number | null; thresholdSingle: string | null; thresholdYear: string | null;
  trigger: string; depositDay: number | null; effectiveFrom: string; effectiveTo: string | null; source: string; notes: string | null;
  status: "proposed" | "approved"; preparedBy: string; approvedBy: string | null; approvedAt: string | null;
}
export interface TaxReturnVersionView {
  version: number; supersedes: number | null; contentHash: string; totals: Record<string, string>; preparedBy: string; preparedAt: string; status: string;
  reviewedBy?: string; reviewNote?: string | null; submittedBy?: string; channel?: string; ackNo?: string; ackDate?: string; rejection?: string;
}
export interface TaxReturnView {
  returnId: string; form: "GSTR-1" | "GSTR-3B" | "26Q"; period: string; versions: TaxReturnVersionView[]; latest: TaxReturnVersionView; filed: boolean;
  filedVersion: TaxReturnVersionView | null; status: string; delta: Record<string, string> | null;
}
export interface TaxBookView {
  cases: { caseId: string; kind: string; ref: string; detail: string; status: "open" | "resolved"; resolution?: string; raisedBy: string }[];
  imports: { importId: string; period: string; lines: number; contentHash: string }[];
  decisions: { journalId: string; eligible: boolean; reason: string; by: string }[];
  returns: TaxReturnView[];
}
export interface ItcRowView { status: string; journalId: string | null; date: string; supplierGstin: string | null; docNo: string | null; bookTax: string; returnTax: string | null; detail: string; claimable: string }
export interface ItcReconciliationView {
  period: string; imported: boolean; rows: ItcRowView[]; totals: Record<string, string>;
  bridge: { glMovement: string; invoices: string; reversed: string; reclaimed: string; utilised: string; unexplained: string };
}
export interface TdsRegisterView {
  rows: { period: string; section: string; deducted: string; deposited: string; outstanding: string; dueDate: string; late: boolean }[];
  challans: { challanId: string; period: string; bsr: string; challanNo: string; depositedOn: string; amount: string; journalId: string }[];
}

/** Signed-in calls for the /tax page; the core authorizes each one. */
export const taxApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/tax`;
  const r = (id: string) => `${b}/returns/${encodeURIComponent(id)}`;
  return {
    rules: () => call<TaxRuleView[]>(s, "GET", "/tax/rules"),
    proposeStarters: () => call<TaxRuleView[]>(s, "POST", "/tax/rules/starters", {}),
    approveRule: (id: string, version: number) => call<TaxRuleView>(s, "POST", `/tax/rules/${encodeURIComponent(id)}/${version}/approve`, {}),
    view: () => call<TaxBookView>(s, "GET", b),
    reconciliation: (period: string) => call<ItcReconciliationView>(s, "GET", `${b}/reconciliation?period=${encodeURIComponent(period)}`),
    tds: () => call<TdsRegisterView>(s, "GET", `${b}/tds`),
    import2b: (period: string, lines: { supplierGstin: string; docNo: string; date: string; taxable: string; tax: string; itcAvailable: boolean }[]) =>
      call<{ importId: string; lines: number }>(s, "POST", `${b}/gstr2b`, { period, lines }),
    eligibility: (journalId: string, eligible: boolean, reason: string) => call(s, "POST", `${b}/eligibility`, { journalId, eligible, reason }),
    prepare: (form: string, period: string) => call<TaxReturnView>(s, "POST", `${b}/returns`, { form, period }),
    review: (id: string, decision: "approved" | "returned", note: string | null) => call<TaxReturnView>(s, "POST", `${r(id)}/review`, { decision, note }),
    submit: (id: string, channel: string) => call<TaxReturnView>(s, "POST", `${r(id)}/submit`, { channel }),
    acknowledge: (id: string, ackNo: string, ackDate: string) => call<TaxReturnView>(s, "POST", `${r(id)}/acknowledge`, { ackNo, ackDate }),
    reject: (id: string, reason: string) => call<TaxReturnView>(s, "POST", `${r(id)}/reject`, { reason }),
    resolveCase: (id: string, resolution: string) => call(s, "POST", `${b}/cases/${encodeURIComponent(id)}/resolve`, { resolution }),
  };
};

// ---------------------------------------------------------------- fixed assets (FIN-FA-01/02)
export interface AssetRowView {
  assetId: string; name: string; assetClass: string; parentId: string | null; custodian: string | null; location: string | null; capexRef: string | null; costAccount: string;
  status: "cwip" | "in_use" | "partly_disposed" | "fully_depreciated" | "disposed"; availableOn: string | null; evidence: string | null; method: "slm" | "wdv"; lifeMonths: number;
  residual: string; heldBp: number; cwip: string; cost: string; accDep: string; accImp: string; carrying: string; lastDepreciated: string | null; nextMonth: string | null; nextCharge: string;
  transfers: number; disposals: number; estimates: number;
}
export interface AssetRegisterView {
  asOf: string; rows: AssetRowView[]; totals: Record<"cwip" | "cost" | "accDep" | "accImp" | "carrying", string>;
  tie: { category: string; register: string; unallocated: string; gl: string; difference: string }[];
}
export type AssetMovementLine = Record<"opening" | "additions" | "capitalised" | "charge" | "reversals" | "disposals" | "closing", string> & { ties: boolean };
export interface AssetMovementView { from: string; to: string; cwip: AssetMovementLine; cost: AssetMovementLine; accDep: AssetMovementLine; accImp: AssetMovementLine; carrying: { opening: string; closing: string } }

export interface TaxBlockYearView {
  blockId: string; name: string; rateBp: number; additionalRateBp: number | null; source: string | null; opening: string; additionsFull: string; additionsHalf: string; deductions: string;
  depreciation: string; additional: string; additionalCarriedIn: string; additionalCarried: string; closing: string; shortTermGain: string; shortTermLoss: string; ceased: boolean;
  assets: { assetId: string; name: string; putToUse: string | null; additions: string; half: boolean; deductions: string; eligible: boolean }[]; problems: string[];
}
/** FIN-FA-03: the Income-tax block schedule of a tax year. */
export interface TaxScheduleView {
  year: number; label: string; from: string; to: string; closed: boolean; previousClosed: boolean; blocks: TaxBlockYearView[];
  unassigned: { assetId: string; name: string; assetClass: string; putToUse: string }[]; closedYears: number[];
  totals: Record<"opening" | "additionsFull" | "additionsHalf" | "deductions" | "depreciation" | "additional" | "closing" | "shortTermGain" | "shortTermLoss", string>;
}

/** Signed-in calls for the /assets page; the core authorizes each one. */
export const assetsApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/assets`;
  return {
    view: (asOf: string) => call<AssetRegisterView>(s, "GET", `${b}?asOf=${encodeURIComponent(asOf)}`),
    movement: (from: string, to: string) => call<AssetMovementView>(s, "GET", `${b}/movement?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    register: (i: Record<string, unknown>) => call<AssetRowView>(s, "POST", b, i),
    transfer: (id: string, i: { on: string; custodian: string | null; location: string | null; reason: string }) => call(s, "POST", `${b}/${encodeURIComponent(id)}/transfer`, i),
    tax: (year: number) => call<TaxScheduleView>(s, "GET", `${b}/tax?year=${year}`),
    assignBlock: (id: string, i: { blockId: string; taxCost: string | null; additionalEligible: boolean; reason: string }) => call(s, "POST", `${b}/${encodeURIComponent(id)}/tax-block`, i),
  };
};

// ---------------------------------------------------------------- cash position and forecast (FIN-CASH-04/05)
export interface CashAccountView {
  glAccountId: string; name: string; ledger: string; bankAccountId: string | null; bankBalance: string | null; bankAsOf: string | null; ageDays: number | null; stale: boolean; staleDays: number | null;
  outstandingPayments: string; depositsInTransit: string; internalTransfersInTransit: string; restricted: string; approvedOutflows: string; usable: string | null; problems: string[];
}
export interface CashPositionView {
  asOf: string; accounts: CashAccountView[]; complete: boolean; stale: string[]; unknown: string[];
  facilities: { facilityId: string; lender: string; limit: string; loanAccountId: string; committed: boolean; expiresOn: string | null; drawn: string; undrawn: string; counts: boolean }[];
  restrictions: { restrictionId: string; glAccountId: string; amount: string; reason: string; from: string; until: string | null }[];
  totals: Record<"ledger" | "bank" | "outstandingPayments" | "depositsInTransit" | "internalTransfersInTransit" | "restricted" | "approvedOutflows" | "usableCash" | "undrawnFacilities" | "usableLiquidity", string>;
}
export interface CashForecastView {
  asOf: string; opening: string; minimumCash: string; ties: boolean; positionComplete: boolean; staleAccounts: string[];
  weeks: { week: number; from: string; to: string; opening: string; receipts: string; disbursements: string; closing: string; belowMinimum: boolean }[];
  lines: { source: string; ref: string; description: string; date: string; week: number; direction: "in" | "out"; amount: string; probabilityBp: number; expected: string; owner: string; confidence: string; assumption: string | null }[];
  lowest: { week: number; from: string; closing: string }; shortfall: { week: number; from: string; closing: string; gap: string } | null;
  settledOverrides: { itemId: string; ref: string | null; description: string }[]; pastManualItems: { itemId: string; date: string; description: string }[];
  items: { itemId: string; kind: string; ref: string | null; direction: string | null; amount: string | null; date: string; probabilityBp: number; owner: string; confidence: string; description: string; recurrence: string; until: string | null; realised: { journalId: string } | null; removed: string | null }[];
}

/** A recurring receipt or payment seen in repeated confirmed payment messages, awaiting a person's decision. */
export interface RecurringProposalView {
  proposalId: string; bookId: string; recurrence: "weekly" | "monthly"; direction: "in" | "out"; amount: string; cashAccount: string; counterAccount: string;
  partyId: string | null; payee: string; nextDate: string; day: number | "last" | null; occurrences: number; firstDate: string; lastDate: string;
  confidence: "high" | "medium"; evidence: { journalId: string; txnDate: string; channel: "sms" | "notification" | "email" }[]; description: string;
}

/** Signed-in calls for the /cash page; the core authorizes each one. */
export interface QuantumTotals { msme: string; itc: string; other: string; total: string }
export interface PaymentRunView {
  bankAccount: string; payOn: string; dueBy: string; cash: string; budget: string; proven: boolean; due: string; usual: QuantumTotals; best: QuantumTotals; problems: string[];
  bills: { itemId: string; supplier: string; docNo: string | null; due: string; amount: string; msme: boolean; itc: boolean; usual: boolean; best: boolean }[];
  excluded: { itemId: string; supplier: string; docNo: string; amount: string; why: string }[];
}
export const quantumApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => ({
  paymentRun: (q: { bankAccount?: string; payOn?: string; limit?: string }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    return call<PaymentRunView>(s, "GET", `/books/${encodeURIComponent(book)}/quantum/payment-run${p.size ? `?${p}` : ""}`);
  },
});

export const cashApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/cash`;
  return {
    position: (asOf: string) => call<CashPositionView>(s, "GET", `${b}/position?asOf=${encodeURIComponent(asOf)}`),
    forecast: (asOf: string) => call<CashForecastView>(s, "GET", `${b}/forecast?asOf=${encodeURIComponent(asOf)}`),
    restrict: (i: { glAccountId: string; amount: string; reason: string; from: string; until: string | null }) => call(s, "POST", `${b}/restrictions`, i),
    release: (id: string, on: string, reason: string) => call(s, "POST", `${b}/restrictions/${encodeURIComponent(id)}/release`, { on, reason }),
    facility: (i: { lender: string; limit: string; loanAccountId: string; committed: boolean; expiresOn: string | null }) => call(s, "POST", `${b}/facilities`, i),
    policy: (minimumCash: string, horizonWeeks: number) => call(s, "POST", `${b}/policy`, { minimumCash, horizonWeeks }),
    item: (i: Record<string, unknown>) => call(s, "POST", `${b}/forecast/items`, i),
    realise: (id: string, journalId: string) => call(s, "POST", `${b}/forecast/items/${encodeURIComponent(id)}/realise`, { journalId }),
    remove: (id: string, reason: string) => call(s, "POST", `${b}/forecast/items/${encodeURIComponent(id)}/remove`, { reason }),
    proposals: (asOf: string) => call<{ asOf: string; proposals: RecurringProposalView[] }>(s, "GET", `${b}/forecast/recurring-proposals?asOf=${encodeURIComponent(asOf)}`),
    acceptProposal: (id: string, i: { owner?: string; until?: string | null; probabilityPercent?: number }) =>
      call(s, "POST", `${b}/forecast/recurring-proposals/${encodeURIComponent(id)}/accept`, i),
    dismissProposal: (id: string, reason: string) => call(s, "POST", `${b}/forecast/recurring-proposals/${encodeURIComponent(id)}/dismiss`, { reason }),
  };
};

// ---------------------------------------------------------------- budgets, allocation, management pack (FIN-PLAN-01..03, FIN-COST-01, FIN-RPT-03)
export interface PlanVersionView {
  versionId: string; kind: "budget" | "forecast" | "scenario"; name: string; fiscalYearFrom: string; fiscalYearTo: string; basis: string; cash: boolean; control: string; dimension: string | null;
  revises: string | null; asOf: string | null; assumptions: string | null; status: string; preparedBy: string; decidedBy: string | null; note: string | null; total: string;
  lines?: { accountId: string; segment: string | null; month: string; amount: string; driver: string | null; owner: string }[]; current?: boolean; superseded?: boolean;
}
export interface BudgetRowView { accountId: string; segment: string | null; owner: string | null; baseline: string; budget: string; forecast: string | null; actual: string; committed: string; reserved: string; available: string; overspent: boolean; income: boolean }
export interface SpendRequestView { requestId: string; versionId: string; accountId: string; segment: string | null; amount: string; date: string; description: string; partyId: string | null; availableBefore: string;
  overBudget: boolean; authority: "within" | "override" | "emergency"; overrideReason: string | null; ratifyBy: string | null; status: string; by: string; decidedBy: string | null; note: string | null;
  ratified: { by: string; note: string } | null; closedReason: string | null; overdueRatification: boolean }
export interface BudgetsView {
  today: string; budget: PlanVersionView | null; forecast: PlanVersionView | null; baseline: PlanVersionView | null; rows: BudgetRowView[]; versions: PlanVersionView[];
  transfers: { transferId: string; versionId: string; fromAccountId: string; fromSegment: string | null; toAccountId: string; toSegment: string | null; amount: string; reason: string; status: string; by: string; decidedBy: string | null }[];
  requests: SpendRequestView[]; escalations: { requestId: string; description: string; amount: string; ratifyBy: string; by: string }[];
}
export interface AllocationView {
  rules: { ruleId: string; name: string; sequence: number; dimension: string; source: string; accounts: string[]; drivers: { segment: string; quantity: string }[]; basis: string; active: boolean }[];
  runs: { runId: string; dimension: string; from: string; to: string; ledgerSeq: number; status: "ready" | "held"; held: string[]; by: string; decision: { approved: boolean; by: string; note: string } | null;
    results: { ruleId: string; name: string; source: string; pool: string; driverTotal: string; allocations: { segment: string; amount: string; quantity: string }[] }[] }[];
}
export interface ProfitabilityView {
  dimension: string; from: string; to: string; run: { runId: string; approvedBy: string } | null; basis: string; profit: string; contribution: string; fullyAllocated: string; ties: boolean;
  rows: { segment: string; income: string; directCost: string; contribution: string; allocatedIn: string; allocatedOut: string; fullyAllocated: string }[];
}
export interface PackFigure { label: string; amount: string | null; nature: "actual" | "budget" | "committed" | "forecast" | "hypothetical"; source: string; href: string | null; note?: string; kind?: string }
export interface ManagementPackView {
  from: string; to: string; prior: { from: string; to: string }; ledgerSeq: number; budget: { name: string } | null; forecast: { name: string } | null;
  results: { figures: PackFigure[]; rows: { accountId: string; name: string; nature: string; actual: string; budget: string | null; variance: string | null; adverse: boolean | null; prior: string; forecast: string | null; href: string }[] };
  cash: { figures: PackFigure[]; stale: string[]; complete: boolean; shortfall: PackFigure | null };
  overdue: { figures: PackFigure[]; receivables: { itemId: string; party: string; docNo: string | null; dueDate: string; daysOverdue: number; open: string }[]; payables: { itemId: string; party: string; docNo: string | null; dueDate: string; daysOverdue: number; open: string }[] };
  workingCapital: { figures: PackFigure[]; currentRatio: string | null; currentRatioNote: string | null };
  debt: { facilities: { lender: string; limit: string; drawn: string; undrawn: string; committed: boolean; expiresOn: string | null }[];
    covenants: { covenantId: string; name: string; lender: string; metricId: string; comparator: "gte" | "lte"; threshold: string; value: string | null; status: "met" | "breached" | "unavailable"; reason: string | null }[] };
  capex: PackFigure[]; risks: PackFigure[]; scenarios: PackFigure[];
  actions: { actionId: string; title: string; owner: string; due: string; status: string; ref: string | null; note: string | null; overdue: boolean }[];
  natures: Record<string, string>;
}
/** One version as a table: a row per account, a column per month, a whole year of actuals beside it. */
export interface BudgetTable {
  version: { versionId: string; kind: "budget" | "forecast" | "scenario"; name: string; fiscalYearFrom: string; fiscalYearTo: string; status: string; preparedBy: string;
    submittedBy: string | null; decidedBy: string | null; note: string | null; assumptions: string | null; control: string; basis: string; total: string; revises: string | null };
  months: string[]; reference: { from: string; to: string; months: string[] };
  rows: { accountId: string; segment: string | null; name: string; nature: string; owner: string | null; driver: string | null; plan: string[]; reference: string[];
    planTotal: string; referenceTotal: string; planned: boolean }[];
  totals: Record<"income" | "expense" | "capital" | "net" | "referenceIncome" | "referenceExpense" | "referenceNet", string[]>
    & Record<"incomeTotal" | "expenseTotal" | "capitalTotal" | "netTotal" | "referenceIncomeTotal" | "referenceExpenseTotal" | "referenceNetTotal", string>;
  monthsPlanned: number;
}
/** Signed-in calls for /budgets, /allocations and /reports/management-pack; the core authorizes each one. */
export const planningApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}`, id = encodeURIComponent;
  return {
    view: (on: string) => call<BudgetsView>(s, "GET", `${b}/budgets?on=${id(on)}`),
    version: (v: string) => call<BudgetTable>(s, "GET", `${b}/budgets/versions/${id(v)}`),
    createVersion: (i: Record<string, unknown>) => call<PlanVersionView>(s, "POST", `${b}/budgets/versions`, i),
    setLines: (v: string, lines: unknown[]) => call(s, "POST", `${b}/budgets/versions/${id(v)}/lines`, { lines }),
    submit: (v: string) => call(s, "POST", `${b}/budgets/versions/${id(v)}/submit`, {}),
    withdraw: (v: string, reason: string) => call(s, "POST", `${b}/budgets/versions/${id(v)}/withdraw`, { reason }),
    decide: (v: string, approved: boolean, note: string) => call(s, "POST", `${b}/budgets/versions/${id(v)}/decide`, { approved, note }),
    transfer: (i: Record<string, unknown>) => call(s, "POST", `${b}/budgets/transfers`, i),
    decideTransfer: (t: string, approved: boolean, note: string) => call(s, "POST", `${b}/budgets/transfers/${id(t)}/decide`, { approved, note }),
    request: (i: Record<string, unknown>) => call<SpendRequestView>(s, "POST", `${b}/budgets/requests`, i),
    decideRequest: (r: string, approved: boolean, note: string) => call(s, "POST", `${b}/budgets/requests/${id(r)}/decide`, { approved, note }),
    ratify: (r: string, note: string) => call(s, "POST", `${b}/budgets/requests/${id(r)}/ratify`, { note }),
    close: (r: string, reason: string) => call(s, "POST", `${b}/budgets/requests/${id(r)}/close`, { reason }),
    allocations: () => call<AllocationView>(s, "GET", `${b}/allocations`),
    rule: (i: Record<string, unknown>) => call(s, "POST", `${b}/allocations/rules`, i),
    prepareRun: (dimension: string, from: string, to: string) => call(s, "POST", `${b}/allocations/runs`, { dimension, from, to }),
    decideRun: (r: string, approved: boolean, note: string) => call(s, "POST", `${b}/allocations/runs/${id(r)}/decide`, { approved, note }),
    profitability: (dimension: string, from: string, to: string) => call<ProfitabilityView>(s, "GET", `${b}/profitability?dimension=${id(dimension)}&from=${id(from)}&to=${id(to)}`),
    covenant: (i: Record<string, unknown>) => call(s, "POST", `${b}/covenants`, i),
    action: (i: Record<string, unknown>) => call(s, "POST", `${b}/management-actions`, i),
    pack: (from: string, to: string) => call<ManagementPackView>(s, "GET", `${b}/management-pack?from=${id(from)}&to=${id(to)}`),
    // FIN-PLAN-04, FIN-COST-02
    analysis: () => call<AnalysisView>(s, "GET", `${b}/analysis`),
    buildForecast: (i: Record<string, unknown>) => call<{ versionId: string }>(s, "POST", `${b}/forecasts/build`, i),
    rebuild: (v: string) => call<RebuildView>(s, "GET", `${b}/forecasts/${id(v)}/rebuild`),
    accuracy: (asOf: string) => call<AccuracyView>(s, "GET", `${b}/forecasts/accuracy?asOf=${id(asOf)}`),
    exclusion: (i: Record<string, unknown>) => call(s, "POST", `${b}/forecasts/exclusions`, i),
    bridgeModel: (i: Record<string, unknown>) => call<{ modelId: string }>(s, "POST", `${b}/bridges/models`, i),
    decideBridgeModel: (m: string, approved: boolean, note: string) => call(s, "POST", `${b}/bridges/models/${id(m)}/decide`, { approved, note }),
    runBridge: (i: Record<string, unknown>) => call<BridgeRunView>(s, "POST", `${b}/bridges/runs`, i),
    explain: (r: string, i: Record<string, unknown>) => call<BridgeRunView>(s, "POST", `${b}/bridges/runs/${id(r)}/explain`, i),
  };
};
export type BridgeComponent = "volume" | "mix" | "price" | "rate" | "efficiency" | "other";
export interface BridgeRunView { runId: string; modelId: string; model: string; versionId: string; version: string; from: string; to: string; ledgerSeq: number; by: string;
  lines: { lineId: string; label: string; kind: "revenue" | "cost"; budget: string; actual: string; variance: string; components: Record<BridgeComponent, string>; effect: Record<BridgeComponent, string>; notes: string[] }[];
  unmapped: { accountId: string; name: string; nature: string; budget: string; actual: string }[];
  totals: { components: Record<BridgeComponent, string>; unmapped: string; budgetProfit: string; actualProfit: string; total: string; ties: boolean };
  narrative: { component: string; effect: string; direction: string; text: string; supported: { text: string; evidence: string | null; by: string }[]; hypotheses: { text: string; by: string }[]; unexplained: boolean }[] }
export interface AnalysisView {
  models: { modelId: string; name: string; status: string; preparedBy: string; decidedBy: string | null; lines: { lineId: string; label: string; kind: string; accounts: string[]; family: string | null; unit: string | null; inputUnit: string | null }[] }[];
  runs: BridgeRunView[]; versions: { versionId: string; kind: string; name: string; status: string }[];
  forecasts: { versionId: string; name: string; status?: string; asOf: string; ledgerSeq: number; snapshotHash: string; linesHash: string; actual: string; driver: string; overlay: string; by: string;
    drivers: { accountId: string; method: string; lookbackMonths: number; growthPct: string; owner: string }[]; overlays: { accountId: string; month: string; amount: string; reason: string; owner: string }[] }[];
  exclusions: { exclusionId: string; accountId: string; month: string | null; reason: string; active: boolean; by: string }[] }
export interface RebuildView { versionId: string; asOf: string; ledgerSeq: number; reproduced: boolean; snapshotMatchesLedger: boolean; laterPostingsDatedBefore: boolean; changedSince: { accountId: string; month: string; amount: string }[] }
export interface AccuracyView { evaluateAsOf: string; horizons: { horizon: number; lines: number; inPercentage: number; absoluteError: string; wapeBp: number | null; biasBp: number | null; driverOnlyWapeBp: number | null }[];
  disclosed: { versionId: string; accountId: string | null; month: string; reason: string }[]; forecasts: { versionId: string; name: string; asOf: string }[] }

// ---------------------------------------------------------------- stock (FIN-INV-01..03)
export interface StockItemRow { itemId: string; name: string; unit: string; method: "fifo" | "wavg"; qty: string; value: string; heldForOthers: string; byLocation: Record<string, string>;
  byBatch: Record<string, string>; unitCost: string | null; provision: string; carrying: string; ledger: string; differs: boolean }
export interface StockView {
  asOf: string; items: StockItemRow[]; totals: { value: string; ledger: string; untagged: string; provision: string }; ties: boolean; needsRevaluation: string[];
  locations: { locationId: string; name: string; active: boolean }[];
  counts: { countId: string; itemId: string; location: string; batch: string | null; date: string; countedQty: string; systemQty: string; variance: string; evidence: string; by: string; posted: { moveId: string | null; by: string } | null }[];
  writeDowns: { writeDownId: string; itemId: string; date: string; cost: string; nrv: string; provision: string; change: string; reason: string; by: string }[];
  revaluations: { runId: string; date: string; journalId: string; moves: unknown[]; by: string }[];
  moves: { moveId: string; itemId: string; kind: string; qty: string; location: string; toLocation: string | null; batch: string | null; owned: boolean; value: string | null; date: string; reference: string | null; journalId: string | null; by: string }[];
  boms?: { bomId: string; version: number; versions: number; outputItemId: string; outputName: string; outputQty: string; effectiveFrom: string; conversionCost: string; active: boolean; note: string | null;
    components: { itemId: string; name: string; qty: string }[]; byProducts: { itemId: string; name: string; qty: string; nrvPerUnit: string }[] }[];
  productions?: { runId: string; bomId: string; version: number; outputItemId: string; outputName: string; qty: string; location: string; date: string; materials: string; conversion: string; byProducts: string; value: string;
    reference: string | null; journalId: string | null; by: string; components: { itemId: string; name: string; standard: string; actual: string; variance: string; cost: string }[] }[];
}
export interface StockMovementView { from: string; to: string; items: { itemId: string; name: string; unit: string; method: string; opening: { qty: string; value: string }; closing: { qty: string; value: string }; ties: boolean; movements: Record<string, { qty: string; value: string }> }[] }
/** Signed-in calls for the /stock page; the core authorizes each one. */
export const stockApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/stock`;
  return {
    view: (asOf: string) => call<StockView>(s, "GET", `${b}?asOf=${encodeURIComponent(asOf)}`),
    movement: (from: string, to: string) => call<StockMovementView>(s, "GET", `${b}/movement?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    item: (i: Record<string, unknown>) => call(s, "POST", `${b}/items`, i),
    location: (i: Record<string, unknown>) => call(s, "POST", `${b}/locations`, i),
    transfer: (i: Record<string, unknown>) => call(s, "POST", `${b}/transfers`, i),
    count: (i: Record<string, unknown>) => call<{ countId: string }>(s, "POST", `${b}/counts`, i),
    bom: (i: Record<string, unknown>) => call(s, "POST", `${b}/boms`, i),
  };
};

export interface FundRow { fundId: string; name: string; kind: string; purpose: string | null; donor: string | null; opening: string; broughtIn: string; income: string; expenditure: string; corpus: string; transfers: string; closing: string; deferred: string; ties: boolean }
export interface FundsView {
  from: string; to: string; funds: FundRow[]; ties: boolean;
  totals: { unrestricted: string; restricted: string; endowment: string; all: string; deferred: string };
  breaches: { fundId: string; kind: string; detail: string; journalId?: string }[];
  register: { fundId: string; name: string; kind: string; purpose: string | null; donor: string | null; startDate: string; endDate: string | null; closedOn: string | null; allowedBanks: string[] }[];
  receipts: { receiptId: string; number: string; fiscalYear: string; journalId: string; donorName: string; pan: string | null; amount: string; mode: string; fundId: string | null; date: string; section80G: boolean; note: string | null; by: string; cancelled: { reason: string; by: string } | null }[];
  movements: { movementId: string; kind: "transfer" | "grant"; journalId: string; fromFund: string; toFund: string; amount: string; date: string; reason: string; evidence: string | null; principalReleased: boolean; by: string }[];
}
/** Signed-in calls for the /funds page; the core authorizes each one. */
export const fundsApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/funds`;
  return {
    view: (from: string, to: string) => call<FundsView>(s, "GET", `${b}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    setFund: (f: Record<string, unknown>) => call(s, "POST", b, f),
    receipt: (r: Record<string, unknown>) => call<{ receiptId: string; number: string; note: string | null }>(s, "POST", `${b}/receipts`, r),
    cancel: (receiptId: string, reason: string) => call(s, "POST", `${b}/receipts/${encodeURIComponent(receiptId)}/cancel`, { reason }),
  };
};

export interface LoanInstalment { due: string; opening: string; principal: string; interest: string; payment: string; closing: string; rate: string }
export interface LoanCovenant { covenantId: string; name: string; metric: string; comparator: "gte" | "lte"; threshold: string; everyMonths: number; firstTest: string; cureDays: number; owner: string; definition: string | null }
export interface LoanRollForward { opening: string; drawdowns: string; repayments: string; closing: string; ties: boolean; interestAccrued: string; feesAmortised: string; interestPaid: string;
  interestOutstanding: string; current: string; nonCurrent: string; unamortisedFees: string }
export interface LoanRow { loanId: string; lender: string; partyId: string | null; kind: "term_loan" | "working_capital"; reference: string | null; sanctionDate: string; maturityDate: string; limit: string;
  rate: { type: string; annual: string; benchmark: string | null; spread: string | null }; dayCount: string; repayment: { method: string; instalments: number; everyMonths: number; firstDue: string };
  security: string | null; covenants: LoanCovenant[]; closedOn: string | null; resets: { from: string; annual: string; reason: string }[]; rateNow: string; rollForward: LoanRollForward;
  schedule: LoanInstalment[]; scheduleCount: number; dueWithinYear: string; lastAccrual: string | null; undrawn: string | null; testsDue: { covenantId: string; name: string; testDate: string }[];
  tests: { testId: string; covenantId: string; testDate: string; value: string | null; threshold: string; comparator: string; met: boolean | null; headroom: string | null; detail: string }[] }
export interface LoanAction { actionId: string; loanId: string; covenantId: string; testDate: string; owner: string; due: string; status: "open" | "cured" | "waived"; note: string; overdue: boolean }
export interface LoansView { from: string; to: string; loans: LoanRow[]; actions: LoanAction[]; metrics: Record<string, string>;
  totals: { opening: string; drawdowns: string; repayments: string; closing: string; interestAccrued: string; interestPaid: string; current: string; nonCurrent: string } }
/** FIN-CASH-06: borrowings, their roll-forward, schedules and covenants. */
export const loansApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/loans`;
  return {
    view: (from: string, to: string) => call<LoansView>(s, "GET", `${b}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    setLoan: (l: Record<string, unknown>) => call<{ loanId: string }>(s, "POST", b, l),
    resetRate: (loanId: string, r: { from: string; annual: string; reason: string }) => call(s, "POST", `${b}/${encodeURIComponent(loanId)}/rate`, r),
    resolve: (actionId: string, status: "cured" | "waived", note: string) => call(s, "POST", `${b}/actions/${encodeURIComponent(actionId)}`, { status, note }),
  };
};

export interface InvestmentRow { instrumentId: string; name: string; isin: string | null; kind: string; classification: string; term: "non_current" | "current"; holder: string | null;
  custodian: string | null; account: string | null; priceSource: string | null; maxPriceAgeDays: number; closedOn: string | null; quantity: string; cost: string; fairValueAdjustment: string;
  carrying: string; oci: string; price: { price: string; date: string; source: string; at: string; stale: boolean } | null; marketValue: string | null; unrealised: string | null;
  lots: { lotId: string; date: string; quantity: string; remaining: string; cost: string; remainingCost: string }[];
  period: { purchases: string; proceeds: string; costSold: string; realised: string; dividends: string; interest: string; fairValueProfitOrLoss: string; fairValueOci: string };
  ties: boolean; prices: { priceId: string; date: string; price: string; source: string; at: string; by: string }[] }
export interface CustodianRecon { reconId: string; custodian: string; asOf: string; matched: boolean; by: string;
  lines: { instrumentId: string | null; isin: string | null; name: string; bookQuantity: string; custodianQuantity: string; bookValue: string; custodianValue: string | null; quantityDiff: string; valueDiff: string | null }[] }
export interface InvestmentsView { from: string; to: string; instruments: InvestmentRow[]; recons: CustodianRecon[]; stale: { instrumentId: string; name: string; priceDate: string | null }[];
  totals: { cost: string; carrying: string; market: string; realised: string; dividends: string; interest: string; fairValueProfitOrLoss: string; fairValueOci: string; nonCurrent: string; current: string } }
/** FIN-INS-01: instruments, lots, prices, income, fair value and custodian reconciliations. */
export const investmentsApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/investments`;
  return {
    view: (from: string, to: string) => call<InvestmentsView>(s, "GET", `${b}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    setInstrument: (i: Record<string, unknown>) => call<{ instrumentId: string }>(s, "POST", b, i),
    prices: (prices: { instrumentId: string; date: string; price: string; source: string }[]) => call<{ recorded: number; at: string }>(s, "POST", `${b}/prices`, { prices }),
    reconcile: (r: { custodian: string; asOf: string; holdings: { isin?: string | null; instrumentId?: string | null; name?: string; quantity: string; value?: string | null }[] }) =>
      call<CustodianRecon>(s, "POST", `${b}/reconcile`, r),
  };
};

export interface PurchaseLine { lineNo: number; itemId: string | null; description: string; account: string | null; location: string | null; qty: string; unit: string; price: string; taxRateBp: number;
  varianceAccount: string | null; ordered: string; cancelled: string; received: string; accepted: string; rejected: string; returned: string; billed: string; held: string; notReceived: string;
  unbilled: string; grni: string; grniExplained: boolean }
export interface PurchaseOrder { poId: string; number: string; partyId: string; date: string; currency: string; creditDays: number; freight: string; status: "draft" | "approved" | "rejected";
  preparedBy: string; decidedBy: string | null; tolerance: { basis: "unit" | "line"; priceBp: number; priceAbs: string; overReceiptBp: number }; lines: PurchaseLine[]; grni: string; grniExplained: boolean;
  receipts: { receiptId: string; date: string; receiver: string; evidence: string; by: string; overReceipt: string | null; lines: { lineNo: number; received: string; accepted: string; rejected: string; value: string }[] }[];
  invoices: { invoiceId: string; number: string; date: string; due: string; journalId: string | null; freight: string; freightHeld: boolean; approval: string | null; by: string;
    lines: { lineNo: number; qty: string; price: string; tax: string; status: "matched" | "held" | "approved"; variance: string; reasons: string[] }[]; released: { reason: string } | null }[];
  returns: { returnId: string; lineNo: number; date: string; qty: string; fromUnbilled: string; fromBilled: string; reason: string; debitNote: { amount: string } | null; creditNote: { number: string; date: string; amount: string } | null }[] }
export interface PurchasingView { orders: PurchaseOrder[]; grni: string;
  held: { poId: string; number: string; invoiceId: string; invoice: string; freight: string; lines: { lineNo: number; qty: string; price: string; reasons: string[] }[] }[];
  creditNotesDue: { poId: string; number: string; returnId: string; amount: string; date: string }[] }
/** FIN-PRC-02/04/05: purchase orders, receipts, three-way matched invoices, held portions and returns. */
export const purchasingApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/purchasing`;
  return {
    view: () => call<PurchasingView>(s, "GET", b),
    setOrder: (o: Record<string, unknown>) => call<{ poId: string; number: string }>(s, "POST", `${b}/orders`, o),
    decide: (poId: string, approved: boolean, note: string) => call<{ number: string; status: string }>(s, "POST", `${b}/orders/${encodeURIComponent(poId)}/decide`, { approved, note }),
    cancel: (poId: string, c: { lineNo: number; qty: string; reason: string }) => call(s, "POST", `${b}/orders/${encodeURIComponent(poId)}/cancel`, c),
    creditNote: (returnId: string, c: { number: string; date: string; amount: string }) => call(s, "POST", `${b}/returns/${encodeURIComponent(returnId)}/credit`, c),
  };
};

// ---------------------------------------------------------------- sales (FIN-REV-03)
export interface SalesTaxAmounts { taxable: string; cgst: string; sgst: string; igst: string }
export interface SalesSettings { gstin: string | null; stateCode: string; legalName: string; invoicePrefix: string; creditNotePrefix: string; einvoice: boolean; receivableAccount: string; revenueAccount: string; roundOff: boolean; hsnDigits: 4 | 6 }
export interface SalesInvoiceRow extends SalesTaxAmounts { invoiceId: string; number: string; seq: number; date: string; dueDate: string; partyId: string; customerName: string; customerGstin: string | null;
  placeOfSupply: string; supplyType: string; interState: boolean; roundOff: string; total: string; journalId: string; reference: string | null; by: string; open: string;
  status: "open" | "part_settled" | "settled" | "cancelled"; irnStatus: "not_required" | "pending" | "registered" | "cancelled"; cancelled: { reason: string; date: string; by: string } | null; contractId?: string | null;
  irn: { irn: string; ackNo: string; ackDate: string } | null;
  lines: (SalesTaxAmounts & { lineNo: number; itemId: string | null; description: string; hsn: string; qty: string; unit: string; price: string; discount: string; rateBp: number; location: string | null; cost: string | null })[] }
export interface SalesNoteRow extends SalesTaxAmounts { noteId: string; number: string; date: string; invoiceId: string; invoiceNumber: string; kind: string; reason: string; roundOff: string; total: string; by: string;
  irnStatus: string; lines: (SalesTaxAmounts & { lineNo: number; qty: string; cost: string | null })[] }
type GstSection = SalesTaxAmounts & { count: number };
export interface SalesView { from: string; to: string; settings: SalesSettings | null; invoices: SalesInvoiceRow[]; creditNotes: SalesNoteRow[];
  irnPending: { docId: string; kind: string; number: string; date: string; total: string }[];
  gst: { b2b: GstSection; b2cl: GstSection; b2cs: GstSection; exports: GstSection; sez: GstSection; creditNotes: GstSection; hsn: (SalesTaxAmounts & { hsn: string; rateBp: number; qty: string })[];
    documents: { invoices: { from: string; to: string; total: number; cancelled: number } | null; creditNotes: { from: string; to: string; total: number; cancelled: number } | null };
    outputTax: string; glOutput: string; ties: boolean };
  margin: { itemId: string; name: string; qty: string; revenue: string; cost: string; margin: string; marginBp: number | null }[];
  totals: { invoiced: string; credited: string; open: string } }
/** FIN-REV-01/02: a revenue contract with what each obligation has earned by a date and its position in the books. */
export interface RevenueContractView {
  contractId: string; partyId: string; title: string; reference: string | null; start: string; end: string; total: string; basisNote: string;
  billingTerms: string | null; acceptanceTerms: string | null; by: string; approvedBy: string | null; approvedAt: string | null;
  obligations: { obligationId: string; description: string; price: string; revenueAccount: string; basis: "point_in_time" | "straight_line" | "milestone"; start: string | null; end: string | null;
    milestones: { milestoneId: string; description: string; amount: string }[] }[];
  evidence: { evidenceId: string; obligationId: string; milestoneId: string | null; kind: string; date: string; evidence: string; by: string }[];
  obligationsEarned: { obligationId: string; description: string; basis: string; price: string; earned: string; recognised: string; delta: string; basisText: string; review: string | null }[];
  asOf: string; earned: string; billed: string; recognised: string; liability: string; asset: string; toRecognise: string; status: "awaiting_approval" | "active" | "complete";
}
/** Signed-in calls for the /sales page; the core authorizes each one. */
export const salesApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/sales`;
  return {
    contracts: (asOf: string) => call<RevenueContractView[]>(s, "GET", `${b}/contracts?asOf=${encodeURIComponent(asOf)}`),
    defineContract: (x: Record<string, unknown>) => call<RevenueContractView>(s, "POST", `${b}/contracts`, x),
    approveContract: (id: string, note: string | null) => call(s, "POST", `${b}/contracts/${encodeURIComponent(id)}/approve`, { note }),
    contractEvidence: (id: string, x: { obligationId: string; milestoneId: string | null; kind: string; date: string; evidence: string }) => call(s, "POST", `${b}/contracts/${encodeURIComponent(id)}/evidence`, x),
    view: (from: string, to: string) => call<SalesView>(s, "GET", `${b}?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    settings: (x: Record<string, unknown>) => call<SalesSettings>(s, "PUT", `${b}/settings`, x),
    irn: (docId: string, x: { irn: string; ackNo: string; ackDate: string }) => call(s, "POST", `${b}/documents/${encodeURIComponent(docId)}/irn`, x),
  };
};

export interface FxRate { rateId: string; date: string; base: string; quote: string; rate: string; type: "spot" | "average" | "closing"; source: string; approved: boolean;
  by: string; approvedBy: string | null; rejected: string | null; supersededBy: string | null; supersedes?: string | null }
export interface FxPolicy { pivots: string[]; maxAgeDays: number; trustedFeeds: string[] }
export interface FxGap { from: string; to: string; missingSpot: string[]; closingFromSpot: string[]; missingClosing: string[]; missingAverage: string[]; latest: string | null; stale: boolean }
export interface FxBook { bookId: string; functionalCurrency: string; reportingCurrency: string; changes: { from: string; currency: string; previous: string }[] }
/** FIN-FX-01..03: the exchange rates table, its approvals, feeds and gaps, and each book's currencies. */
export const ratesApi = (s: Pick<Session, "tenant" | "principal" | "sid"> & { stepUpAt?: number }) => {
  const q = (o: Record<string, string | undefined>) => { const e = Object.entries(o).filter(([, v]) => v); return e.length ? `?${e.map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join("&")}` : ""; };
  return {
    list: (f: { base?: string; quote?: string; from?: string; to?: string; pending?: boolean } = {}) =>
      call<{ policy: FxPolicy; rates: FxRate[]; total: number; pending: number }>(s, "GET", `/fx/rates${q({ base: f.base, quote: f.quote, from: f.from, to: f.to, pending: f.pending ? "1" : undefined })}`),
    lookup: (from: string, to: string, date: string, type = "spot") => call<{ rate: string | null; rateId?: string; rateType?: string; rateDate?: string; rateSource?: string; path?: string; message?: string }>(s, "GET", `/fx/rates/lookup${q({ from, to, date, type })}`),
    gaps: (from: string, to: string) => call<{ from: string; to: string; pairs: FxGap[] }>(s, "GET", `/fx/gaps${q({ from, to })}`),
    books: () => call<FxBook[]>(s, "GET", "/fx/books"),
    record: (source: string, rates: { date: string; base: string; quote: string; rate: string; type: string }[]) => call<{ recorded: number; skipped: number }>(s, "POST", "/fx/rates", { source, rates }),
    importFile: (format: "ecb" | "csv", text: string, source: string) => call<{ recorded: number; skipped: number; rows: number }>(s, "POST", "/fx/rates/import", { format, text, source }),
    approve: (rateIds: string[]) => call<{ approved: number }>(s, "POST", "/fx/rates/approve", { rateIds }),
    reject: (rateId: string, reason: string) => call(s, "POST", `/fx/rates/${encodeURIComponent(rateId)}/reject`, { reason }),
    policy: (p: FxPolicy) => call(s, "POST", "/fx/policy", p),
    fetchEcb: () => call<{ recorded: number; skipped: number; rows: number; problems: string[] }>(s, "POST", "/fx/feeds/ecb", {}),
    reportingCurrency: (book: string, currency: string, from: string, reason: string) => call(s, "POST", `/books/${encodeURIComponent(book)}/reporting-currency`, { currency, from, reason }),
  };
};

/** Premium Valuation & Risk (AVM-001). All grants, scope and separation of duties are rechecked by the core. */
export type ValuationAccess = import("@kuber/contracts/premium").FeatureAccess & {
  stage: "controlled"; canPrepare: boolean; canRun: boolean; canReview: boolean; canApprove: boolean;
  canReadArchive: boolean; canViewLicence: boolean; principal: string;
  models: import("@kuber/contracts/valuation").ValuationModelCapability[];
};
export const valuationsApi = (s: Pick<Session, "tenant" | "principal" | "sid">, book: string) => {
  const b = `/books/${encodeURIComponent(book)}/valuations`;
  const run = (id: string, runId: string) => `${b}/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`;
  return {
    verify: (id: string, sourceId: string, input: unknown) => call<import("@kuber/contracts/valuation").ValuationSourceVerification>(s, "POST", `${b}/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceId)}/verify`, input),
    execute: (id: string, runId: string) => call<import("@kuber/contracts/valuation").ValuationRunExecution>(s, "POST", `${run(id, runId)}/execute`, {}),
    review: (id: string, runId: string, input: unknown) => call<import("@kuber/contracts/valuation").ValuationRunReview>(s, "POST", `${run(id, runId)}/reviews`, input),
    approve: (id: string, runId: string, input: unknown) => call<import("@kuber/contracts/valuation").ValuationRunApproval>(s, "POST", `${run(id, runId)}/approve`, input),
    report: (id: string, runId: string) => call<import("@kuber/contracts/valuation").ValuationReport>(s, "GET", `${run(id, runId)}/report`),
    access: () => call<ValuationAccess>(s, "GET", `${b}/access`),
    list: () => call<import("@kuber/contracts/valuation").ValuationEngagementRecord[]>(s, "GET", b),
    detail: (id: string) => call<import("@kuber/contracts/valuation").ValuationDetail>(s, "GET", `${b}/${encodeURIComponent(id)}`),
    create: (input: unknown) => call<import("@kuber/contracts/valuation").ValuationEngagementRecord>(s, "POST", `${b}/engagements`, input),
    source: (id: string, input: unknown) => call<import("@kuber/contracts/valuation").ValuationSourceRecord>(s, "POST", `${b}/${encodeURIComponent(id)}/sources`, input),
    prepare: (id: string, input: unknown) => call<import("@kuber/contracts/valuation").ValuationRunRecord>(s, "POST", `${b}/${encodeURIComponent(id)}/runs`, input),
  };
};
