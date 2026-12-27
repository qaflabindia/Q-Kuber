import { createHash } from "node:crypto";

export const WORKSPACE_STATES = [
  "pending",
  "provisioning",
  "ready",
  "upgrade_required",
  "degraded",
  "suspended",
  "failed",
  "retired",
] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

const ALLOWED_TRANSITIONS: Record<WorkspaceState, readonly WorkspaceState[]> = {
  pending: ["provisioning", "failed"],
  provisioning: ["ready", "failed"],
  ready: ["upgrade_required", "degraded", "suspended", "retired"],
  upgrade_required: ["ready", "degraded", "failed"],
  degraded: ["ready", "suspended", "failed", "retired"],
  suspended: ["ready", "retired"],
  failed: ["provisioning", "retired"],
  retired: [],
};

export type Environment = "dev" | "staging" | "production";
export type Region = "india-mumbai" | "india-hyderabad" | "us-east" | "eu-west";

export interface OnboardingRequest {
  requestId: string;
  idempotencyKey: string;
  tenantId: string;
  region: Region;
  environment: Environment;
  templateRevision: string;
  requestedOwner: string;
  requestedAt: string;
}

export interface WorkspaceRecord {
  tenantId: string;
  workspaceId: string;
  databaseName: string;
  volumeName: string;
  credentialSecretRef: string;
  encryptionKeyRef: string;
  region: Region;
  environment: Environment;
  templateRevision: string;
  schemaRevision: string;
  state: WorkspaceState;
  onboardingRequestId: string;
  idempotencyDigest: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceAccess {
  tenantId: string;
  workspaceId: string;
  databaseName: string;
  credentialSecretRef: string;
  expiresAt: string;
}

const OPAQUE_ID = /^[a-z][a-z0-9_-]{2,127}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

function required(value: string, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128) throw new Error(`${field} is required`);
  return value;
}

function opaque(value: string, field: string): string {
  required(value, field);
  if (!OPAQUE_ID.test(value)) throw new Error(`${field} must be an opaque lowercase identifier`);
  return value;
}

function revision(value: string, field: string): string {
  required(value, field);
  if (!REVISION.test(value)) throw new Error(`${field} must be a version/revision identifier`);
  return value;
}

function timestamp(value: string, field: string): string {
  required(value, field);
  if (!ISO.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be an ISO-8601 UTC timestamp`);
  return value;
}

export function validateOnboardingRequest(input: OnboardingRequest): OnboardingRequest {
  opaque(input.requestId, "requestId");
  opaque(input.idempotencyKey, "idempotencyKey");
  opaque(input.tenantId, "tenantId");
  required(input.requestedOwner, "requestedOwner");
  revision(input.templateRevision, "templateRevision");
  timestamp(input.requestedAt, "requestedAt");
  if (!WORKSPACE_STATES.includes("pending")) throw new Error("workspace state contract is invalid");
  if (!["dev", "staging", "production"].includes(input.environment)) throw new Error("unsupported environment");
  if (!["india-mumbai", "india-hyderabad", "us-east", "eu-west"].includes(input.region)) throw new Error("unsupported region");
  return input;
}

/** Stable, non-PII digest used to make onboarding retries idempotent. */
export function onboardingDigest(request: Pick<OnboardingRequest, "tenantId" | "idempotencyKey" | "templateRevision" | "environment" | "region">): string {
  validateOnboardingRequest({ ...request, requestId: "req_placeholder", requestedOwner: "owner_placeholder", requestedAt: "2026-01-01T00:00:00Z" });
  return createHash("sha256").update([
    request.tenantId, request.idempotencyKey, request.templateRevision, request.environment, request.region,
  ].join("\n")).digest("hex");
}

/** Opaque workspace id derived from the idempotency key; retries cannot create a second workspace. */
export function workspaceIdFor(request: Pick<OnboardingRequest, "tenantId" | "idempotencyKey">): string {
  opaque(request.tenantId, "tenantId");
  opaque(request.idempotencyKey, "idempotencyKey");
  return `ws_${createHash("sha256").update(`${request.tenantId}\n${request.idempotencyKey}`).digest("hex").slice(0, 26)}`;
}

function shortWorkspace(workspaceId: string): string {
  opaque(workspaceId, "workspaceId");
  return workspaceId.replace(/^ws_/, "").slice(0, 16);
}

/** Infrastructure names contain no tenant display names or other PII and remain within identifier limits. */
export function infrastructureNames(input: Pick<OnboardingRequest, "environment" | "region"> & { workspaceId: string }): Pick<WorkspaceRecord, "databaseName" | "volumeName" | "credentialSecretRef" | "encryptionKeyRef"> {
  const workspace = shortWorkspace(input.workspaceId);
  const region = input.region.replace(/[^a-z0-9]/g, "-");
  const prefix = `kbr_${input.environment}_${region}_${workspace}`;
  const databaseName = prefix.slice(0, 63);
  return {
    databaseName,
    volumeName: `${prefix}_pgdata`,
    credentialSecretRef: `kbr/${input.environment}/workspace/${input.workspaceId}/database`,
    encryptionKeyRef: `kbr/${input.environment}/workspace/${input.workspaceId}/encryption`,
  };
}

export function provisionRecord(request: OnboardingRequest, now: string, schemaRevision = "unapplied"): WorkspaceRecord {
  validateOnboardingRequest(request);
  timestamp(now, "now");
  revision(schemaRevision, "schemaRevision");
  const workspaceId = workspaceIdFor(request);
  const names = infrastructureNames({ ...request, workspaceId });
  return {
    tenantId: request.tenantId,
    workspaceId,
    ...names,
    region: request.region,
    environment: request.environment,
    templateRevision: request.templateRevision,
    schemaRevision,
    state: "pending",
    onboardingRequestId: request.requestId,
    idempotencyDigest: onboardingDigest(request),
    createdAt: now,
    updatedAt: now,
  };
}

export function transitionWorkspace(record: WorkspaceRecord, next: WorkspaceState, now: string, schemaRevision = record.schemaRevision): WorkspaceRecord {
  timestamp(now, "now");
  revision(schemaRevision, "schemaRevision");
  if (!ALLOWED_TRANSITIONS[record.state].includes(next)) throw new Error(`invalid workspace transition ${record.state} -> ${next}`);
  if (next === "ready" && schemaRevision === "unapplied") throw new Error("a ready workspace must have an applied schema revision");
  return { ...record, state: next, schemaRevision, updatedAt: now };
}

/** Prevents a client or worker from substituting another tenant's workspace. */
export function assertWorkspaceAccess(access: WorkspaceAccess, requestedTenantId: string, requestedWorkspaceId: string, now = new Date().toISOString()): void {
  if (access.tenantId !== requestedTenantId || access.workspaceId !== requestedWorkspaceId) {
    throw new Error("workspace access does not match the authenticated tenant");
  }
  timestamp(access.expiresAt, "expiresAt");
  timestamp(now, "now");
  if (Date.parse(access.expiresAt) <= Date.parse(now)) throw new Error("workspace access has expired");
  if (!access.databaseName || !access.credentialSecretRef) throw new Error("workspace access is incomplete");
}

export * from "./provisioner.ts";
export * from "./postgres-registry.ts";
export * from "./infrastructure.ts";
export * from "./routing.ts";
export * from "./connection.ts";
export * from "./migration-wave.ts";
export * from "./postgres-migration-wave-store.ts";
export * from "./migration-runner.ts";
export * from "./postgres-migration-audit.ts";
export * from "./migration-health.ts";
export * from "./backup.ts";
export * from "./postgres-backup-catalog.ts";
export * from "./recovery.ts";
export * from "./postgres-recovery-evidence.ts";
export * from "./key-recovery.ts";
export * from "./postgres-key-recovery-audit.ts";
export * from "./operations-ownership.ts";
export * from "./postgres-operations-ownership.ts";
export * from "./fleet-gate.ts";
export * from "./postgres-fleet-evidence.ts";
export * from "./postgres-restore-executor.ts";
