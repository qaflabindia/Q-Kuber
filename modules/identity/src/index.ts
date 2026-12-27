/**
 * Identity: who may act in a workspace (tenant), and how they prove it (findings F01, F02).
 *
 *   members      one row per principal in a tenant: role, book scope (null = every book), status
 *   credentials  passkeys (WebAuthn public keys) of members; verified here, in the core
 *   enrolments   one-time codes that let a new person register a passkey for an assigned role
 *   settings     separation-of-duties policy per tenant (explicit single-owner exception, limit)
 *   sessions     web sessions bound at sign-in (hash of the session id, principal, passkey) and
 *                revoked at sign-out; a signed request's session id is checked here
 *
 * Every table is tenant-scoped with row-level security, like the rest of the core. Display names
 * (members, invitations) are sealed with the tenant's data key; principals stay readable because
 * they are the identifiers every other record uses.
 *
 * Every change (member added, removed or re-scoped, invitation issued or redeemed, passkey
 * registered or revoked, session revoked, settings changed) is appended as a sealed event to the
 * tenant's identity stream (`<tenant>/identity`) in the same transaction as the change.
 *
 * Sign-in ceremonies are stateless on the server: a challenge is random bytes plus an expiry,
 * authenticated with a per-process key, bound to the ceremony kind and tenant, and accepted once.
 *
 * The same service is the operations guard: role, book scope and maker-checker for every plan,
 * commit and discard, whichever surface (web, copilot, MCP) the request came through; and the
 * module guard the agent and channels modules check their commands against (permit).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { TransactionSql } from "postgres";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Principal, ConnectorCredentialInput, ConnectorHeaders, ConnectorId, ConnectorTool, principalRole } from "@kuber/contracts";
import { BrandUpdate, DEFAULT_REPORT_BRAND, OrganisationProfile, ReportBrand, featureAccess, PremiumFeatures, type PremiumFeature, licenceState, profileProblems, seatsFree, takesSeat, MAX_GRACE_DAYS, type Licence, type LicenceSource, type OrganisationProfileInput } from "@kuber/contracts";
import type { KeyObject } from "node:crypto";
import { LicenceKeyError, decodeLicenceKey, licencePublicKeysFromEnv, verifyLicenceKey } from "./licensing.ts";
import { isToken, type TenantKeys } from "@kuber/crypto";
import { tenantRlsFor, type EventStore, type GuardScope, type Migration, type ModuleGuard, type NewEvent } from "@kuber/eventstore";
import type { CommandSignature, Envelope } from "@kuber/contracts";
import type { OpsGuard, OpsGuardQuery, Plan } from "@kuber/ops";
import type { PolicyEngine } from "@kuber/policy";
import { ReplayCache } from "@kuber/auth";
import { ACTIONS, ALWAYS_SIGNED_OPS, EXTERNAL_ROLES, MAKER_CHECKER_OPS, LEGACY_ALIASES, PARTY_BOUND_ROLES, POLICY_CHECKER, ROLE_MODEL_V2_REASON, SUPERUSER_OPS, TREASURY_OPS, can, isPersonRole, isRole, mayNot,
  prefixMatchesRole, prefixOf, roleOf, SYSTEM_BOOK, type Action, type LegacyRole, type PersonRole, type Role } from "./roles.ts";
import { Authority, type AuthorityChange, type AuthorityChangeHook, type IdentityHost } from "./authority.ts";
import { AutonomySwitch } from "./autonomy.ts";
const MASTER_APPROVAL_PERMISSIONS: ReadonlyMap<string, Action> = new Map([
  ["prepare_centre", "centre.manage"], ["prepare_account", "account.add"],
  ["prepare_stock_item", "stock.manage"], ["prepare_party", "party.manage"], ["prepare_asset", "assets.manage"],
]);
import { PolicyRegistry } from "./policy-registry.ts";
import { AccessReview } from "./access-review.ts";
import { IDENTITY_FIN_MIGRATIONS, rlsForTables } from "./fin-migrations.ts";
import { IDENTITY_V2_MIGRATIONS } from "./v2-migrations.ts";
import { EMAIL_RECOVERY_MIGRATIONS, EmailRecovery, normalizeEmail, type ConfirmMail } from "./email-recovery.ts";
import { INTEGRATION_MIGRATIONS, Integrations } from "./integrations.ts";
import { SIGNUP_MIGRATIONS, Signups, firmKey } from "./signup.ts";
import { TENANT_KEY_MIGRATIONS, KeyStore } from "./tenant-keys.ts";
import { DEMO_CONTACT_MIGRATIONS, DemoContacts } from "./demo-contacts.ts";
import { DEV_STEP_UP_NOTE, SIGNED_EVENT_TYPES, SIGNING_MIGRATIONS, SignedCommands, SigningError, TWO_AUTHENTICATOR_ROLES, expectedBinding,
  verifyCommandSignature, type SignatureReport, type SigningIntent } from "./signing.ts";
import { ANY_WORKSPACE, passkeyUserId } from "@kuber/auth/workspace-id";
import { STEP_UP_MAX_AGE_MS, stepUpFresh } from "@kuber/auth";

export * from "./roles.ts";
export { DEMO_CODE_ATTEMPTS, DEMO_CODE_LIMITS, DEMO_CODE_TTL_MS, DEMO_CONTACT_MIGRATIONS, DemoContacts, demoContactCtx, normalizePhone, type DemoContact } from "./demo-contacts.ts";
export { IDENTITY_V2_MIGRATIONS } from "./v2-migrations.ts";
export { CONFIRM_TTL_MS, EMAIL_RECOVERY_MIGRATIONS, EmailRecovery, RESET_LIMITS, RESET_TTL_MS, emailVerificationCtx, maskEmail, memberEmailCtx, normalizeEmail,
  type ConfirmMail, type RecoveryEmailStatus, type ResetMail } from "./email-recovery.ts";
export { TENANT_KEY_MIGRATIONS, KeyStore, tenantKeyCtx } from "./tenant-keys.ts";
export { EMAIL_DIRECTORY_BACKFILL, SIGNUP_LIMITS, SIGNUP_MIGRATIONS, SIGNUP_SCOPE, SIGNUP_TTL_MS, Signups, backfillEmailDirectory, firmKey, signupEmailCtx, signupNameCtx,
  type SignupMail, type SignupRequest } from "./signup.ts";
export { INTEGRATION_MIGRATIONS, Integrations, integrationConfigCtx, integrationSecretCtx, type IntegrationKind, type ResolvedLlm, type ResolvedMail, type ResolvedMailbox, type ResolvedOtp } from "./integrations.ts";
export { LICENCE_KEY_PREFIX, LicenceKeyError, LicencePayload, decodeLicenceKey, generateLicenceKeyPair, issueLicenceKey, keyIdOf, licencePublicKeysFromEnv, parsePublicKey, verifyLicenceKey } from "./licensing.ts";
export { Authority, DELEGABLE, DOA_DEFAULTS, DOA_SOURCE, type AuthorityBasis, type AuthorityChange, type AuthorityChangeHook, type Delegation } from "./authority.ts";
export { PolicyRegistry, POLICY_APPROVAL_ROLES, type PolicyApprovalRole, type PolicyProvenance } from "./policy-registry.ts";
export { AutonomySwitch, SWITCH_SCOPES, type AutonomySwitchState, type SwitchScope } from "./autonomy.ts";
export { AGENT_ACTION_FALLBACKS, AGENT_GOVERNANCE_ACTIONS, actionsFor, authorizeNamed, type AgentGovernanceAction } from "./agent-actions.ts";
export { AccessReview, REVIEW_DECISIONS, type AccessReviewReport, type ReviewDecision, type ReviewItem } from "./access-review.ts";
export { IDENTITY_FIN_MIGRATIONS, accessReviewNoteCtx, autonomyReasonCtx, relatedPartyNoteCtx, rlsForTables } from "./fin-migrations.ts";
export { DEV_STEP_UP_NOTE, SIGNED_EVENT_TYPES, SIGNING_TTL_MS, SigningError, TWO_AUTHENTICATOR_ROLES, commandDigest, expectedBinding, lockSubjectHash,
  summaryHash, verifyCommandSignature, type SignatureReport, type SigningIntent } from "./signing.ts";

export const IDENTITY_MIGRATIONS: Migration[] = [{
  id: "identity-001",
  sql: `
CREATE SCHEMA IF NOT EXISTS identity;
CREATE TABLE identity.members (
  tenant_id TEXT NOT NULL, principal TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','controller','preparer','approver','auditor','member','agent')),
  books TEXT[],
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  source TEXT NOT NULL CHECK (source IN ('passkey','enrolment','operator','config','dev')),
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_by TEXT, revoked_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, principal),
  CHECK (split_part(principal, ':', 1) = role));
CREATE TABLE identity.credentials (
  tenant_id TEXT NOT NULL, credential_id TEXT NOT NULL, principal TEXT NOT NULL,
  public_key BYTEA NOT NULL, counter BIGINT NOT NULL DEFAULT 0, transports TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, credential_id),
  FOREIGN KEY (tenant_id, principal) REFERENCES identity.members (tenant_id, principal));
CREATE TABLE identity.enrolments (
  tenant_id TEXT NOT NULL, token_hash TEXT NOT NULL, principal TEXT NOT NULL, role TEXT NOT NULL, books TEXT[],
  display_name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, token_hash));
CREATE TABLE identity.settings (
  tenant_id TEXT PRIMARY KEY, solo_owner BOOLEAN NOT NULL DEFAULT false, sod_limit_paise BIGINT,
  updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
` + tenantRlsFor("identity"),
}, {
  id: "identity-002-sessions-credential-revocation",
  // Passkeys can be revoked; web sessions are bound at sign-in and revoked at sign-out (by the
  // hash of their id: the id itself is a bearer secret of the web tier and is never stored).
  sql: `
ALTER TABLE identity.credentials ADD COLUMN revoked_at TIMESTAMPTZ, ADD COLUMN revoked_by TEXT;
CREATE TABLE identity.sessions (
  tenant_id TEXT NOT NULL, session_hash TEXT NOT NULL, principal TEXT, credential_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ, revoked_by TEXT,
  PRIMARY KEY (tenant_id, session_hash));
ALTER TABLE identity.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.sessions USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON identity.sessions TO kuber_system_scope USING (true) WITH CHECK (true);`,
}, {
  // Member management: a role change re-keys the principal (its prefix is its role) and records the
  // successor, so maker-checker still recognizes the person. (Passkey revocation columns: identity-002.)
  id: "identity-004-member-succession",
  sql: `ALTER TABLE identity.members ADD COLUMN succeeded_by TEXT;`,
}, ...IDENTITY_FIN_MIGRATIONS, ...SIGNING_MIGRATIONS, ...IDENTITY_V2_MIGRATIONS, {
  // Design 7.3 data use: the owner's opt-in to offline policy optimisation (Dream-RSI) of this
  // tenant's history. Off by default; extraction of a replay pool refuses without it.
  id: "identity-dream-001-optimisation-opt-in",
  sql: `ALTER TABLE identity.settings ADD COLUMN optimisation_opt_in BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN optimisation_opt_in_by TEXT, ADD COLUMN optimisation_opt_in_at TIMESTAMPTZ;`,
}, {
  // A paired native device (iOS): its own EC keypair stands in for a passkey. Bound to a principal
  // either by redeeming an admin's invitation code (onboarding someone with no account yet — same
  // codes a passkey redeems, see `pairDevice`) or, for someone already signed in, a short-lived
  // self-issued code (`requestDevicePairingCode`/identity-007) — never to a principal the pairing
  // request merely names. `public_key` is the raw uncompressed P-256 point (0x04||X||Y, 65 bytes)
  // as the platform's secure element exports it — no ASN.1/DER wrapping on either side.
  id: "identity-006-devices",
  sql: `
CREATE TABLE identity.devices (
  tenant_id TEXT NOT NULL, device_id TEXT NOT NULL, principal TEXT NOT NULL,
  public_key BYTEA NOT NULL, name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), revoked_at TIMESTAMPTZ, revoked_by TEXT,
  PRIMARY KEY (tenant_id, device_id),
  FOREIGN KEY (tenant_id, principal) REFERENCES identity.members (tenant_id, principal));
ALTER TABLE identity.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.devices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.devices USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON identity.devices TO kuber_system_scope USING (true) WITH CHECK (true);`,
}, {
  // Self-service device pairing: a code an already-signed-in member requests for THEIR OWN
  // principal (never an admin choosing an arbitrary target), short-lived, one-time, redeemed by
  // `pairDevice` into a device bound to that same principal — no membership is created or changed.
  // Kept separate from identity.enrolments (which stays for onboarding a person who has no account
  // and so no session to prove "this is the same person" against; see pairDevice's two branches).
  id: "identity-007-device-pairing-codes",
  sql: `
CREATE TABLE identity.device_pairing_codes (
  tenant_id TEXT NOT NULL, code_hash TEXT NOT NULL, principal TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, code_hash),
  FOREIGN KEY (tenant_id, principal) REFERENCES identity.members (tenant_id, principal));
ALTER TABLE identity.device_pairing_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE identity.device_pairing_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON identity.device_pairing_codes USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
CREATE POLICY system_scope ON identity.device_pairing_codes TO kuber_system_scope USING (true) WITH CHECK (true);`,
}, {
  // Admin settings (design 13.10/4.2's model calls, brought out of environment variables and into
  // the workspace so a superuser/admin configures them from the web, live, per tenant, instead of
  // editing the deployment's secrets file and restarting): the Anthropic key (sealed, write-only —
  // never read back), the two features it gates, and the TAGOF Domain 12 processing-approval record
  // (who approved sending book data to a model, when, and where it may be processed).
  id: "identity-008-admin-settings",
  sql: `ALTER TABLE identity.settings
    ADD COLUMN anthropic_api_key TEXT,
    ADD COLUMN llm_documents_enabled BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN llm_classify_enabled BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN llm_model TEXT,
    ADD COLUMN llm_processing_approved_by TEXT,
    ADD COLUMN llm_processing_approved_at TIMESTAMPTZ,
    ADD COLUMN llm_processing_location TEXT;`,
}, {
  id: "identity-009-connector-credentials",
  sql: `ALTER TABLE identity.settings ADD COLUMN connector_credentials JSONB NOT NULL DEFAULT '{}'::jsonb;`,
}, {
  id: "identity-010-connector-lifecycle",
  sql: `CREATE TABLE identity.connector_credentials (
    tenant_id TEXT NOT NULL, credential_id TEXT NOT NULL, headers TEXT, endpoint TEXT,
    books TEXT[] NOT NULL DEFAULT '{}', allow_tools TEXT[] NOT NULL DEFAULT '{}', model_location TEXT,
    version INTEGER NOT NULL DEFAULT 1, expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
    updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, credential_id));
    -- Existing secrets retain their ciphertext, but need explicit endpoint/egress approval before use.
    INSERT INTO identity.connector_credentials (tenant_id, credential_id, headers, updated_by)
      SELECT s.tenant_id, c.key, c.value, s.updated_by
      FROM identity.settings s CROSS JOIN LATERAL jsonb_each_text(s.connector_credentials) c;
    ALTER TABLE identity.settings DROP COLUMN connector_credentials;
    ALTER TABLE identity.connector_credentials ENABLE ROW LEVEL SECURITY;
    ALTER TABLE identity.connector_credentials FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON identity.connector_credentials USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
    CREATE POLICY system_scope ON identity.connector_credentials TO kuber_system_scope USING (true) WITH CHECK (true);`,
}, {
  // F16: tenant-scoped, immutable policy versions and their two-person approvals.
  id: "identity-011-policy-provenance",
  sql: `CREATE TABLE identity.policy_versions (
    tenant_id TEXT NOT NULL, content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    policy_id TEXT NOT NULL, version INTEGER NOT NULL, event TEXT NOT NULL, autonomy TEXT NOT NULL, status TEXT NOT NULL,
    effective_from DATE, review_by DATE, source_text TEXT NOT NULL,
    registered_by TEXT NOT NULL, registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, content_hash));
  CREATE TABLE identity.policy_approvals (
    tenant_id TEXT NOT NULL, content_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('finance', 'security')),
    approved_by TEXT NOT NULL, approved_at TIMESTAMPTZ NOT NULL DEFAULT now(), note TEXT,
    PRIMARY KEY (tenant_id, content_hash, role),
    UNIQUE (tenant_id, content_hash, approved_by),
    FOREIGN KEY (tenant_id, content_hash) REFERENCES identity.policy_versions (tenant_id, content_hash));
  CREATE FUNCTION identity.refuse_policy_change() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'policy versions and their approvals are immutable' USING ERRCODE = '42501'; END $f$;
  CREATE TRIGGER policy_versions_immutable BEFORE UPDATE ON identity.policy_versions FOR EACH ROW EXECUTE FUNCTION identity.refuse_policy_change();
  CREATE TRIGGER policy_approvals_immutable BEFORE UPDATE ON identity.policy_approvals FOR EACH ROW EXECUTE FUNCTION identity.refuse_policy_change();
  ALTER TABLE identity.policy_versions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE identity.policy_versions FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON identity.policy_versions USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON identity.policy_versions TO kuber_system_scope USING (true) WITH CHECK (true);
  ALTER TABLE identity.policy_approvals ENABLE ROW LEVEL SECURITY;
  ALTER TABLE identity.policy_approvals FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON identity.policy_approvals USING (tenant_id = current_setting('kuber.tenant', true)) WITH CHECK (tenant_id = current_setting('kuber.tenant', true));
  CREATE POLICY system_scope ON identity.policy_approvals TO kuber_system_scope USING (true) WITH CHECK (true);`,
}, {
  id: "identity-012-agent-skill-controls",
  sql: `CREATE TABLE identity.skill_modes (
    tenant_id TEXT NOT NULL, skill_id TEXT NOT NULL, content_digest TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('approve','deny','auto')), revision INTEGER NOT NULL,
    updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,skill_id));
  CREATE TABLE identity.skill_uses (
    tenant_id TEXT NOT NULL, request_id TEXT NOT NULL, book_id TEXT NOT NULL, task_id TEXT NOT NULL,
    skill_id TEXT NOT NULL, content_digest TEXT NOT NULL, mode_revision INTEGER NOT NULL, requested_by TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('pending','approved','denied','consumed')), decided_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY(tenant_id,request_id));` + rlsForTables("identity", ["skill_modes","skill_uses"]),
}, {
  // Posted transaction edits are an explicit workspace choice. The ledger still performs an
  // immutable reversal plus replacement; this flag only enables the controlled edit command.
  id: "identity-013-posted-transaction-edits",
  sql: `ALTER TABLE identity.settings ADD COLUMN allow_posted_transaction_edits BOOLEAN NOT NULL DEFAULT false;`,
}, {
  // Organisation settings (profile, territory, framework, finance modules), sealed with the
  // tenant's key, and the seat licence the platform operator sets (the workspace cannot raise it).
  id: "identity-014-organisation-and-licence",
  sql: `CREATE TABLE identity.organisation (
    tenant_id TEXT PRIMARY KEY, profile TEXT NOT NULL, version INTEGER NOT NULL,
    updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE identity.licences (
    tenant_id TEXT PRIMARY KEY, seats INTEGER CHECK (seats IS NULL OR seats > 0), plan TEXT, valid_until DATE,
    set_by TEXT NOT NULL, set_at TIMESTAMPTZ NOT NULL DEFAULT now());` + rlsForTables("identity", ["organisation", "licences"]),
}, {
  // ORG-03: signed licence keys, the renewal window and where a licence came from. ORG-06: a
  // System Owner may switch a registered agent tool off for one workspace (never on past the register).
  id: "identity-015-licence-keys-and-tool-switches",
  sql: `ALTER TABLE identity.licences
    ADD COLUMN grace_days INTEGER NOT NULL DEFAULT 0 CHECK (grace_days BETWEEN 0 AND ${MAX_GRACE_DAYS}),
    ADD COLUMN source TEXT NOT NULL DEFAULT 'operator' CHECK (source IN ('operator', 'key')),
    ADD COLUMN licence_id TEXT, ADD COLUMN key_id TEXT, ADD COLUMN licence_key TEXT,
    ADD COLUMN issued_at TIMESTAMPTZ NOT NULL DEFAULT now();
  UPDATE identity.licences SET issued_at = set_at;
  CREATE TABLE identity.tool_switches (
    tenant_id TEXT NOT NULL, tool TEXT NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{1,63}$'), disabled BOOLEAN NOT NULL, reason TEXT,
    updated_by TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, tool));` + rlsForTables("identity", ["tool_switches"]),
}, ...EMAIL_RECOVERY_MIGRATIONS, ...INTEGRATION_MIGRATIONS, {
  id: "identity-016-premium-features",
  sql: `ALTER TABLE identity.licences ADD COLUMN features JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(features) = 'array' AND features <@ '["valuation"]'::jsonb);`,
}, {
  // Quantum is the second premium feature. Existing grants are unchanged: a subscription gets it at renewal.
  id: "identity-quantum-premium-001",
  sql: `ALTER TABLE identity.licences DROP CONSTRAINT IF EXISTS licences_features_check;
    ALTER TABLE identity.licences ADD CONSTRAINT licences_features_check
      CHECK (jsonb_typeof(features) = 'array' AND features <@ '["valuation","quantum"]'::jsonb);`,
}, {
  // AGT-37: the workspace's own brakes on its agent, set by its Admin: the daily model token allowance (null: the
  // deployment's default) and how many rounds in a row without progress stop a task for a person (null: 3).
  id: "identity-agent-limits-001",
  sql: `ALTER TABLE identity.settings ADD COLUMN agent_tokens_per_day BIGINT CHECK (agent_tokens_per_day IS NULL OR agent_tokens_per_day BETWEEN 10000 AND 1000000000),
    ADD COLUMN agent_stall_rounds INTEGER CHECK (agent_stall_rounds IS NULL OR agent_stall_rounds BETWEEN 1 AND 20);`,
}, {
  // AGT-37: Development mode reasons with the Docker-local model unless the workspace's Admin lets it use the workspace's own model provider.
  id: "identity-agent-limits-002",
  sql: `ALTER TABLE identity.settings ADD COLUMN agent_development_uses_provider BOOLEAN NOT NULL DEFAULT false;`,
}, {
  // A paired device opens the web workspace signed in, without a passkey (the iOS app's Workspace tab
  // is a web view, and iOS allows passkeys there only for the app's associated domains). The device
  // asks, with its own signed request, for a one-time code (`requestDeviceWebHandoff`); the web
  // tier redeems it for a session (`redeemDeviceWebHandoff`) bound to that device, so revoking the
  // device also ends the session (`sessionActive`). Only the code's hash is stored.
  id: "identity-device-web-handoff-001",
  sql: `CREATE TABLE identity.device_web_handoffs (
  tenant_id TEXT NOT NULL, code_hash TEXT NOT NULL, device_id TEXT NOT NULL, principal TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL, used_at TIMESTAMPTZ,
  PRIMARY KEY (tenant_id, code_hash),
  FOREIGN KEY (tenant_id, device_id) REFERENCES identity.devices (tenant_id, device_id));
ALTER TABLE identity.sessions ADD COLUMN device_id TEXT;` + rlsForTables("identity", ["device_web_handoffs"]),
}, {
  // ORG-10 reporting lines: who each person reports to, the one Head of Staff at the top, and whether
  // a preparer may approve their own entry at or above the approval limit when nobody else can (on,
  // so a one-person firm is never stuck; every such approval is recorded for review).
  id: "identity-reporting-lines-001",
  sql: `ALTER TABLE identity.members ADD COLUMN reports_to TEXT;
ALTER TABLE identity.settings ADD COLUMN head_of_staff TEXT;
ALTER TABLE identity.settings ADD COLUMN self_approve_fallback BOOLEAN NOT NULL DEFAULT true;`,
}, {
  // laksh, 28 Nov 2026: the person a plan was prepared for (by Q-Kuber or themself) approves it; a second
  // person (manager or reviewer) is not needed unless an authority holder turns this on for the workspace.
  id: "identity-second-approver-001",
  sql: `ALTER TABLE identity.settings ADD COLUMN require_second_approver BOOLEAN NOT NULL DEFAULT false;`,
}, ...TENANT_KEY_MIGRATIONS, ...SIGNUP_MIGRATIONS, ...DEMO_CONTACT_MIGRATIONS];

/**
 * Data migration (run once by the cell after the SQL migrations, recorded in schema_migrations):
 * seal display names stored before they were encrypted. See SEALED_COLUMNS in the core.
 */
export const IDENTITY_SEAL_MIGRATION = "identity-003-seal-display-names";
/** Contexts the sealed display names are bound to. */
export const memberNameCtx = (principal: string) => `identity.members.display_name|${principal}`;
export const enrolmentNameCtx = (tokenHash: string) => `identity.enrolments.display_name|${tokenHash}`;
export const deviceNameCtx = (deviceId: string) => `identity.devices.name|${deviceId}`;
export const adminApiKeyCtx = (tenant: string) => `identity.settings.anthropic_api_key|${tenant}`;
export const organisationProfileCtx = (tenant: string) => `identity.organisation.profile|${tenant}`;
export const connectorCredentialCtx = (tenant: string, id: string) => `identity.settings.connector_credentials.${id}|${tenant}`;
/** The tenant's identity audit stream. */
export const identityStream = (tenant: string) => `${tenant}/identity`;
/** A party's portal stream (role model v2): queries its customer raised. */
export const portalStream = (tenant: string, partyId: string) => `${tenant}/portal/${partyId}`;
/** A time-limited share of one item with a guest (role model v2). */
export interface Share { shareId: string; grantee: string; itemType: "snapshot" | "report"; itemId: string; expiresAt: string; grantedBy: string }

/** 403: authenticated, but not allowed to do this. */
export class AccessDenied extends Error {
  readonly statusCode = 403;
  readonly code = "forbidden";
}
/** 4xx problems with an identity request (bad code, workspace taken, ...). */
export class IdentityError extends Error {
  constructor(public code: string, message: string, public statusCode = 400) { super(message); }
}

export interface Member {
  tenant: string; principal: string; role: Role; books: string[] | null;
  displayName: string; status: "active" | "revoked"; source: string;
  /** The party a Customer or Supplier membership is bound to (role model v2); null for every other role. */
  partyId: string | null;
}
/**
 * Separation-of-duties settings. `requireTwoAuthenticators` (off by default, design 16.4): owners
 * and controllers with fewer than two active passkeys may not sign step-up-class approvals.
 */
export interface Separation {
  /**
   * The explicit single-superuser exception (role model v2 name; stored as solo_owner). `soloOwner`
   * is the earlier name, still accepted on input and returned alongside.
   */
  soloSuperuser?: boolean; soloOwner?: boolean;
  sodLimitPaise: string | null; requireTwoAuthenticators?: boolean;
  /** ORG-07: allow self-service reset by email (unchanged when absent). */
  emailRecovery?: boolean;
  /** ORG-10: unchanged when absent. */
  selfApproveFallback?: boolean;
  /** Second-person approval (maker-checker) for plans: unchanged when absent; off unless set. */
  requireSecondApprover?: boolean;
}
/** Settings as read: both names of the single-superuser exception. */
export interface SeparationSettings { soloSuperuser: boolean; soloOwner: boolean; sodLimitPaise: string | null; requireTwoAuthenticators: boolean;
  /** ORG-07: members may reset their own passkeys by email (on unless a superuser turns it off). */
  emailRecovery: boolean;
  /** ORG-10: at or above the limit, a preparer nobody else can approve for approves their own entry, recorded for review. */
  selfApproveFallback: boolean;
  /**
   * Off (the default): the person a plan was prepared for may approve it themself, within their role and
   * amount band; amounts at or above the approval limit still need their passkey and are recorded
   * (SelfApprovalRecorded). On: separation of duties as ORG-10 describes (someone else, up the reporting line).
   */
  requireSecondApprover: boolean }

/** ORG-10: the reporting lines. `headOfStaff` is the one person at the top (set by an Admin, else the first superuser). */
export interface OrgChart {
  headOfStaff: string | null; headOfStaffSet: boolean;
  /** Every active person's manager; null only for the Head of Staff. Not set explicitly means the Head of Staff. */
  reportsTo: Record<string, string | null>;
  explicit: Record<string, boolean>;
}

/**
 * The workspace's AI integration settings — brought out of environment variables (formerly
 * ANTHROPIC_API_KEY, KUBER_LLM_DOCUMENTS, KUBER_LLM_CLASSIFY, read once at process start) and into
 * the tenant, so a superuser/admin configures them live from the web (settings.manage). The key
 * itself is sealed and never read back: `hasAnthropicApiKey` is all a reader ever learns about it.
 */
export interface AdminSettings {
  hasAnthropicApiKey: boolean;
  llmDocumentsEnabled: boolean;
  llmClassifyEnabled: boolean;
  llmModel: string | null;
  /** Direct edits of posted transactions are off by default; when enabled they remain reversal-based and audited. */
  allowPostedTransactionEdits: boolean;
  /** TAGOF Domain 12: who approved sending book data (narration text, or a whole document image) to a model, when, and where it may be processed. Null: not approved — both features stay off regardless of their own toggle. */
  processingApproval: { by: string; at: string; location: string } | null;
  /** AGT-37: the workspace's daily model token allowance for its own provider (null: the deployment's default). */
  agentTokensPerDay: number | null;
  /** AGT-37: rounds in a row without progress after which a task stops and asks a person (null: 3). */
  agentStallRounds: number | null;
  /** AGT-37: Development mode reasons with the workspace's model provider (source and command output leave the instance) instead of the Docker-local model. */
  developmentUsesProvider: boolean;
}
/** A member's passkey, as listed for management (never the key material). */
export interface Credential { credentialId: string; principal: string; transports: string[]; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
/** `role` may be a legacy name (preparer), which stands for its role (staff). */
export interface MemberChange { role?: PersonRole | LegacyRole; books?: string[] | null }
export interface IdentityOptions {
  /** WebAuthn relying party: the web origin's registrable domain, e.g. "kuber.example.com". */
  rpId: string;
  rpName?: string;
  /** Exact origins the browser ceremonies run on, e.g. ["https://kuber.example.com"]. */
  origins: string[];
  /** Development sign-in without a passkey. Never enable in production. */
  devSignIn?: boolean;
  /**
   * Demo workspaces anyone may explore as the shared guest Superuser (GUEST_PRINCIPAL), without a passkey
   * (KUBER_GUEST_WORKSPACES). Only these workspaces; never a real customer's.
   */
  guestWorkspaces?: string[];
  now?: () => number;
  /** Ed25519 public keys trusted to sign licence keys; default KUBER_LICENCE_PUBLIC_KEYS. */
  licencePublicKeys?: KeyObject[];
  /** ORG-08/09: may a workspace point its provider or mail server at a private or local address; default KUBER_INTEGRATIONS_ALLOW_PRIVATE=true. */
  allowPrivateEndpoints?: boolean;
}
/** ORG-07: a recovery code was redeemed (after the transaction committed): the core tells the member's recovery address. */
/** ORG-14: someone registered themselves with an email; `mail` is the confirmation to send to it. */
export type SignupHook = (tenant: string, mail: ConfirmMail) => void;
export type RecoveryHook = (tenant: string, r: { principal: string; channel: "operator" | "email"; revokedCredentials: number; revokedDevices: number }) => void;
/** A workspace as the platform console lists it: routing name, licence and seat use. Never financial data. */
export interface PlatformWorkspace { tenant: string; name: string | null; licence: Licence; members: number }

/** The copilot proposes on a person's behalf; it never commits. */
export const COPILOT = "agent:copilot";
/** The shared guest account of a demo workspace: a Superuser anyone may sign in as, without a passkey. */
export const GUEST_PRINCIPAL = "superuser:guest";
/** What the guest Superuser does not hold: tenant coding (a sandbox and the host's plugin store, not for anonymous visitors). */
export const GUEST_EXCLUDED: ReadonlySet<Action> = new Set<Action>(["code.manage"]);
export const GUEST_STEP_UP_NOTE = "DEMO GUEST: confirmed by the shared guest account of a demo workspace, which has no passkey; this is not a signature and proves nothing about who acted";
const TENANT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const CHALLENGE_TTL_MS = 5 * 60_000;
const ENROLMENT_TTL_HOURS = 72;
/** A self-issued device-pairing code is meant to be scanned immediately, not carried around. */
const DEVICE_PAIRING_CODE_TTL_MS = 10 * 60_000;
/** A device's web sign-in code is redeemed by the app's own web view straight away. */
const DEVICE_WEB_HANDOFF_TTL_MS = 60_000;
/** ISO 3166 alpha-2 country, optionally a provider region: in, us, eu, in-mumbai, us-east-1 (same shape as processingFromEnv's, kept independent — this module has no dependency on @kuber/core). */
const LLM_LOCATION = /^[a-z]{2}(-[a-z0-9]+){0,3}$/i;
export const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const denied = (m: string) => new AccessDenied(m);
/** Ceremony kinds bound into a challenge; step-up challenges are also bound to the principal. */
type Ceremony = "reg" | "auth" | "stepup" | "addkey";

type Row = { tenant_id: string; principal: string; role: string; books: string[] | null; display_name: string; status: string; source: string; party_id?: string | null };
/** Rows written before names were sealed are plaintext until the sealing migration has run. */
const openName = (keys: TenantKeys, v: string, ctx: string) => (isToken(v) ? keys.openText(v, ctx) : v);
const toMember = (r: Row, keys: TenantKeys): Member => ({ tenant: r.tenant_id, principal: r.principal, role: r.role as Member["role"], books: r.books,
  displayName: openName(keys, r.display_name, memberNameCtx(r.principal)), status: r.status as Member["status"], source: r.source, partyId: r.party_id ?? null });
/** Memberships that are not people of the firm (no reporting line, never an approver of last resort). */
const NOT_PEOPLE = new Set(["agent", "customer", "supplier", "investor", "guest"]);
const sameBooks = (a: string[] | null, b: string[] | null) => (a === null || b === null ? a === b : a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000"));
/** Event metadata needs a principal: operator and configuration actors ("operator:cli", "config") are recorded as system:<actor>. */
const actor = (by: string) => (Principal.safeParse(by).success ? by : `system:${by.replace(/[^\w.@-]+/g, ".").replace(/^\.+|\.+$/g, "") || "unknown"}`);
const sessionHash = (sid: string) => sha(`session|${sid}`);

/** What a system principal may do at a module boundary: channel adapters capture statements and messages. */
const SYSTEM_ACTIONS = new Set<Action>(["capture"]);
/** What an agent with a book grant may do directly at a module boundary (anything else goes through an ops plan). */
const AGENT_ACTIONS = new Set<Action>(["capture"]);
const isAction = (a: string): a is Action => (ACTIONS as readonly string[]).includes(a);
export const inScope = (m: Pick<Member, "books">, book: string) => m.books === null || m.books.includes(book);
/**
 * Whether a member may read `book`'s contents. The System Owner runs the instance, not a business: the only book it
 * reads is the instance's system book (SYSTEM_BOOK). Its oversight duties (agent turns, the copilot halt) are separate
 * actions and keep their own book scope (laksh, 9 Dec 2026).
 */
export const readsBook = (m: Pick<Member, "books" | "role">, book: string) =>
  m.role === "system_owner" ? book === SYSTEM_BOOK : inScope(m, book);

/** Largest amount a plan moves: the biggest journal's total debits (paise). */
export function planAmount(p: Pick<Plan, "journals">): bigint {
  let max = 0n;
  for (const j of p.journals) {
    const d = j.lines.reduce((a, l) => (BigInt(l.amount) > 0n ? a + BigInt(l.amount) : a), 0n);
    if (d > max) max = d;
  }
  return max;
}

export class Identity implements OpsGuard, ModuleGuard {
  private readonly challengeKey = randomBytes(32);
  /** Whether `tenant` is an instance-operator workspace, the only place a System Owner may read (its system book). Set by the cell. */
  isSystemTenant: (tenant: string) => boolean = () => false;
  private readonly used = new ReplayCache(50_000);
  private readonly now: () => number;
  /** FIN-MDM-04: amount bands, delegations and conflict rules. */
  readonly authority: Authority;
  /** FIN-OPS-03: the autonomy kill switch. */
  readonly autonomy: AutonomySwitch;
  /** F16: tenant-scoped policy versions, approvals and decision reproduction. */
  readonly policyRegistry: PolicyRegistry;
  /** FIN-MDM-05: periodic access and master-change review. */
  readonly accessReview: AccessReview;
  /** ORG-07: recovery emails and self-service reset by email. */
  readonly emailRecovery: EmailRecovery;
  /** ORG-14: the cross-workspace email directory and emailed sign-up links. */
  readonly signups: Signups;
  /** Who is trying a demo organisation. */
  readonly demoContacts: DemoContacts;
  /** ORG-08/09: the workspace's own model provider and message service (sealed, write-only secrets). */
  readonly integrations: Integrations;
  /** The workspace's key store (Settings → Admin → Keys). */
  readonly keyStore: KeyStore;
  private readonly authorityHooks: AuthorityChangeHook[] = [];
  private readonly recoveryHooks: RecoveryHook[] = [];
  private readonly signupHooks: SignupHook[] = [];
  /** Design 14.4/16.4: device-signed high-risk commands. */
  private readonly signing: SignedCommands;
  constructor(private store: EventStore, private policies: PolicyEngine, private o: IdentityOptions) {
    this.now = o.now ?? Date.now;
    this.signing = new SignedCommands({ store, rpId: o.rpId, origins: o.origins, now: () => this.now(),
      requireSecondPasskey: (t, p, tx) => this.requireSecondPasskey(t, p, tx) });
    const host: IdentityHost = {
      member: (t, p, tx) => this.member(t, p, tx), authorize: (t, p, a, sc, tx) => this.authorize(t, p, a, sc, tx),
      now: () => this.now(), denied: (m) => denied(m), error: (c, m, st) => new IdentityError(c, m, st),
      changed: (tx, t, c) => this.authorityChanged(tx, t, c),
    };
    this.authority = new Authority(store, host);
    this.autonomy = new AutonomySwitch(store, host);
    this.policyRegistry = new PolicyRegistry(store, host, policies);
    this.accessReview = new AccessReview(store, host);
    this.signups = new Signups(store, { now: () => this.now(), error: (c, m, st) => new IdentityError(c, m, st) });
    this.demoContacts = new DemoContacts(store, { now: () => this.now(), error: (c, m, st) => new IdentityError(c, m, st) });
    this.emailRecovery = new EmailRecovery(store, {
      now: () => this.now(), error: (c, m, st) => new IdentityError(c, m, st),
      lockTenant: (tx, t) => this.lockTenant(tx, t), audit: (tx, t, by, ev) => this.audit(tx, t, by, ev),
      issueRecovery: (tx, keys, t, by, p, i) => this.issueRecovery(tx, keys, t, by, p, i),
    }, this.signups);
    this.integrations = new Integrations(store, {
      now: () => this.now(), error: (c, m, st) => new IdentityError(c, m, st),
      lockTenant: (tx, t) => this.lockTenant(tx, t), audit: (tx, t, by, ev) => this.audit(tx, t, by, ev),
    }, { allowPrivate: () => o.allowPrivateEndpoints ?? process.env.KUBER_INTEGRATIONS_ALLOW_PRIVATE === "true",
      storedKey: (t, name) => this.keyStore.resolve(t, name) });
    this.keyStore = new KeyStore(store, {
      now: () => this.now(), error: (c, m, st) => new IdentityError(c, m, st),
      lockTenant: (tx, t) => this.lockTenant(tx, t), audit: (tx, t, by, ev) => this.audit(tx, t, by, ev),
    });
  }

  /** ORG-07: run `hook` after a recovery code is redeemed (outside the transaction; failures are the hook's own). */
  onRecoveryCompleted(hook: RecoveryHook) { this.recoveryHooks.push(hook); }
  /** ORG-14: run `hook` after a first user registers with an email (outside the transaction; failures are the hook's own). */
  onSignup(hook: SignupHook) { this.signupHooks.push(hook); }
  /** The web origins passkey ceremonies run on (the first is where emailed links point, unless the core is told otherwise). */
  get origins(): readonly string[] { return this.o.origins; }

  /**
   * FIN-MDM-04: run `hook` in the transaction of every change that can alter someone's approval
   * authority (bands, delegations, conflicts, removal, role or scope). The cell registers the ops
   * module here, which invalidates approvals that relied on it.
   */
  onAuthorityChange(hook: AuthorityChangeHook) { this.authorityHooks.push(hook); }
  private async authorityChanged(tx: TransactionSql, tenant: string, change: AuthorityChange) {
    for (const h of this.authorityHooks) await h(tenant, change, tx);
  }

  /** FIN-OPS-03: is autonomous action halted (kill switch) for this book? (OpsGuard, ModuleGuard and the GL's gate.) */
  autonomyHalted(tenant: string, book: string, tx?: TransactionSql): Promise<boolean> { return this.autonomy.halted(tenant, book, tx); }
  /** F16: register the policy versions a decision cites, in the decision's own transaction. */
  registerPolicyVersions(tenant: string, hashes: readonly string[], tx: TransactionSql): Promise<void> { return this.policyRegistry.ensure(tenant, hashes, tx); }
  policyExecutionHold(tenant: string, hashes: readonly string[], on: string, tx: TransactionSql): Promise<string | null> { return this.policyRegistry.executionHold(tenant, hashes, on, tx); }
  /** AGT-09: is the model-driven copilot halted for this book (scope 'copilot', independent of autonomy)? */
  copilotHalted(tenant: string, book: string, tx?: TransactionSql): Promise<boolean> { return this.autonomy.halted(tenant, book, tx, "copilot"); }

  get devSignInEnabled() { return !!this.o.devSignIn; }
  /** The demo workspaces open to the guest account. */
  get guestWorkspaces(): readonly string[] { return this.o.guestWorkspaces ?? []; }
  /** Is this the shared guest account of a demo workspace? */
  isGuest(tenant: string, principal: string): boolean { return principal === GUEST_PRINCIPAL && this.guestWorkspaces.includes(tenant); }
  /** The actions this member may take: its role's, less what the guest account does not hold. */
  permissionsOf(tenant: string, principal: string, role: string): Action[] {
    return ACTIONS.filter((a) => can(role, a) && !(this.isGuest(tenant, principal) && GUEST_EXCLUDED.has(a)));
  }
  /** The guest account changes nobody's access: not other people's memberships, passkeys or devices, nor its own membership. */
  private guestCannot(tenant: string, by: string, what: string) {
    if (this.isGuest(tenant, by)) throw denied(`the demo guest account cannot ${what}`);
  }

  // ------------------------------------------------------------------ membership
  /** The active membership of `principal`; in `tx` when given (the caller's tenant transaction). */
  async member(tenant: string, principal: string, tx?: TransactionSql): Promise<Member | null> {
    const q = (t: TransactionSql) => t<Row[]>`
      SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
      WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
    const [r] = tx ? await q(tx) : await this.store.tenantTx(tenant, q);
    return r ? toMember(r, await this.store.keys(tenant)) : null;
  }

  async members(tenant: string): Promise<Member[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<Row[]>`
      SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
      WHERE tenant_id = ${tenant} ORDER BY created_at`);
    const keys = await this.store.keys(tenant);
    return rows.map((r) => toMember(r, keys));
  }

  /** Append identity events to the tenant's identity stream, in the transaction of the change they record. */
  private async audit(tx: TransactionSql, tenant: string, by: string, events: NewEvent[]) {
    if (!events.length) return;
    await this.store.append("identity", tenant, { streamId: identityStream(tenant), expected: "any", events }, { principal: actor(by) }, tx);
  }

  /**
   * The one authorization check for people: an active membership whose role allows `action`
   * and whose book scope covers `book`. `allBooks` marks tenant-wide resources (drafts,
   * evidence, members), which a book-scoped member may not touch.
   */
  async authorize(tenant: string, principal: string, action: Action, scope: GuardScope = {}, tx?: TransactionSql): Promise<Member> {
    const m = await this.member(tenant, principal, tx);
    if (!m || m.role === "agent") throw denied(`${principal} is not a member of workspace ${tenant}`);
    if (!can(m.role, action)) throw denied(mayNot(principal, m.role, action));
    if (GUEST_EXCLUDED.has(action) && this.isGuest(tenant, principal)) throw denied(`the demo guest account may not ${action}`);
    if (m.role === "system_owner" && action === "read") {
      if (!this.isSystemTenant(tenant)) throw denied(`a System Owner reads only the system book of the instance's own workspace, not ${tenant}`);
      if (scope.book !== undefined && scope.book !== SYSTEM_BOOK) throw denied(`a System Owner reads only the system book ${SYSTEM_BOOK}, not ${scope.book}`);
    }
    if (scope.book !== undefined && !inScope(m, scope.book)) throw denied(`${principal} has no access to book ${scope.book}`);
    if (scope.allBooks && m.books !== null) throw denied(`${principal} is limited to books ${m.books.join(", ")}`);
    // Party-bound roles (role model v2): every portal action concerns the party the membership is bound to, and only it.
    if (PARTY_BOUND_ROLES.has(m.role) && action.startsWith("portal.")) {
      if (!m.partyId) throw denied(`${principal} is not bound to a party`);
      if (scope.party !== undefined && scope.party !== m.partyId) throw denied(`${principal} may act only for party ${m.partyId}`);
    }
    return m;
  }

  /**
   * The party a Customer or Supplier member may act for with `action` (role model v2): the party
   * its membership is bound to, never one taken from the request. Every portal query is filtered to
   * this party at the module boundary.
   */
  async boundParty(tenant: string, principal: string, action: Action, tx?: TransactionSql): Promise<string> {
    const m = await this.authorize(tenant, principal, action, {}, tx);
    if (!PARTY_BOUND_ROLES.has(m.role) || !m.partyId) throw denied(`${principal} is not bound to a party`);
    return m.partyId;
  }

  /**
   * The module guard (F02, in depth): the same check at a module boundary, for callers that did not
   * come through HTTP. People: authorize(). Agents: an active grant covering the book, and only the
   * few actions an agent may take directly (AGENT_ACTIONS); everything else is an ops plan.
   * System principals: only SYSTEM_ACTIONS (channel adapters). Throws AccessDenied (403).
   */
  async permit(tenant: string, principal: string, action: string, scope: GuardScope = {}, tx?: TransactionSql): Promise<void> {
    if (!isAction(action)) throw denied(`unknown action ${action}`);
    if (principal.startsWith("system:")) {
      if (!SYSTEM_ACTIONS.has(action) || !/^system:[\w.@-]+$/.test(principal)) throw denied(`${principal} may not ${action}`);
      return;
    }
    if (principal.startsWith("agent:")) {
      if (principal === POLICY_CHECKER) throw denied(`${POLICY_CHECKER} is the policy engine's checker identity: it is recorded as checker, it never acts`);
      const m = await this.member(tenant, principal, tx);
      if (!m || m.role !== "agent") throw denied(`${principal} has no grant in workspace ${tenant}`);
      if (!AGENT_ACTIONS.has(action)) throw denied(`an agent may not ${action} directly; it proposes a plan for a person`);
      if (scope.book !== undefined && !inScope(m, scope.book)) throw denied(`${principal} is not granted book ${scope.book}`);
      if (scope.allBooks && m.books !== null) throw denied(`${principal} is limited to books ${m.books.join(", ")}`);
      return;
    }
    await this.authorize(tenant, principal, action, scope, tx);
  }

  /** Add a member directly: operator tooling, MCP grants and tests. People normally arrive by enrolment. */
  async addMember(tenant: string, by: string, m: { principal: string; books?: string[] | null; displayName?: string; source?: Member["source"]; partyId?: string | null }): Promise<Member> {
    // The prefix is the role or a legacy alias of it (owner:laksh is a superuser); agent:policy is never a member.
    const role = m.principal === POLICY_CHECKER ? "agent_checker" : roleOf(m.principal);
    if (!isPersonRole(role) && role !== "agent") throw new IdentityError("bad_role", `unknown role in ${m.principal}`);
    const partyId = this.partyFor(role, m.partyId);
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
        WHERE tenant_id = ${tenant} AND principal = ${m.principal}`;
      if (!prev || prev.status !== "active" || (!takesSeat(prev.role) && takesSeat(role))) await this.assertSeat(tx, tenant, role, "reserve");
      const name = m.displayName ?? m.principal.slice(m.principal.indexOf(":") + 1);
      const [r] = await tx<Row[]>`
        INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by, party_id)
        VALUES (${tenant}, ${m.principal}, ${role}, ${m.books ?? null}, ${keys.seal(name, memberNameCtx(m.principal))}, ${m.source ?? "operator"}, ${by}, ${partyId})
        ON CONFLICT (tenant_id, principal) DO UPDATE SET status = 'active', books = EXCLUDED.books, role = EXCLUDED.role, party_id = EXCLUDED.party_id,
          revoked_by = NULL, revoked_at = NULL
        RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
      const member = toMember(r!, keys);
      if (!prev || prev.status !== "active") {
        await this.audit(tx, tenant, by, [{ type: "MemberAdded", data: { principal: member.principal, role: member.role, books: member.books,
          source: member.source, displayName: member.displayName, reactivated: !!prev, ...(member.partyId ? { partyId: member.partyId } : {}) } }]);
      } else if (!sameBooks(prev.books, member.books) || prev.role !== member.role || (prev.party_id ?? null) !== member.partyId) {
        await this.audit(tx, tenant, by, [{ type: "MemberRoleChanged", data: { principal: member.principal, role: member.role, books: member.books,
          previousRole: prev.role, previousBooks: prev.books } }]);
        // FIN-MDM-04: approvals this member (or anyone holding a delegation from them) recorded no longer stand.
        await this.authorityChanged(tx, tenant, { approvers: [member.principal, ...(await this.authority.delegatesOf(tx, tenant, member.principal))],
          books: null, reason: `${member.principal} changed role or book scope` });
      }
      return member;
    });
  }

  /** MCP grants from configuration become agent members limited to their book (A12). */
  async syncAgentGrants(grants: { tenant: string; book: string; principal: string }[]) {
    const byKey = new Map<string, { tenant: string; principal: string; books: Set<string> }>();
    for (const g of grants) {
      const k = `${g.tenant}\u0000${g.principal}`;
      const e = byKey.get(k) ?? { tenant: g.tenant, principal: g.principal, books: new Set<string>() };
      e.books.add(g.book); byKey.set(k, e);
    }
    for (const g of byKey.values()) await this.addMember(g.tenant, "config", { principal: g.principal, books: [...g.books], source: "config" });
  }

  async revoke(tenant: string, by: string, principal: string) {
    this.guestCannot(tenant, by, "remove members");
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [m] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
        WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
      if (!m) throw new IdentityError("not_found", `no active member ${principal}`, 404);
      if (m.role === "superuser") await this.keepOneSuperuser(tx, tenant);
      await tx`UPDATE identity.members SET status = 'revoked', revoked_by = ${by}, revoked_at = now() WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      await this.audit(tx, tenant, by, [{ type: "MemberRemoved", data: { principal } }]);
      // FIN-MDM-04/05: their approvals (and their delegates') no longer stand, and plans they saved are stale.
      await this.authorityChanged(tx, tenant, { approvers: [principal, ...(await this.authority.delegatesOf(tx, tenant, principal))],
        books: null, stalePreparedBy: [principal], reason: `${principal} was removed from the workspace` });
    });
  }

  /**
   * A one-time enrolment code for a new member (or, from operator tooling, for the owner of an
   * existing workspace that predates passkeys). Only the hash is stored.
   */
  async invite(tenant: string, by: string, input: { role: PersonRole | LegacyRole; displayName: string; books?: string[] | null; principal?: string; ttlHours?: number; partyId?: string | null }) {
    const i = { ...input, role: (LEGACY_ALIASES[input.role] ?? input.role) as PersonRole };
    if (!isPersonRole(i.role)) throw new IdentityError("bad_role", `unknown role ${i.role}`);
    // New principals use the new prefixes; an explicit legacy principal (operator tooling re-inviting
    // someone whose history is under owner:<name>) is accepted when its prefix is an alias of the role.
    const principal = i.principal ?? `${i.role}:${slug(i.displayName) || i.role}`;
    if (principal === GUEST_PRINCIPAL && this.guestWorkspaces.includes(tenant)) throw new IdentityError("bad_principal", `${GUEST_PRINCIPAL} is this demo workspace's shared guest account: choose another name`);
    if (!prefixMatchesRole(principal, i.role) || !Principal.safeParse(principal).success) throw new IdentityError("bad_principal", `principal ${principal} must be ${i.role}:<name>`);
    const partyId = this.partyFor(i.role, i.partyId);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(this.now() + (i.ttlHours ?? ENROLMENT_TTL_HOURS) * 3600_000);
    const keys = await this.store.keys(tenant), hash = sha(token);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [exists] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
      if (exists) throw new IdentityError("member_exists", `${principal} is already a member (to restore access for someone who lost their passkeys, an operator runs identity-cli recover)`, 409);
      await this.assertSeat(tx, tenant, i.role, "reserve");
      await tx`INSERT INTO identity.enrolments (tenant_id, token_hash, principal, role, books, display_name, created_by, expires_at, party_id)
        VALUES (${tenant}, ${hash}, ${principal}, ${i.role}, ${i.books ?? null}, ${keys.seal(i.displayName, enrolmentNameCtx(hash))}, ${by}, ${expiresAt}, ${partyId})`;
      await this.audit(tx, tenant, by, [{ type: "InvitationIssued", data: { invitation: hash, principal, role: i.role, books: i.books ?? null, expiresAt: expiresAt.toISOString(),
        ...(partyId ? { partyId } : {}) } }]);
    });
    return { token, principal, role: i.role, books: i.books ?? null, partyId, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Account recovery (design 16.4), operator tooling only: a one-time code with which an EXISTING
   * active member who lost access registers a new passkey for the same principal (same role, books
   * and maker-checker history). Audited: RecoveryIssued now, RecoveryCompleted when redeemed. With
   * `revokeExisting` (the default) redeeming it revokes the member's other passkeys, and so the
   * sessions bound to them. Only the code's hash is stored.
   */
  async recover(tenant: string, by: string, principal: string, i: { reason: string; ttlHours?: number; revokeExisting?: boolean }) {
    this.guestCannot(tenant, by, "recover anyone's access");
    const reason = i.reason.trim();
    if (reason.length < 3) throw new IdentityError("bad_reason", "say why access is being recovered");
    const revokeExisting = i.revokeExisting ?? true;
    const keys = await this.store.keys(tenant);
    const r = await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      return this.issueRecovery(tx, keys, tenant, by, principal, { reason, ttlMs: (i.ttlHours ?? 24) * 3600_000, revokeExisting, channel: "operator" });
    });
    return { token: r.token, principal, revokeExisting, expiresAt: r.expiresAt };
  }

  /**
   * The recovery enrolment itself, in the caller's transaction (tenant lock held): the operator's
   * `recover` and ORG-07's reset by email both issue it. Earlier recovery codes for the principal
   * stop working; only the code's hash is stored.
   */
  private async issueRecovery(tx: TransactionSql, keys: TenantKeys, tenant: string, by: string, principal: string,
    i: { reason: string; ttlMs: number; revokeExisting: boolean; channel: "operator" | "email" }) {
    const token = randomBytes(24).toString("base64url"), hash = sha(token);
    const expiresAt = new Date(this.now() + i.ttlMs);
    const [m] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
      WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
    if (!m || m.role === "agent") throw new IdentityError("not_found", `no active member ${principal} to recover (invite new people instead)`, 404);
    const name = openName(keys, m.display_name, memberNameCtx(principal));
    // Outstanding recovery codes for this principal stop working: only the newest one counts.
    await tx`UPDATE identity.enrolments SET used_at = now() WHERE tenant_id = ${tenant} AND principal = ${principal} AND purpose = 'recovery' AND used_at IS NULL`;
    await tx`INSERT INTO identity.enrolments (tenant_id, token_hash, principal, role, books, display_name, created_by, expires_at, purpose, revoke_existing, recovery_channel)
      VALUES (${tenant}, ${hash}, ${principal}, ${m.role}, ${m.books}, ${keys.seal(name, enrolmentNameCtx(hash))}, ${by}, ${expiresAt}, 'recovery', ${i.revokeExisting}, ${i.channel})`;
    await this.audit(tx, tenant, by, [{ type: "RecoveryIssued", data: { invitation: hash, principal, reason: i.reason, revokeExisting: i.revokeExisting,
      expiresAt: expiresAt.toISOString(), ...(i.channel === "email" ? { channel: "email" as const } : {}) } }]);
    return { token, expiresAt: expiresAt.toISOString(), displayName: name };
  }

  async settings(tenant: string, tx?: TransactionSql): Promise<SeparationSettings> {
    const q = (t: TransactionSql) => t<{ solo_owner: boolean; sod_limit_paise: string | null; require_two_authenticators: boolean; email_recovery: boolean; self_approve_fallback: boolean; require_second_approver: boolean }[]>`
      SELECT solo_owner, sod_limit_paise::text, require_two_authenticators, email_recovery, self_approve_fallback, require_second_approver FROM identity.settings WHERE tenant_id = ${tenant}`;
    const [r] = tx ? await q(tx) : await this.store.tenantTx(tenant, q);
    const solo = r?.solo_owner ?? false;
    return { soloSuperuser: solo, soloOwner: solo, sodLimitPaise: r?.sod_limit_paise ?? null, requireTwoAuthenticators: r?.require_two_authenticators ?? false,
      emailRecovery: r?.email_recovery ?? true, selfApproveFallback: r?.self_approve_fallback ?? true, requireSecondApprover: r?.require_second_approver ?? false };
  }

  /** Design 7.3: has the owner allowed this tenant's history to be used for offline policy optimisation? */
  async optimisationOptIn(tenant: string, tx?: TransactionSql): Promise<boolean> {
    const q = (t: TransactionSql) => t<{ optimisation_opt_in: boolean }[]>`
      SELECT optimisation_opt_in FROM identity.settings WHERE tenant_id = ${tenant}`;
    const [r] = tx ? await q(tx) : await this.store.tenantTx(tenant, q);
    return r?.optimisation_opt_in ?? false;
  }

  /** Opt the tenant in to (or out of) offline policy optimisation. Superusers only (authority.manage: a data-use decision, not an admin setting); recorded in the identity stream. */
  async setOptimisationOptIn(tenant: string, by: string, optIn: boolean): Promise<boolean> {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "authority.manage", { allBooks: true }, tx);
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<{ optimisation_opt_in: boolean }[]>`SELECT optimisation_opt_in FROM identity.settings WHERE tenant_id = ${tenant}`;
      await tx`INSERT INTO identity.settings (tenant_id, updated_by, optimisation_opt_in, optimisation_opt_in_by, optimisation_opt_in_at)
        VALUES (${tenant}, ${by}, ${optIn}, ${by}, now())
        ON CONFLICT (tenant_id) DO UPDATE SET optimisation_opt_in = EXCLUDED.optimisation_opt_in, optimisation_opt_in_by = EXCLUDED.optimisation_opt_in_by,
          optimisation_opt_in_at = now(), updated_by = EXCLUDED.updated_by, updated_at = now()`;
      await this.audit(tx, tenant, by, [{ type: "OptimisationOptInChanged", data: { optIn, previous: prev ? prev.optimisation_opt_in : null } }]);
    });
    return this.optimisationOptIn(tenant);
  }

  /**
   * `requireTwoAuthenticators` left out keeps its current value. The single-superuser exception is
   * `soloSuperuser`; the earlier name `soloOwner` is accepted too (the event keeps `soloOwner`,
   * as recorded in sealed history).
   */
  async setSettings(tenant: string, by: string, input: Separation) {
    if (input.soloSuperuser !== undefined && input.soloOwner !== undefined && input.soloSuperuser !== input.soloOwner)
      throw new IdentityError("bad_settings", "soloSuperuser and its earlier name soloOwner disagree");
    const s = { soloOwner: input.soloSuperuser ?? input.soloOwner ?? false, sodLimitPaise: input.sodLimitPaise, requireTwoAuthenticators: input.requireTwoAuthenticators };
    if (s.sodLimitPaise !== null && !/^\d+$/.test(s.sodLimitPaise)) throw new IdentityError("bad_limit", "limit must be whole paise");
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<{ solo_owner: boolean; sod_limit_paise: string | null; require_two_authenticators: boolean; email_recovery: boolean; self_approve_fallback: boolean; require_second_approver: boolean }[]>`
        SELECT solo_owner, sod_limit_paise::text, require_two_authenticators, email_recovery, self_approve_fallback, require_second_approver FROM identity.settings WHERE tenant_id = ${tenant}`;
      const two = s.requireTwoAuthenticators ?? prev?.require_two_authenticators ?? false;
      const emailRecovery = input.emailRecovery ?? prev?.email_recovery ?? true;
      const fallback = input.selfApproveFallback ?? prev?.self_approve_fallback ?? true;
      const second = input.requireSecondApprover ?? prev?.require_second_approver ?? false;
      await tx`
        INSERT INTO identity.settings (tenant_id, solo_owner, sod_limit_paise, require_two_authenticators, email_recovery, self_approve_fallback, require_second_approver, updated_by)
        VALUES (${tenant}, ${s.soloOwner}, ${s.sodLimitPaise}, ${two}, ${emailRecovery}, ${fallback}, ${second}, ${by})
        ON CONFLICT (tenant_id) DO UPDATE SET solo_owner = EXCLUDED.solo_owner, sod_limit_paise = EXCLUDED.sod_limit_paise,
          require_two_authenticators = EXCLUDED.require_two_authenticators, email_recovery = EXCLUDED.email_recovery,
          self_approve_fallback = EXCLUDED.self_approve_fallback, require_second_approver = EXCLUDED.require_second_approver,
          updated_by = EXCLUDED.updated_by, updated_at = now()`;
      await this.audit(tx, tenant, by, [{ type: "SettingsChanged", data: { soloOwner: s.soloOwner, sodLimitPaise: s.sodLimitPaise, requireTwoAuthenticators: two, emailRecovery,
        selfApproveFallback: fallback, requireSecondApprover: second,
        previous: prev ? { soloOwner: prev.solo_owner, sodLimitPaise: prev.sod_limit_paise, requireTwoAuthenticators: prev.require_two_authenticators,
          emailRecovery: prev.email_recovery, selfApproveFallback: prev.self_approve_fallback, requireSecondApprover: prev.require_second_approver } : null } }]);
    });
    return this.settings(tenant);
  }

  /** Skill availability never grants a financial action or source-export permission. */
  async skillModes(tenant: string) {
    return this.store.tenantTx(tenant, tx => tx<{ skill_id: string; content_digest: string; mode: "approve" | "deny" | "auto"; revision: number }[]>`
      SELECT skill_id, content_digest, mode, revision FROM identity.skill_modes WHERE tenant_id = ${tenant}`);
  }

  async setSkillMode(tenant: string, by: string, skill: string, digest: string, mode: "approve" | "deny" | "auto", expected: number) {
    await this.authorize(tenant, by, "settings.manage", { allBooks: true });
    if (!/^[a-f0-9]{64}$/.test(digest) || !["approve", "deny", "auto"].includes(mode) || !Number.isSafeInteger(expected) || expected < 0)
      throw new IdentityError("invalid_skill_mode", "Invalid skill settings");
    return this.store.tenantTx(tenant, async tx => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "settings.manage", { allBooks: true }, tx);
      const [previous] = await tx<{ revision: number }[]>`SELECT revision FROM identity.skill_modes WHERE tenant_id=${tenant} AND skill_id=${skill}`;
      if ((previous?.revision ?? 0) !== expected) throw new IdentityError("stale_skill_mode", "Skill settings changed; refresh and try again", 409);
      await tx`INSERT INTO identity.skill_modes (tenant_id,skill_id,content_digest,mode,revision,updated_by)
        VALUES (${tenant},${skill},${digest},${mode},${expected + 1},${by})
        ON CONFLICT (tenant_id,skill_id) DO UPDATE SET content_digest=EXCLUDED.content_digest,mode=EXCLUDED.mode,
          revision=EXCLUDED.revision,updated_by=EXCLUDED.updated_by,updated_at=now()`;
      await this.audit(tx, tenant, by, [{ type: "SkillModeChanged", data: { skillId: skill, digest, mode, revision: expected + 1 } }]);
      return { mode, revision: expected + 1 };
    });
  }

  async requestSkillUse(tenant: string, by: string, book: string, skill: string, digest: string, task: string) {
    await this.authorize(tenant, by, "read", { book });
    return this.store.tenantTx(tenant, async tx => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "read", { book }, tx);
      const [policy] = await tx<{ mode: string; revision: number; content_digest: string }[]>`
        SELECT mode,revision,content_digest FROM identity.skill_modes WHERE tenant_id=${tenant} AND skill_id=${skill}`;
      if (!policy || policy.mode === "deny" || policy.content_digest !== digest) return { decision: "denied" as const };
      const id = randomBytes(16).toString("hex"), decision = policy.mode === "auto" ? "approved" : "pending";
      await tx`INSERT INTO identity.skill_uses (tenant_id,request_id,book_id,task_id,skill_id,content_digest,mode_revision,requested_by,decision,expires_at)
        VALUES (${tenant},${id},${book},${task},${skill},${digest},${policy.revision},${by},${decision},now()+interval '15 minutes')`;
      await this.audit(tx, tenant, by, [{ type: "SkillUseRequested", data: { requestId: id, bookId: book, taskId: task, skillId: skill, digest, decision } }]);
      return { requestId: id, decision, sourceSubmissionAllowed: false, financialAuthorityGranted: false };
    });
  }

  async pendingSkillUses(tenant: string) {
    return this.store.tenantTx(tenant, tx => tx<{ request_id: string; requested_by: string; book_id: string; task_id: string; skill_id: string }[]>`
      SELECT request_id,requested_by,book_id,task_id,skill_id FROM identity.skill_uses
      WHERE tenant_id=${tenant} AND decision='pending' AND expires_at>now() ORDER BY created_at LIMIT 100`);
  }

  async decideSkillUse(tenant: string, by: string, id: string, approve: boolean) {
    await this.authorize(tenant, by, "settings.manage", { allBooks: true });
    return this.store.tenantTx(tenant, async tx => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "settings.manage", { allBooks: true }, tx);
      const changed = await tx`UPDATE identity.skill_uses SET decision=${approve ? "approved" : "denied"},decided_by=${by}
        WHERE tenant_id=${tenant} AND request_id=${id} AND decision='pending' AND expires_at>now() RETURNING request_id`;
      if (!changed.length) throw new IdentityError("skill_request_unavailable", "Skill request expired or already decided", 409);
      await this.audit(tx, tenant, by, [{ type: "SkillUseDecided", data: { requestId: id, approved: approve } }]);
      return { decision: approve ? "approved" : "denied" };
    });
  }

  async consumeSkillUse(tenant: string, by: string, book: string, id: string, digest: string) {
    await this.authorize(tenant, by, "read", { book });
    return this.store.tenantTx(tenant, async tx => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "read", { book }, tx);
      const [request] = await tx<{ skill_id: string; task_id: string }[]>`
        UPDATE identity.skill_uses u SET decision='consumed'
        FROM identity.skill_modes m WHERE u.tenant_id=${tenant} AND u.request_id=${id} AND u.book_id=${book}
          AND u.requested_by=${by} AND u.content_digest=${digest} AND u.decision='approved' AND u.expires_at>now()
          AND m.tenant_id=u.tenant_id AND m.skill_id=u.skill_id AND m.content_digest=u.content_digest
          AND m.revision=u.mode_revision AND m.mode<>'deny' RETURNING u.skill_id,u.task_id`;
      if (!request) throw new IdentityError("skill_use_denied", "Skill use is not approved for this request, version and book", 403);
      await this.audit(tx, tenant, by, [{ type: "SkillUseConsumed", data: { requestId: id, bookId: book, skillId: request.skill_id, taskId: request.task_id } }]);
      return { skillId: request.skill_id, taskId: request.task_id, digest, sourceSubmissionAllowed: false, financialAuthorityGranted: false };
    });
  }

  // ---------------------------------------------------------------- organisation settings
  /** The organisation profile and its version, or null when none was saved yet (every member may read it: menus and reports need it). */
  async organisation(tenant: string, tx?: TransactionSql): Promise<{ profile: OrganisationProfile; version: number; updatedBy: string; updatedAt: string } | null> {
    const read = async (t: TransactionSql) => (await t<{ profile: string; version: number; updated_by: string; updated_at: Date }[]>`
      SELECT profile, version, updated_by, updated_at FROM identity.organisation WHERE tenant_id = ${tenant}`)[0];
    const r = tx ? await read(tx) : await this.store.tenantTx(tenant, read);
    if (!r) return null;
    const keys = await this.store.keys(tenant);
    return { profile: OrganisationProfile.parse(JSON.parse(keys.openText(r.profile, organisationProfileCtx(tenant)))), version: r.version,
      updatedBy: r.updated_by, updatedAt: r.updated_at.toISOString() };
  }

  /**
   * ORG-14: asked at setup, so a second workspace for the same firm is not opened by mistake. Looks only at
   * workspaces where this person's own confirmed address is also confirmed, so it can never tell anyone about
   * another customer's firm. Answers that workspace's legal name, or null.
   */
  async sameFirm(tenant: string, principal: string, legalName: string): Promise<string | null> {
    const wanted = firmKey(legalName);
    if (!wanted) return null;
    const email = await this.emailRecovery.addressOf(tenant, principal);
    if (!email) return null;
    for (const other of await this.signups.confirmedElsewhere(tenant, email)) {
      const name = (await this.organisation(other).catch(() => null))?.profile.identity.legalName;
      if (name && firmKey(name) === wanted) return name;
    }
    return null;
  }

  /**
   * Save the organisation profile. `expectedVersion` (0 for the first save) refuses a save made over
   * someone else's newer one. Identity, registration and contact details need settings.manage or
   * account.close; the organisation type, territory, framework and modules shape the books and the
   * reports, so they need account.close (superuser, controller), as the book framework does.
   */
  async setOrganisation(tenant: string, by: string, input: OrganisationProfileInput, expectedVersion: number) {
    const parsed = OrganisationProfile.safeParse(input);
    if (!parsed.success) throw new IdentityError("bad_profile", parsed.error.issues.map((i) => `${i.path.join(".") || "profile"}: ${i.message}`).join("; "), 422);
    const profile = parsed.data;
    const problems = profileProblems(profile);
    if (problems.length) throw new IdentityError("bad_profile", problems.join("; "), 422);
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const prev = await this.organisation(tenant, tx);
      if ((prev?.version ?? 0) !== expectedVersion)
        throw new IdentityError("version_conflict", "the organisation settings were changed by someone else since you opened them: reload and apply your change again", 409);
      const structural = (p: OrganisationProfile) => ({ orgType: p.identity.orgType, territory: p.reporting.territory, framework: p.reporting.framework,
        fiscalYearStartMonth: p.reporting.fiscalYearStartMonth, modules: [...p.modules].sort() });
      const structureChanged = !prev || JSON.stringify(structural(prev.profile)) !== JSON.stringify(structural(profile));
      const member = await this.member(tenant, by, tx);
      const allowed = member && member.status === "active" && (structureChanged ? can(member.role, "account.close")
        : can(member.role, "settings.manage") || can(member.role, "account.close"));
      if (!allowed) throw new IdentityError("forbidden", structureChanged
        ? "only a superuser or controller can set the organisation type, territory, framework, fiscal year or modules"
        : "your role cannot change organisation settings", 403);
      // Older clients omit branding. Only an explicit edit may replace these fields.
      profile.reportBrand ??= prev?.profile.reportBrand;
      if (profile.reportBrandEditor === undefined) profile.reportBrandEditor = prev?.profile.reportBrandEditor;
      if (member.books !== null && (profile.reportBrandEditor !== prev?.profile.reportBrandEditor ||
          JSON.stringify(profile.reportBrand) !== JSON.stringify(prev?.profile.reportBrand)))
        throw denied("Tenant-wide branding requires access to all books");
      return this.saveOrganisation(tx, tenant, by, profile, prev, keys);
    });
  }

  async reportBrand(tenant: string) {
    const saved = await this.organisation(tenant);
    return { organisation: saved?.profile.identity.tradeName || saved?.profile.identity.legalName || tenant,
      brand: saved?.profile.reportBrand ?? DEFAULT_REPORT_BRAND, version: saved?.version ?? 0 };
  }

  /** The administrator's named MCP writer can edit presentation only. Check delegation and version under the tenant lock. */
  async updateReportBrand(tenant: string, book: string, by: string, input: unknown) {
    const { expectedVersion, changes } = BrandUpdate.parse(input);
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const prev = await this.organisation(tenant, tx);
      const member = await this.member(tenant, by, tx);
      if (!prev || member?.role !== "agent" || !inScope(member, book) || prev.profile.reportBrandEditor !== by)
        throw denied("This agent is not the tenant's designated report brand editor");
      if (prev.version !== expectedVersion) throw new IdentityError("version_conflict", "Read the current brand before saving changes", 409);
      const brand = ReportBrand.parse({ ...(prev.profile.reportBrand ?? DEFAULT_REPORT_BRAND), ...changes });
      const saved = await this.saveOrganisation(tx, tenant, by, { ...prev.profile, reportBrand: brand }, prev, keys);
      return { brand, version: saved.version };
    });
  }

  private async saveOrganisation(tx: TransactionSql, tenant: string, by: string, profile: OrganisationProfile,
    prev: Awaited<ReturnType<Identity["organisation"]>>, keys: TenantKeys) {
    const changed = prev ? (Object.keys(profile) as (keyof OrganisationProfile)[]).filter((k) => JSON.stringify(prev.profile[k]) !== JSON.stringify(profile[k])) : Object.keys(profile);
    if (prev && !changed.length) return prev;
    const version = (prev?.version ?? 0) + 1;
    await tx`INSERT INTO identity.organisation (tenant_id, profile, version, updated_by)
      VALUES (${tenant}, ${keys.seal(JSON.stringify(profile), organisationProfileCtx(tenant))}, ${version}, ${by})
      ON CONFLICT (tenant_id) DO UPDATE SET profile = EXCLUDED.profile, version = EXCLUDED.version, updated_by = EXCLUDED.updated_by, updated_at = now()`;
    const head = (p: OrganisationProfile) => ({ orgType: p.identity.orgType, territory: p.reporting.territory, framework: p.reporting.framework, modules: p.modules });
    await this.audit(tx, tenant, by, [{ type: "OrganisationProfileChanged", data: { version, changed, ...head(profile), previous: prev ? head(prev.profile) : null } }]);
    return (await this.organisation(tenant, tx))!;
  }

  /** The seat licence and how many seats are taken or reserved by open invitations (members.read, checked by the caller). */
  async licence(tenant: string, tx?: TransactionSql): Promise<Licence> {
    const read = async (t: TransactionSql) => {
      const [l] = await t<{ seats: number | null; plan: string | null; valid_until: string | null; grace_days: number; source: LicenceSource; licence_id: string | null; issued_at: Date; features: PremiumFeature[] }[]>`
        SELECT features, seats, plan, to_char(valid_until, 'YYYY-MM-DD') AS valid_until, grace_days, source, licence_id, issued_at FROM identity.licences WHERE tenant_id = ${tenant}`;
      const members = await t<{ role: string }[]>`SELECT role FROM identity.members WHERE tenant_id = ${tenant} AND status = 'active'`;
      const invites = await t<{ role: string }[]>`SELECT role FROM identity.enrolments
        WHERE tenant_id = ${tenant} AND used_at IS NULL AND expires_at > now() AND purpose = 'enrol'`;
      return { seats: l?.seats ?? null, plan: l?.plan ?? null, validUntil: l?.valid_until ?? null,
        used: members.filter((m) => takesSeat(m.role)).length, reserved: invites.filter((i) => takesSeat(LEGACY_ALIASES[i.role] ?? i.role)).length,
        features: PremiumFeatures.parse(l?.features ?? []), graceDays: l?.grace_days ?? 0, source: l?.source ?? null, licenceId: l?.licence_id ?? null, issuedAt: l?.issued_at.toISOString() ?? null };
    };
    return tx ? read(tx) : this.store.tenantTx(tenant, read);
  }

  /**
   * Platform operator only: identity-cli licence, or the platform console of an operator bound in
   * KUBER_PLATFORM_OPERATORS acting on ANOTHER workspace. Never reachable from the workspace's own settings.
   */
  async setLicence(tenant: string, by: string, l: { seats: number | null; plan?: string | null; validUntil?: string | null; graceDays?: number; features?: PremiumFeature[] },
    note: { operator?: string; reason?: string } = {}): Promise<Licence> {
    if (l.seats !== null && !(Number.isInteger(l.seats) && l.seats > 0)) throw new IdentityError("bad_seats", "seats must be a whole number above zero, or none for no limit");
    if (l.validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(l.validUntil)) throw new IdentityError("bad_date", "validUntil must be YYYY-MM-DD");
    const graceDays = l.graceDays ?? 0;
    if (!(Number.isInteger(graceDays) && graceDays >= 0 && graceDays <= MAX_GRACE_DAYS)) throw new IdentityError("bad_grace", `the renewal window is 0 to ${MAX_GRACE_DAYS} days`);
    return this.writeLicence(tenant, by, { seats: l.seats, plan: l.plan ?? null, validUntil: l.validUntil ?? null, graceDays, source: "operator",
      features: PremiumFeatures.parse(l.features ?? []), licenceId: null, keyId: null, key: null, issuedAt: new Date(this.now()) }, note);
  }

  /**
   * ORG-03: apply a licence key signed by the Q-Kuber provider (settings.manage, checked by the caller).
   * Refused when the signature does not verify against a trusted key, when it names another
   * workspace, when its renewal window has already closed, or when it is not newer than the
   * licence in force (no rollback to an older key with more seats).
   */
  async applyLicenceKey(tenant: string, by: string, key: string): Promise<Licence> {
    let p;
    try { p = verifyLicenceKey(key, this.o.licencePublicKeys ?? licencePublicKeysFromEnv()); }
    catch (e) { if (e instanceof LicenceKeyError) throw new IdentityError(e.code, e.message, e.code === "licence_keys_unconfigured" ? 503 : 400); throw e; }
    if (p.tenant !== tenant) throw new IdentityError("licence_other_workspace", `this licence is for workspace ${p.tenant}, not ${tenant}`);
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (licenceState({ seats: p.seats, validUntil: p.validUntil, graceDays: p.graceDays, source: "key" }, today) === "expired")
      throw new IdentityError("licence_key_expired", `this licence ended on ${p.validUntil}: ask your Q-Kuber provider for a renewal`);
    return this.writeLicence(tenant, by, { seats: p.seats, plan: p.plan, validUntil: p.validUntil, graceDays: p.graceDays, source: "key",
      features: p.v === 2 ? p.features : [], licenceId: p.licenceId, keyId: p.kid, key: key.trim(), issuedAt: new Date(p.issuedAt) }, {});
  }

  /** What a licence key says and whether it would apply here, without applying it. */
  inspectLicenceKey(tenant: string, key: string) {
    let p;
    try { p = decodeLicenceKey(key); } catch (e) { if (e instanceof LicenceKeyError) throw new IdentityError(e.code, e.message); throw e; }
    let problem: string | null = null;
    try { verifyLicenceKey(key, this.o.licencePublicKeys ?? licencePublicKeysFromEnv()); } catch (e) { problem = e instanceof Error ? e.message : String(e); }
    if (!problem && p.tenant !== tenant) problem = `this licence is for workspace ${p.tenant}, not ${tenant}`;
    return { licence: p, verified: problem === null, problem };
  }

  private async writeLicence(tenant: string, by: string, n: { seats: number | null; plan: string | null; validUntil: string | null; graceDays: number;
    source: LicenceSource; features: PremiumFeature[]; licenceId: string | null; keyId: string | null; key: string | null; issuedAt: Date }, note: { operator?: string; reason?: string }): Promise<Licence> {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const prev = await this.licence(tenant, tx);
      const [had] = await tx<{ issued_at: Date; licence_id: string | null }[]>`SELECT issued_at, licence_id FROM identity.licences WHERE tenant_id = ${tenant}`;
      if (n.source === "key" && had && (had.licence_id === n.licenceId || had.issued_at.getTime() >= n.issuedAt.getTime()))
        throw new IdentityError("licence_key_stale", had.licence_id === n.licenceId ? "this licence is already applied" : "this licence key is older than the licence in force: use the newest key your Q-Kuber provider sent", 409);
      await tx`INSERT INTO identity.licences (tenant_id, seats, plan, valid_until, set_by, grace_days, source, licence_id, key_id, licence_key, issued_at, features)
        VALUES (${tenant}, ${n.seats}, ${n.plan}, ${n.validUntil}, ${by}, ${n.graceDays}, ${n.source}, ${n.licenceId}, ${n.keyId}, ${n.key}, ${n.issuedAt}, ${tx.json(n.features)})
        ON CONFLICT (tenant_id) DO UPDATE SET seats = EXCLUDED.seats, plan = EXCLUDED.plan, valid_until = EXCLUDED.valid_until, set_by = EXCLUDED.set_by, set_at = now(),
          grace_days = EXCLUDED.grace_days, source = EXCLUDED.source, licence_id = EXCLUDED.licence_id, key_id = EXCLUDED.key_id,
          licence_key = EXCLUDED.licence_key, issued_at = EXCLUDED.issued_at, features = EXCLUDED.features`;
      await this.audit(tx, tenant, by, [{ type: "LicenceSet", data: { features: n.features, seats: n.seats, plan: n.plan, validUntil: n.validUntil, source: n.source,
        graceDays: n.graceDays, licenceId: n.licenceId, issuedAt: n.issuedAt.toISOString(), keyId: n.keyId,
        ...(note.operator ? { operator: note.operator } : {}), ...(note.reason ? { reason: note.reason } : {}),
        previous: had ? { features: prev.features ?? [], seats: prev.seats, plan: prev.plan, validUntil: prev.validUntil, licenceId: prev.licenceId ?? null } : null } }]);
    });
    return this.licence(tenant);
  }

  /** Checked again inside every premium write, including in-process/tool calls.
   * The identity lock serializes grants/revocations with the entire caller transaction.
   */
  async assertFeature(tenant: string, feature: PremiumFeature, tx: TransactionSql): Promise<void> {
    await this.lockTenant(tx, tenant);
    const access = featureAccess(await this.licence(tenant, tx), feature, new Date(this.now()).toISOString().slice(0, 10));
    const name = feature === "quantum" ? "Quantum" : "Valuation & Risk";
    if (!access.enabled) throw new IdentityError("premium_required",
      access.reason === "expired" ? `Renew ${name} Premium to start new work.` : `${name} requires a premium licence.`, 402);
  }

  /** Every licence change in the workspace's identity stream, newest first (members.read, checked by the caller). */
  /** A consented request to be contacted about Premium, sealed in the workspace's identity stream. */
  async recordPremiumEnquiry(tenant: string, by: string, e: { feature: string; name: string; email: string; message?: string; consent: true }): Promise<void> {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      await this.audit(tx, tenant, by, [{ type: "PremiumEnquiryRecorded", data: e }]);
    });
  }

  /** The enquiries a workspace's people sent, newest first (operator: identity-cli enquiries). */
  async premiumEnquiries(tenant: string): Promise<{ at: string; by: string; feature: string; name: string; email: string; message?: string }[]> {
    const events = await this.store.readStream(tenant, identityStream(tenant));
    return events.filter((e) => e.type === "PremiumEnquiryRecorded").reverse().map((e) => {
      const d = e.data as { feature: string; name: string; email: string; message?: string };
      return { at: e.recordedAt, by: e.meta.principal, feature: d.feature, name: d.name, email: d.email, ...(d.message ? { message: d.message } : {}) };
    });
  }

  async licenceHistory(tenant: string): Promise<{ at: string; by: string; seats: number | null; plan: string | null; validUntil: string | null;
    source: LicenceSource; licenceId: string | null; graceDays: number; operator: string | null; reason: string | null }[]> {
    const events = await this.store.readStream(tenant, identityStream(tenant));
    return events.filter((e) => e.type === "LicenceSet").reverse().map((e) => {
      const d = e.data as { seats: number | null; plan: string | null; validUntil: string | null; source?: LicenceSource; licenceId?: string | null;
        graceDays?: number; operator?: string; reason?: string };
      return { at: e.recordedAt, by: e.meta.principal, seats: d.seats, plan: d.plan, validUntil: d.validUntil, source: d.source ?? "operator",
        licenceId: d.licenceId ?? null, graceDays: d.graceDays ?? 0, operator: d.operator ?? null, reason: d.reason ?? null };
    });
  }

  /** Platform console: every workspace this deployment holds, with its licence and seat use (system scope; routing data only). */
  async platformWorkspaces(): Promise<PlatformWorkspace[]> {
    const tenants = (await this.store.systemTx((tx) => tx<{ tenant_id: string }[]>`
      SELECT tenant_id FROM identity.members UNION SELECT tenant_id FROM identity.licences ORDER BY 1 LIMIT 1000`)).map((r) => r.tenant_id);
    const out: PlatformWorkspace[] = [];
    for (const tenant of tenants) {
      const [licence, org, members] = await Promise.all([this.licence(tenant), this.organisation(tenant).catch(() => null),
        this.store.tenantTx(tenant, (tx) => tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.members WHERE tenant_id = ${tenant} AND status = 'active'`)]);
      out.push({ tenant, name: org?.profile.identity.legalName ?? null, licence, members: members[0]?.n ?? 0 });
    }
    return out;
  }

  /** ORG-06: tools a System Owner switched off for this workspace. */
  async toolSwitches(tenant: string): Promise<{ tool: string; disabled: boolean; reason: string | null; updatedBy: string; updatedAt: string }[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ tool: string; disabled: boolean; reason: string | null; updated_by: string; updated_at: Date }[]>`
      SELECT tool, disabled, reason, updated_by, updated_at FROM identity.tool_switches WHERE tenant_id = ${tenant} ORDER BY tool`);
    return rows.map((r) => ({ tool: r.tool, disabled: r.disabled, reason: r.reason, updatedBy: r.updated_by, updatedAt: r.updated_at.toISOString() }));
  }

  async toolDisabled(tenant: string, tool: string): Promise<boolean> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ disabled: boolean }[]>`
      SELECT disabled FROM identity.tool_switches WHERE tenant_id = ${tenant} AND tool = ${tool}`);
    return r?.disabled ?? false;
  }

  /** agent.system, checked by the caller; which tools may be switched is the caller's (register) check. */
  async setToolSwitch(tenant: string, by: string, tool: string, disabled: boolean, reason: string | null) {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool)) throw new IdentityError("bad_tool", "not a tool name");
    if (disabled && !reason?.trim()) throw new IdentityError("reason_required", "say why the tool is switched off: the reason is recorded");
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<{ disabled: boolean }[]>`SELECT disabled FROM identity.tool_switches WHERE tenant_id = ${tenant} AND tool = ${tool}`;
      await tx`INSERT INTO identity.tool_switches (tenant_id, tool, disabled, reason, updated_by) VALUES (${tenant}, ${tool}, ${disabled}, ${reason?.trim() || null}, ${by})
        ON CONFLICT (tenant_id, tool) DO UPDATE SET disabled = EXCLUDED.disabled, reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by, updated_at = now()`;
      await this.audit(tx, tenant, by, [{ type: "ToolSwitchChanged", data: { tool, disabled, reason: reason?.trim() || null, previous: prev?.disabled ?? null } }]);
    });
    return this.toolSwitches(tenant);
  }

  /**
   * Refuse a new seat when the licence is full or has expired. `reserving`: an invitation, which
   * must find a free seat after the open invitations; redeeming one of those invitations already
   * holds its seat, so it needs only room among the members.
   */
  private async assertSeat(tx: TransactionSql, tenant: string, role: string, mode: "reserve" | "redeem") {
    if (!takesSeat(role)) return;
    const l = await this.licence(tenant, tx);
    if (licenceState(l, new Date(this.now()).toISOString().slice(0, 10)) === "expired")
      throw new IdentityError("licence_expired", `the workspace licence ended on ${l.validUntil}${l.graceDays ? ` and its ${l.graceDays}-day renewal window has closed` : ""}: renew it to add people`, 402);
    if (l.seats === null) return;
    const full = mode === "reserve" ? seatsFree(l) === 0 : l.used >= l.seats;
    if (full) throw new IdentityError("licence_full", `all ${l.seats} licensed seats are taken (${l.used} members, ${l.reserved} open invitations): remove someone, withdraw an invitation or buy more seats`, 402);
  }

  /** The workspace's AI integration settings (settings.manage, checked by the caller). Never returns the key itself. */
  async adminSettings(tenant: string): Promise<AdminSettings> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{
      has_key: boolean; llm_documents_enabled: boolean; llm_classify_enabled: boolean; llm_model: string | null;
      allow_posted_transaction_edits: boolean;
      llm_processing_approved_by: string | null; llm_processing_approved_at: Date | null; llm_processing_location: string | null;
      agent_tokens_per_day: string | null; agent_stall_rounds: number | null; agent_development_uses_provider: boolean;
    }[]>`
      SELECT anthropic_api_key IS NOT NULL AS has_key, llm_documents_enabled, llm_classify_enabled, llm_model,
        allow_posted_transaction_edits,
        llm_processing_approved_by, llm_processing_approved_at, llm_processing_location, agent_tokens_per_day, agent_stall_rounds, agent_development_uses_provider
      FROM identity.settings WHERE tenant_id = ${tenant}`);
    return {
      hasAnthropicApiKey: r?.has_key ?? false,
      llmDocumentsEnabled: r?.llm_documents_enabled ?? false,
      llmClassifyEnabled: r?.llm_classify_enabled ?? false,
      llmModel: r?.llm_model ?? null,
      allowPostedTransactionEdits: r?.allow_posted_transaction_edits ?? false,
      processingApproval: r?.llm_processing_approved_by
        ? { by: r.llm_processing_approved_by, at: r.llm_processing_approved_at!.toISOString(), location: r.llm_processing_location! }
        : null,
      agentTokensPerDay: r?.agent_tokens_per_day != null ? Number(r.agent_tokens_per_day) : null,
      agentStallRounds: r?.agent_stall_rounds ?? null,
      developmentUsesProvider: r?.agent_development_uses_provider ?? false,
    };
  }

  /**
   * Change the workspace's AI integration settings (settings.manage, checked by the caller — the
   * same non-financial-settings permission as everything else here, not authority.manage: this
   * decides how a document is read, not who approves what).
   *   `apiKey`      string: sealed and replaces the current key. null: removed (both features fall
   *                 back off, whatever their own toggle says). undefined: unchanged.
   *   `approveProcessing`  `{ location }`: records the CALLER (`by`) as approver, now, at that data
   *                 location (TAGOF Domain 12) — never a location or approver the request names for
   *                 someone else. null: withdraws approval. undefined: unchanged.
   * The toggles alone do not turn a feature on: `document-extractor.ts`/`llm-classifier.ts` also
   * require a live processing approval, exactly as the environment-variable version did.
   */
  async updateAdminSettings(tenant: string, by: string, i: {
    apiKey?: string | null; llmDocumentsEnabled?: boolean; llmClassifyEnabled?: boolean; llmModel?: string | null;
    allowPostedTransactionEdits?: boolean;
    approveProcessing?: { location: string } | null;
    agentTokensPerDay?: number | null; agentStallRounds?: number | null; developmentUsesProvider?: boolean;
  }): Promise<AdminSettings> {
    if (i.agentTokensPerDay != null && (!Number.isInteger(i.agentTokensPerDay) || i.agentTokensPerDay < 10_000 || i.agentTokensPerDay > 1_000_000_000))
      throw new IdentityError("bad_agent_limit", "the daily model token allowance must be a whole number from 10,000 to 1,000,000,000");
    if (i.agentStallRounds != null && (!Number.isInteger(i.agentStallRounds) || i.agentStallRounds < 1 || i.agentStallRounds > 20))
      throw new IdentityError("bad_agent_limit", "rounds without progress must be from 1 to 20");
    // One approval may name several places (e.g. "us,in": English speech in the US, Indian languages in India).
    if (i.approveProcessing) {
      const places = [...new Set(i.approveProcessing.location.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean))];
      if (!places.length || places.length > 8 || !places.every((x) => LLM_LOCATION.test(x)))
        throw new IdentityError("bad_location", "data location must be country codes, optionally with a region, separated by commas (in, us, eu-west-1)");
      i = { ...i, approveProcessing: { location: places.join(",") } };
    }
    const keys = await this.store.keys(tenant);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<{
        anthropic_api_key: string | null; llm_documents_enabled: boolean; llm_classify_enabled: boolean; llm_model: string | null;
        allow_posted_transaction_edits: boolean;
        llm_processing_approved_by: string | null; llm_processing_approved_at: Date | null; llm_processing_location: string | null;
        agent_tokens_per_day: string | null; agent_stall_rounds: number | null; agent_development_uses_provider: boolean;
      }[]>`SELECT anthropic_api_key, llm_documents_enabled, llm_classify_enabled, llm_model,
        allow_posted_transaction_edits, llm_processing_approved_by, llm_processing_approved_at, llm_processing_location, agent_tokens_per_day, agent_stall_rounds, agent_development_uses_provider FROM identity.settings WHERE tenant_id = ${tenant}`;
      const tokensPerDay = i.agentTokensPerDay !== undefined ? i.agentTokensPerDay : (prev?.agent_tokens_per_day != null ? Number(prev.agent_tokens_per_day) : null);
      const stallRounds = i.agentStallRounds !== undefined ? i.agentStallRounds : (prev?.agent_stall_rounds ?? null);
      const developmentUsesProvider = i.developmentUsesProvider ?? prev?.agent_development_uses_provider ?? false;
      const documentsEnabled = i.llmDocumentsEnabled ?? prev?.llm_documents_enabled ?? false;
      const classifyEnabled = i.llmClassifyEnabled ?? prev?.llm_classify_enabled ?? false;
      const model = i.llmModel !== undefined ? i.llmModel : (prev?.llm_model ?? null);
      const allowPostedTransactionEdits = i.allowPostedTransactionEdits ?? prev?.allow_posted_transaction_edits ?? false;
      const apiKey = i.apiKey === undefined ? (prev?.anthropic_api_key ?? null) : i.apiKey === null ? null : keys.seal(i.apiKey, adminApiKeyCtx(tenant));
      const approvedBy = i.approveProcessing === undefined ? (prev?.llm_processing_approved_by ?? null) : i.approveProcessing === null ? null : by;
      const approvedAt = i.approveProcessing === undefined ? (prev?.llm_processing_approved_at ?? null) : i.approveProcessing === null ? null : new Date();
      const approvedLocation = i.approveProcessing === undefined ? (prev?.llm_processing_location ?? null) : i.approveProcessing === null ? null : i.approveProcessing.location.toLowerCase();
      await tx`
        INSERT INTO identity.settings (tenant_id, updated_by, llm_documents_enabled, llm_classify_enabled, llm_model, anthropic_api_key,
        llm_processing_approved_by, llm_processing_approved_at, llm_processing_location, allow_posted_transaction_edits, agent_tokens_per_day, agent_stall_rounds, agent_development_uses_provider)
        VALUES (${tenant}, ${by}, ${documentsEnabled}, ${classifyEnabled}, ${model}, ${apiKey}, ${approvedBy}, ${approvedAt}, ${approvedLocation}, ${allowPostedTransactionEdits}, ${tokensPerDay}, ${stallRounds}, ${developmentUsesProvider})
        ON CONFLICT (tenant_id) DO UPDATE SET updated_by = EXCLUDED.updated_by, updated_at = now(),
          llm_documents_enabled = EXCLUDED.llm_documents_enabled, llm_classify_enabled = EXCLUDED.llm_classify_enabled, llm_model = EXCLUDED.llm_model,
          anthropic_api_key = EXCLUDED.anthropic_api_key,
          llm_processing_approved_by = EXCLUDED.llm_processing_approved_by, llm_processing_approved_at = EXCLUDED.llm_processing_approved_at,
          llm_processing_location = EXCLUDED.llm_processing_location, allow_posted_transaction_edits = EXCLUDED.allow_posted_transaction_edits,
          agent_tokens_per_day = EXCLUDED.agent_tokens_per_day, agent_stall_rounds = EXCLUDED.agent_stall_rounds,
          agent_development_uses_provider = EXCLUDED.agent_development_uses_provider`;
      await this.audit(tx, tenant, by, [{ type: "AdminSettingsChanged", data: {
        llmDocumentsEnabled: documentsEnabled, llmClassifyEnabled: classifyEnabled, llmModel: model,
        allowPostedTransactionEdits, agentTokensPerDay: tokensPerDay, agentStallRounds: stallRounds, developmentUsesProvider,
        apiKeyChanged: i.apiKey !== undefined, hasApiKey: apiKey !== null,
        processingApproval: i.approveProcessing !== undefined ? (approvedBy ? { by: approvedBy, location: approvedLocation! } : null) : undefined,
        previous: prev ? { llmDocumentsEnabled: prev.llm_documents_enabled, llmClassifyEnabled: prev.llm_classify_enabled, llmModel: prev.llm_model,
          allowPostedTransactionEdits: prev.allow_posted_transaction_edits } : null } }]);
    });
    return this.adminSettings(tenant);
  }

  /**
   * The workspace's AI settings WITH the decrypted key — never exposed over HTTP (`adminSettings`
   * is the public read: a boolean, not the key). For constructing this tenant's own model client
   * (`apps/core/document-extractor.ts`/`llm-classifier.ts`), when it has configured and approved
   * one; null when it has not (the caller falls back to the deployment's own env-configured
   * default, if any — a tenant's key overrides that default, it does not replace the only path to it).
   */
  async resolveAdminSecrets(tenant: string): Promise<{ apiKey: string; model: string | null; documentsEnabled: boolean; classifyEnabled: boolean;
    processingApproval: { by: string; location: string } | null } | null> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{
      anthropic_api_key: string | null; llm_documents_enabled: boolean; llm_classify_enabled: boolean; llm_model: string | null;
      llm_processing_approved_by: string | null; llm_processing_location: string | null;
    }[]>`SELECT anthropic_api_key, llm_documents_enabled, llm_classify_enabled, llm_model, llm_processing_approved_by, llm_processing_location
      FROM identity.settings WHERE tenant_id = ${tenant}`);
    if (!r?.anthropic_api_key) return null;
    const keys = await this.store.keys(tenant);
    return {
      apiKey: keys.openText(r.anthropic_api_key, adminApiKeyCtx(tenant)),
      model: r.llm_model, documentsEnabled: r.llm_documents_enabled, classifyEnabled: r.llm_classify_enabled,
      processingApproval: r.llm_processing_approved_by ? { by: r.llm_processing_approved_by, location: r.llm_processing_location! } : null,
    };
  }

  /** Called again at each tool invocation so revocation, expiry and rotation affect cached tools. */
  async resolveConnectorCredential(tenant: string, id: string, scope: { endpoint: string; book: string; modelLocation: string }): Promise<{ headers: Record<string, string>; allow: string[] } | null> {
    if (!ConnectorId.safeParse(id).success) return null;
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ headers: string; allow_tools: string[] }[]>`
      SELECT headers, allow_tools FROM identity.connector_credentials
      WHERE tenant_id = ${tenant} AND credential_id = ${id} AND endpoint = ${scope.endpoint}
        AND ${scope.book} = ANY(books) AND model_location = ${scope.modelLocation}
        AND expires_at > now() AND revoked_at IS NULL AND headers IS NOT NULL`);
    if (!r) return null;
    try {
      const headers = ConnectorHeaders.parse(JSON.parse((await this.store.keys(tenant)).openText(r.headers, connectorCredentialCtx(tenant, id))));
      return { headers, allow: r.allow_tools };
    } catch { return null; }
  }

  /** Human system-owner authorization, audit and update share the tenant transaction. Null revokes. */
  async setConnectorCredential(tenant: string, by: string, id: string, input: ConnectorCredentialInput | null): Promise<void> {
    ConnectorId.parse(id);
    // Connector secrets and egress approvals are a person's decision (Security): never an agent's or a service's.
    if (["agent", "agent_checker", "system", "service"].includes(principalRole(by))) throw denied(`${by} is not a person: connector credentials are managed by a system owner only`);
    const i = input === null ? null : ConnectorCredentialInput.parse(input);
    if (i && Date.parse(i.expiresAt) <= this.now()) throw new IdentityError("bad_expiry", "credential expiry must be in the future");
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "agent.system", { allBooks: true }, tx);
      const token = i ? (await this.store.keys(tenant)).seal(JSON.stringify(i.headers), connectorCredentialCtx(tenant, id)) : null;
      const [r] = await tx<{ version: number }[]>`
        INSERT INTO identity.connector_credentials (tenant_id, credential_id, headers, endpoint, books, allow_tools, model_location, expires_at, revoked_at, updated_by)
        VALUES (${tenant}, ${id}, ${token}, ${i?.endpoint ?? null}, ${i?.books ?? []}, ${i?.allow ?? []}, ${i?.modelLocation ?? null}, ${i?.expiresAt ?? null}, ${i ? null : new Date()}, ${by})
        ON CONFLICT (tenant_id, credential_id) DO UPDATE SET headers = EXCLUDED.headers, endpoint = EXCLUDED.endpoint,
          books = EXCLUDED.books, allow_tools = EXCLUDED.allow_tools, model_location = EXCLUDED.model_location, expires_at = EXCLUDED.expires_at,
          revoked_at = EXCLUDED.revoked_at, updated_by = EXCLUDED.updated_by, updated_at = now(), version = identity.connector_credentials.version + 1
        RETURNING version`;
      await this.audit(tx, tenant, by, [{ type: "ConnectorCredentialChanged", data: { credentialId: id, version: r!.version, revoked: i === null,
        endpoint: i?.endpoint ?? null, books: i?.books ?? [], allow: i?.allow ?? [], modelLocation: i?.modelLocation ?? null, expiresAt: i?.expiresAt ?? null } }]);
    });
  }

  /** AGT-31: a connector credential's version, endpoint and allowed tools, without its secret (for pinning an install request). */
  async connectorVersion(tenant: string, id: string): Promise<{ version: number; endpoint: string | null; allow: string[]; active: boolean } | null> {
    if (!ConnectorId.safeParse(id).success) return null;
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ version: number; endpoint: string | null; allow_tools: string[]; active: boolean }[]>`
      SELECT version, endpoint, allow_tools, (revoked_at IS NULL AND expires_at > now() AND headers IS NOT NULL) AS active
      FROM identity.connector_credentials WHERE tenant_id = ${tenant} AND credential_id = ${id}`);
    return r ? { version: r.version, endpoint: r.endpoint, allow: r.allow_tools, active: r.active } : null;
  }

  /**
   * AGT-31: allow one more tool on a connector, pinned to the credential version the request saw. A person
   * holding agent.system decides; if the credential changed since (endpoint, books, tools, rotation) the
   * approval is refused, so it never applies to a connector other than the one reviewed.
   */
  async allowConnectorTool(tenant: string, by: string, id: string, tool: string, expectedVersion: number): Promise<{ version: number; allow: string[] }> {
    ConnectorId.parse(id); ConnectorTool.parse(tool);
    if (["agent", "agent_checker", "system", "service"].includes(principalRole(by))) throw denied(`${by} is not a person: connector tools are approved by a system owner only`);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      await this.authorize(tenant, by, "agent.system", { allBooks: true }, tx);
      const [c] = await tx<{ version: number; endpoint: string | null; books: string[]; allow_tools: string[]; model_location: string | null; expires_at: Date | null; revoked_at: Date | null }[]>`
        SELECT version, endpoint, books, allow_tools, model_location, expires_at, revoked_at FROM identity.connector_credentials WHERE tenant_id = ${tenant} AND credential_id = ${id} FOR UPDATE`;
      if (!c || c.revoked_at) throw new IdentityError("connector_not_configured", "This connector has no active credential", 409);
      if (c.version !== expectedVersion) throw new IdentityError("stale_connector", "The connector changed since this was requested; review it again", 409);
      if (c.allow_tools.includes(tool)) return { version: c.version, allow: c.allow_tools };
      if (c.allow_tools.length >= 100) throw new IdentityError("too_many_tools", "A connector allows at most 100 tools", 409);
      const allow = [...c.allow_tools, tool];
      const [r] = await tx<{ version: number }[]>`UPDATE identity.connector_credentials SET allow_tools = ${allow}, updated_by = ${by}, updated_at = now(), version = version + 1
        WHERE tenant_id = ${tenant} AND credential_id = ${id} RETURNING version`;
      await this.audit(tx, tenant, by, [{ type: "ConnectorCredentialChanged", data: { credentialId: id, version: r!.version, revoked: false,
        endpoint: c.endpoint, books: c.books, allow, modelLocation: c.model_location, expiresAt: c.expires_at?.toISOString() ?? null } }]);
      return { version: r!.version, allow };
    });
  }

  async connectorCredentials(tenant: string, by: string) {
    return this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "agent.system", { allBooks: true }, tx);
      return tx`SELECT credential_id, endpoint, books, allow_tools, model_location, version, expires_at, revoked_at, updated_by, updated_at,
        headers IS NOT NULL AS has_credential FROM identity.connector_credentials WHERE tenant_id = ${tenant} ORDER BY credential_id`;
    });
  }

  /**
   * Change a person's role and/or book scope. A principal's prefix is its role, so a role change
   * creates the successor principal (`approver:asha` → `controller:asha`), moves the passkeys to
   * it and revokes the old one, recording the succession: the person signs in again with the same
   * passkey, and maker-checker still treats both principals as one person.
   */
  async changeMember(tenant: string, by: string, principal: string, change: MemberChange): Promise<Member> {
    this.guestCannot(tenant, by, "change members' roles or books");
    if (change.role !== undefined) change = { ...change, role: LEGACY_ALIASES[change.role] ?? change.role };
    if (change.role !== undefined && !isPersonRole(change.role)) throw new IdentityError("bad_role", `unknown role ${String(change.role)}`);
    if (change.books !== undefined && change.books !== null && (!Array.isArray(change.books) || !change.books.length || change.books.some((b) => typeof b !== "string" || !b)))
      throw new IdentityError("bad_books", "books is a non-empty list of book ids, or null for every book");
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [r] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
        WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
      if (!r) throw new IdentityError("not_found", `no active member ${principal}`, 404);
      if (r.role === "agent") throw new IdentityError("agent_grant", "agent grants come from configuration", 400);
      const role = change.role ?? (r.role as Role);
      const books = change.books !== undefined ? change.books : r.books;
      // Party-bound memberships are created by invitation with their party; a role change never moves into or out of one.
      if (role !== r.role && (PARTY_BOUND_ROLES.has(role as Role) || PARTY_BOUND_ROLES.has(r.role as Role)))
        throw new IdentityError("party_bound", "customer and supplier memberships are bound to a party: invite a new member instead of changing the role", 400);
      if (r.role === "superuser" && role !== "superuser") await this.keepOneSuperuser(tx, tenant);
      if (!takesSeat(r.role) && takesSeat(role)) await this.assertSeat(tx, tenant, role, "reserve");
      if (role === r.role) {
        const [u] = await tx<Row[]>`UPDATE identity.members SET books = ${books} WHERE tenant_id = ${tenant} AND principal = ${principal}
          RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
        if (!sameBooks(r.books, books)) await this.audit(tx, tenant, by, [{ type: "MemberRoleChanged", data: { principal, role, books,
          previousRole: r.role, previousBooks: r.books } }]);
        return toMember(u!, keys);
      }
      const next = `${role}:${principal.slice(principal.indexOf(":") + 1)}`;
      const [taken] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${next} AND status = 'active'`;
      if (taken) throw new IdentityError("member_exists", `${next} is already a member`, 409);
      // The sealed name is bound to its principal: open it under the old one, seal it under the new.
      const name = openName(keys, r.display_name, memberNameCtx(principal));
      const [n] = await tx<Row[]>`
        INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by)
        VALUES (${tenant}, ${next}, ${role}, ${books}, ${keys.seal(name, memberNameCtx(next))}, ${r.source}, ${by})
        ON CONFLICT (tenant_id, principal) DO UPDATE SET status = 'active', books = EXCLUDED.books, display_name = EXCLUDED.display_name,
          revoked_by = NULL, revoked_at = NULL, succeeded_by = NULL
        RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
      await tx`UPDATE identity.credentials SET principal = ${next} WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      await this.emailRecovery.move(tx, keys, tenant, principal, next);                 // ORG-07: the recovery email follows the person
      // ORG-10: the reporting lines follow the person too (their own manager, their reports, the Head of Staff).
      await tx`UPDATE identity.members n SET reports_to = o.reports_to FROM identity.members o
        WHERE n.tenant_id = ${tenant} AND n.principal = ${next} AND o.tenant_id = ${tenant} AND o.principal = ${principal}`;
      await tx`UPDATE identity.members SET reports_to = ${next} WHERE tenant_id = ${tenant} AND reports_to = ${principal}`;
      await tx`UPDATE identity.settings SET head_of_staff = ${next} WHERE tenant_id = ${tenant} AND head_of_staff = ${principal}`;
      await tx`UPDATE identity.members SET status = 'revoked', revoked_by = ${by}, revoked_at = now(), succeeded_by = ${next}
        WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      await this.audit(tx, tenant, by, [{ type: "MemberRoleChanged", data: { principal: next, role, books, previousRole: r.role,
        previousBooks: r.books, previousPrincipal: principal } }]);
      return toMember(n!, keys);
    });
  }

  /** True when `later` is `earlier` or one of its successors after role changes. */
  private async samePerson(tenant: string, earlier: string, later: string): Promise<boolean> {
    if (earlier === later) return true;
    return this.store.tenantTx(tenant, async (tx) => {
      let p: string | null = earlier;
      for (let hops = 0; p && hops < 32; hops++) {
        const [r]: { succeeded_by: string | null }[] = await tx<{ succeeded_by: string | null }[]>`
          SELECT succeeded_by FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${p}`;
        p = r?.succeeded_by ?? null;
        if (p === later) return true;
      }
      return false;
    });
  }

  // ------------------------------------------------------------------ operations guard (F02)
  async check(q: OpsGuardQuery): Promise<void> {
    const { step, tenant, book, principal, op, plan } = q;
    // Role model v2: the policy engine's checker identity is recorded on commits, it never acts itself.
    if (principal === POLICY_CHECKER) throw denied(`${POLICY_CHECKER} is the policy engine's checker identity: it is recorded as checker, it never acts`);
    if (q.approvedBy === COPILOT || q.approvedBy === POLICY_CHECKER) throw denied(`${q.approvedBy} can never be the recorded approver of a plan`);
    if (principal === COPILOT) {
      // The copilot prepares plans for the person who asked; the person's role decides. A language
      // model is never a checker: it cannot commit, approve or execute anything.
      if (step !== "plan" || !q.onBehalfOf || q.onBehalfOf.startsWith("agent:")) throw denied("the copilot proposes; a person commits (a language model is never a checker)");
      await this.authorize(tenant, q.onBehalfOf, op.kind === "write" ? "plan.prepare" : "read", { book });
      return;
    }
    if (principal.startsWith("agent:")) {
      const m = await this.member(tenant, principal);
      if (!m || m.role !== "agent") throw denied(`${principal} has no grant in workspace ${tenant}`);
      if (!inScope(m, book)) throw denied(`${principal} is not granted book ${book}`);
      if (step === "discard" && plan?.createdBy !== principal) throw denied("an agent may withdraw only its own plans");
      if (step === "approve" || step === "execute") throw denied("approvals are recorded and carried out by people");
      // Commit: allowed only as far as policy clears it (needsPerson, agentCheckerExclusion); the
      // checker recorded is then agent:policy, never this agent.
      return;
    }
    if (!/^[a-z_]+:/.test(principal) || principal.startsWith("system:")) throw denied(`${principal} may not use operations`);
    if (step === "plan") { await this.authorize(tenant, principal, op.kind === "write" ? "plan.prepare" : "read", { book }); return; }
    if (!plan) throw denied("no plan to check");
    if (step === "discard") {
      const own = plan.createdBy === principal || plan.requestedBy === principal;
      await this.authorize(tenant, principal, own ? "plan.prepare" : "plan.discard", { book });
      return;
    }
    if (step === "execute") {
      // FIN-MDM-04: carrying out someone else's recorded approval. The executor must be a person who
      // may prepare plans in this book; the approver's authority is checked again, in full, now.
      await this.authorize(tenant, principal, "plan.prepare", { book });
      if (!q.approvedBy) throw denied("no recorded approval to execute");
      await this.approverAuthority({ ...q, principal: q.approvedBy });
      return;
    }
    await this.approverAuthority(q);                 // commit (approve and execute at once) or approve
  }

  /**
   * FIN-MDM-04: may `q.principal` approve this plan now? Role and book scope, or a current
   * delegation, within the authority matrix's amount band; no related-party conflict with a party
   * the plan pays; separation of duties from its preparer (explicit single-owner exception kept).
   */
  private async approverAuthority(q: OpsGuardQuery) {
    const { tenant, book, principal, op, plan } = q;
    if (!plan) throw denied("no plan to check");
    const masterPermission = MASTER_APPROVAL_PERMISSIONS.get(op.name);
    if (masterPermission) await this.authorize(tenant, principal, masterPermission,
      masterPermission === "party.manage" ? { allBooks: true } : { book }, q.record?.tx);
    const action: Action = op.gate === "human" && !masterPermission ? "plan.approve.period" : "plan.approve";
    // A schedule approval moves no journal itself; its band amount is the per-occurrence amount it approves.
    const approved = (plan.data as { approvedAmount?: string } | undefined)?.approvedAmount;
    const amount = approved && /^\d+$/.test(approved) && BigInt(approved) > planAmount(plan) ? BigInt(approved) : planAmount(plan);
    const { member: m } = await this.authority.approvalAuthority(tenant, principal, action, book, amount);
    // A treasurer approves treasury plans only (payments, reconciliation, rebalance, cash allocation).
    if (m.role === "treasurer" && !TREASURY_OPS.has(op.name)) throw denied(`a treasurer approves treasury plans only (${[...TREASURY_OPS].join(", ")}), not ${op.name}`);
    // FIN-CLS-03/04: the certified close, a reopen and a restatement are approved by a superuser only.
    if (SUPERUSER_OPS.has(op.name) && m.role !== "superuser") throw denied(`${op.name} is approved by a superuser only (FIN-CLS); ${principal} is a ${m.role}`);
    await this.authority.checkConflicts(tenant, principal, q.parties ?? []);
    // Conflict matrix: whoever verified a party's bank details does not also approve a payment to it (POL-501).
    for (const v of q.bankVerifiers ?? []) {
      if (await this.samePerson(tenant, v.principal, principal))
        throw denied(`${principal} verified the bank details of ${v.partyId}, so may not approve a payment to it: another person approves (conflict matrix, POL-501)`);
    }
    await this.separation(tenant, m as Member, plan, q, action, amount);
  }

  /**
   * Role model v2 (Agent Checker, OpsGuard): why policy clearance alone may not commit this plan,
   * so a person must check it. Amounts above the approval limit always need a human checker.
   */
  async agentCheckerExclusion(tenant: string, plan: Plan): Promise<string | null> {
    if (plan.gate === "human") return "period operations always need a person as checker";
    const s = await this.separationReason(tenant, plan);
    return s ? `${s}, which always needs a person as checker` : null;
  }

  /** Why a plan needs someone other than its preparer to approve it, or null. */
  async separationReason(tenant: string, plan: Plan): Promise<string | null> {
    if (MASTER_APPROVAL_PERMISSIONS.has(plan.op)) return "master data changes require human approval";
    if (plan.gate === "human") return "this is a period operation";
    const always = MAKER_CHECKER_OPS.get(plan.op);
    if (always) return always;
    const s = await this.settings(tenant);
    const limits = (plan.policy?.ids ?? []).map((id) => this.policies.policies.find((p) => p.policyId === id)?.amountLimitInr)
      .filter((x): x is number => typeof x === "number").map((x) => BigInt(x) * 100n);
    const limit = s.sodLimitPaise !== null ? BigInt(s.sodLimitPaise) : limits.length ? limits.reduce((a, b) => (a < b ? a : b)) : null;
    // ORG-10: "20K and above": the limit itself needs the second look.
    if (limit !== null && planAmount(plan) > 0n && planAmount(plan) >= limit) return `the amount is at or above the approval limit of ₹${(limit / 100n).toLocaleString("en-IN")}`;
    return null;
  }

  /**
   * Why committing this plan needs a fresh passkey step-up, or null: the same plans that need
   * separation of duties (period operations, amounts above the approval limit).
   */
  stepUpReason(tenant: string, plan: Plan): Promise<string | null> {
    const always = ALWAYS_SIGNED_OPS.get(plan.op);
    return always ? Promise.resolve(always) : this.separationReason(tenant, plan);
  }

  /** True when `later` is the same person as `earlier` (or a successor after role changes): independence checks in other modules. */
  isSamePerson(tenant: string, earlier: string, later: string): Promise<boolean> { return this.samePerson(tenant, earlier, later); }

  /**
   * Applies only when the workspace requires a second approver (`requireSecondApprover`, off by default).
   * ORG-10 approval rule. Below the approval limit, whoever may approve (the preparer included) approves.
   * At or above it, or for operations that always need a checker:
   *   - someone else approves: once the Head of Staff is set, it must be someone up the preparer's
   *     reporting line (their manager, that manager's manager, ...); the Head of Staff's own entries
   *     may be approved by any other person with the authority;
   *   - the preparer approves their own entry only when nobody else can: they are the Head of Staff
   *     (nobody above them), or nobody up their line (or, with no reporting lines set, nobody at all)
   *     may approve it. Allowed while `selfApproveFallback` is on (the default) and recorded
   *     (SelfApprovalRecorded) for the auditor and the period close. A one-person firm is never stuck.
   */
  private async separation(tenant: string, approver: Member, plan: Plan, q: OpsGuardQuery, action: Action, amount: bigint) {
    const preparer = plan.requestedBy ?? plan.createdBy;
    const reason = await this.separationReason(tenant, plan);
    if (!reason) return;
    const s = await this.settings(tenant);
    // Default (laksh, 28 Nov 2026): no second person. The person the plan was prepared for (by Q-Kuber or
    // themself) approves it within their role and band; the passkey step-up still applies at or above
    // the limit, and approving one's own entry there is recorded for the auditor and the period close.
    if (!s.requireSecondApprover) {
      if (q.record && (q.step === "commit" || q.step === "approve") && (await this.samePerson(tenant, preparer, approver.principal)))
        await this.audit(q.record.tx, tenant, approver.principal, [{ type: "SelfApprovalRecorded", data: {
          planId: plan.planId, op: String(plan.op), bookId: plan.bookId, amountPaise: amount.toString(), preparer, reason, why: "a second approver is not required in this workspace" } }]);
      return;
    }
    const org = await this.orgChart(tenant);
    const chain = org.headOfStaffSet ? await this.chainOf(tenant, preparer, org) : null;
    const self = await this.samePerson(tenant, preparer, approver.principal);
    if (!self) {
      if (!chain || !chain.length) return;
      for (const c of chain) if (await this.samePerson(tenant, c, approver.principal)) return;
      throw denied(`${reason}: it is approved up ${preparer}'s reporting line (${chain.join(" → ")}), not by ${approver.principal}`);
    }
    // Explicit single-superuser exception: set by the superuser, and only while they are the only person.
    if (approver.role === "superuser" && s.soloSuperuser && (await this.people(tenant)) === 1) return;
    const isHead = org.headOfStaffSet && org.headOfStaff !== null && (await this.samePerson(tenant, org.headOfStaff, approver.principal));
    let why: string;
    if (isHead) why = "the preparer is the Head of Staff: nobody is above them in the reporting line";
    else {
      const candidates = chain && chain.length ? chain : (await this.members(tenant)).filter((m) => m.status === "active" && !NOT_PEOPLE.has(m.role)).map((m) => m.principal);
      const others: string[] = [];
      for (const c of candidates) if (!(await this.samePerson(tenant, preparer, c)) && (await this.mayApprove(tenant, c, q, action, amount))) others.push(c);
      if (others.length) throw denied(`${reason}: it needs approval by someone other than its preparer (${preparer}): ${others.slice(0, 3).join(", ")} may approve it`);
      why = chain && chain.length ? "nobody up the preparer's reporting line may approve it" : "nobody else in the workspace may approve it";
    }
    if (!s.selfApproveFallback) throw denied(`${reason}: ${why}, and self-approval is turned off for this workspace: an Admin can turn it on or give the entry to someone who may approve it`);
    if (q.record && (q.step === "commit" || q.step === "approve"))
      await this.audit(q.record.tx, tenant, approver.principal, [{ type: "SelfApprovalRecorded", data: {
        planId: plan.planId, op: String(plan.op), bookId: plan.bookId, amountPaise: amount.toString(), preparer, reason, why } }]);
  }

  /** Could `principal` approve this plan, apart from separation of duties? Used to tell whether anyone else can. */
  private async mayApprove(tenant: string, principal: string, q: OpsGuardQuery, action: Action, amount: bigint): Promise<boolean> {
    try {
      const masterPermission = MASTER_APPROVAL_PERMISSIONS.get(q.op.name);
      if (masterPermission) await this.authorize(tenant, principal, masterPermission,
        masterPermission === "party.manage" ? { allBooks: true } : { book: q.book });
      const { member: m } = await this.authority.approvalAuthority(tenant, principal, action, q.book, amount);
      if (m.role === "treasurer" && !TREASURY_OPS.has(q.op.name)) return false;
      if (SUPERUSER_OPS.has(q.op.name) && m.role !== "superuser") return false;
      return true;
    } catch { return false; }
  }

  /**
   * ORG-10: the reporting lines. The Head of Staff is the one an Admin set, else the first active
   * superuser; every other active person reports to the manager set for them, else to the Head of Staff.
   */
  async orgChart(tenant: string, tx?: TransactionSql): Promise<OrgChart> {
    const q = async (t: TransactionSql) => {
      const rows = await t<{ principal: string; role: string; reports_to: string | null; created_at: Date }[]>`
        SELECT principal, role, reports_to, created_at FROM identity.members WHERE tenant_id = ${tenant} AND status = 'active' ORDER BY created_at, principal`;
      const [st] = await t<{ head_of_staff: string | null }[]>`SELECT head_of_staff FROM identity.settings WHERE tenant_id = ${tenant}`;
      return { rows, set: st?.head_of_staff ?? null };
    };
    const { rows, set } = tx ? await q(tx) : await this.store.tenantTx(tenant, q);
    const people = rows.filter((r) => !NOT_PEOPLE.has(r.role));
    const active = new Set(people.map((r) => r.principal));
    const head = set && active.has(set) ? set : people.find((r) => r.role === "superuser")?.principal ?? null;
    const reportsTo: Record<string, string | null> = {}, explicit: Record<string, boolean> = {};
    for (const r of people) {
      const own = r.reports_to && active.has(r.reports_to) && r.reports_to !== r.principal ? r.reports_to : null;
      reportsTo[r.principal] = r.principal === head ? null : own ?? head;
      explicit[r.principal] = r.principal !== head && own !== null;
    }
    return { headOfStaff: head, headOfStaffSet: !!set && head === set, reportsTo, explicit };
  }

  /** The managers above `principal`, nearest first (stops at the Head of Staff or a loop). */
  private async chainOf(tenant: string, principal: string, org: OrgChart): Promise<string[]> {
    let p: string | null = principal;
    // A preparer whose principal changed role is found under its current principal.
    if (!(p in org.reportsTo)) p = Object.keys(org.reportsTo).find((x) => x.slice(x.indexOf(":")) === principal.slice(principal.indexOf(":"))) ?? null;
    const out: string[] = [];
    for (let hops = 0; p && hops < 64; hops++) {
      const next: string | null = org.reportsTo[p] ?? null;
      if (!next || next === principal || out.includes(next)) break;
      out.push(next); p = next;
    }
    return out;
  }

  /** ORG-10: an Admin names the one Head of Staff, at the top of the reporting lines. */
  async setHeadOfStaff(tenant: string, by: string, principal: string): Promise<OrgChart> {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "settings.manage", { allBooks: true }, tx);
      await this.lockTenant(tx, tenant);
      const [m] = await tx<{ role: string }[]>`SELECT role FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active'`;
      if (!m || NOT_PEOPLE.has(m.role)) throw new IdentityError("bad_head_of_staff", `${principal} is not an active person in this workspace`);
      const before = await this.orgChart(tenant, tx);
      await tx`INSERT INTO identity.settings (tenant_id, head_of_staff, updated_by) VALUES (${tenant}, ${principal}, ${by})
        ON CONFLICT (tenant_id) DO UPDATE SET head_of_staff = EXCLUDED.head_of_staff, updated_by = EXCLUDED.updated_by, updated_at = now()`;
      // The Head of Staff reports to nobody; anyone who reported to them keeps doing so.
      await tx`UPDATE identity.members SET reports_to = NULL WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      await this.audit(tx, tenant, by, [{ type: "HeadOfStaffChanged", data: { principal, previous: before.headOfStaffSet ? before.headOfStaff : null } }]);
    });
    return this.orgChart(tenant);
  }

  /** ORG-10: an Admin sets who a person reports to (null: the Head of Staff). Never themselves, never a loop. */
  async setReportsTo(tenant: string, by: string, principal: string, manager: string | null): Promise<OrgChart> {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "members.manage", { allBooks: true }, tx);
      await this.lockTenant(tx, tenant);
      const org = await this.orgChart(tenant, tx);
      if (!(principal in org.reportsTo)) throw new IdentityError("not_found", `no active person ${principal}`, 404);
      if (manager !== null) {
        if (!(manager in org.reportsTo)) throw new IdentityError("bad_manager", `${manager} is not an active person in this workspace`);
        if (manager === principal) throw new IdentityError("bad_manager", "a person cannot report to themselves");
        if (principal === org.headOfStaff) throw new IdentityError("bad_manager", "the Head of Staff reports to nobody: name another Head of Staff first");
        const above = await this.chainOf(tenant, manager, org);
        if (above.includes(principal)) throw new IdentityError("bad_manager", `${manager} already reports, through the line, to ${principal}: that would make a loop`);
      }
      const previous = org.reportsTo[principal] ?? null;
      await tx`UPDATE identity.members SET reports_to = ${manager} WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      await this.audit(tx, tenant, by, [{ type: "ReportingLineChanged", data: { principal, reportsTo: manager ?? org.headOfStaff, previous } }]);
    });
    return this.orgChart(tenant);
  }

  private async people(tenant: string): Promise<number> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM identity.members WHERE tenant_id = ${tenant} AND status = 'active'
        AND role NOT IN ('agent', 'customer', 'supplier', 'investor', 'guest')`);
    return r!.n;
  }

  /** The party a membership of `role` is bound to: required for Customer and Supplier, refused for every other role. */
  private partyFor(role: string, partyId: string | null | undefined): string | null {
    if (PARTY_BOUND_ROLES.has(role as Role)) {
      if (!partyId || !/^[A-Za-z0-9_.:@+-]{1,200}$/.test(partyId)) throw new IdentityError("party_required", `a ${role} membership is bound to one party: give its party id`);
      return partyId;
    }
    if (partyId) throw new IdentityError("not_party_bound", `a ${role} membership is not bound to a party`);
    return null;
  }

  /** A workspace keeps at least one superuser (legacy owners count: their memberships are superusers). */
  private async keepOneSuperuser(tx: TransactionSql, tenant: string) {
    const [o] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM identity.members WHERE tenant_id = ${tenant} AND role IN ('superuser', 'owner') AND status = 'active'`;
    if (o!.n <= 1) throw new IdentityError("last_owner", "a workspace keeps at least one owner (superuser)", 409);
  }

  // ------------------------------------------------------------------ role model v2: data migration
  /**
   * Rewrite legacy role values (owner, approver → superuser; preparer, member → staff) in every
   * tenant's memberships, pending invitations and authority bands. Principals keep their names
   * (they are identifiers in sealed history). Each member changed gets a MemberRoleChanged event
   * with the reason "role model v2", in the same transaction. Idempotent: a second run finds
   * nothing to change and writes nothing. Returns the members changed per tenant.
   */
  async migrateRoleModel(): Promise<Record<string, number>> {
    const legacy = Object.keys(LEGACY_ALIASES);
    const tenants = (await this.store.systemTx((tx) => tx<{ tenant_id: string }[]>`
      SELECT DISTINCT tenant_id FROM identity.members WHERE role IN ${tx(legacy)}
      UNION SELECT DISTINCT tenant_id FROM identity.enrolments WHERE role IN ${tx(legacy)} AND used_at IS NULL
      ORDER BY 1`)).map((r) => r.tenant_id);
    const out: Record<string, number> = {};
    for (const tenant of tenants) out[tenant] = await this.migrateTenantRoles(tenant);
    return out;
  }

  /** The role model v2 migration of one tenant (see migrateRoleModel). */
  async migrateTenantRoles(tenant: string): Promise<number> {
    const legacy = Object.keys(LEGACY_ALIASES);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const rows = await tx<{ principal: string; role: string; books: string[] | null }[]>`
        SELECT principal, role, books FROM identity.members WHERE tenant_id = ${tenant} AND role IN ${tx(legacy)} ORDER BY created_at, principal FOR UPDATE`;
      const events: NewEvent[] = [];
      for (const r of rows) {
        const role = LEGACY_ALIASES[r.role]!;
        await tx`UPDATE identity.members SET role = ${role} WHERE tenant_id = ${tenant} AND principal = ${r.principal}`;
        events.push({ type: "MemberRoleChanged", data: { principal: r.principal, role, books: r.books, previousRole: r.role, previousBooks: r.books,
          reason: ROLE_MODEL_V2_REASON } });
      }
      for (const [from, to] of Object.entries(LEGACY_ALIASES)) {
        await tx`UPDATE identity.enrolments SET role = ${to} WHERE tenant_id = ${tenant} AND role = ${from}`;
        // Owner bands become superuser bands; approver bands stay (approver principals keep that band).
        if (from !== "approver") {
          await tx`UPDATE identity.authority_bands b SET role = ${to} WHERE tenant_id = ${tenant} AND role = ${from}
            AND NOT EXISTS (SELECT 1 FROM identity.authority_bands x WHERE x.tenant_id = b.tenant_id AND x.action = b.action AND x.book_id = b.book_id AND x.role = ${to})`;
        }
      }
      await this.audit(tx, tenant, "system:migration", events);
      return rows.length;
    });
  }

  // ------------------------------------------------------------------ role model v2: guest shares and portal queries
  /**
   * Share a certified snapshot or a report with a guest until `expiresAt` (share.grant). The guest
   * reads it, and nothing else, until then (share.read). `itemId`: a snapshot id, or
   * `<book>/<report kind>` for a report.
   */
  async grantShare(tenant: string, by: string, s: { grantee: string; itemType: "snapshot" | "report"; itemId: string; expiresAt: string }): Promise<Share> {
    const expires = new Date(s.expiresAt);
    if (Number.isNaN(expires.getTime()) || expires.getTime() <= this.now()) throw new IdentityError("bad_expiry", "a share expires in the future");
    if (!/^[A-Za-z0-9_.:@+/-]{1,200}$/.test(s.itemId)) throw new IdentityError("bad_item", "item ids are identifiers");
    const shareId = `shr-${randomBytes(12).toString("hex")}`;
    return this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "share.grant", { allBooks: true }, tx);
      const g = await this.member(tenant, s.grantee, tx);
      if (!g || g.role !== "guest") throw new IdentityError("bad_grantee", `${s.grantee} is not an active guest of this workspace`, 404);
      await tx`INSERT INTO identity.shares (tenant_id, share_id, grantee, item_type, item_id, expires_at, granted_by)
        VALUES (${tenant}, ${shareId}, ${s.grantee}, ${s.itemType}, ${s.itemId}, ${expires}, ${by})`;
      await this.audit(tx, tenant, by, [{ type: "ShareGranted", data: { shareId, grantee: s.grantee, itemType: s.itemType, itemId: s.itemId, expiresAt: expires.toISOString() } }]);
      return { shareId, grantee: s.grantee, itemType: s.itemType, itemId: s.itemId, expiresAt: expires.toISOString(), grantedBy: by };
    });
  }

  async revokeShare(tenant: string, by: string, shareId: string) {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.authorize(tenant, by, "share.grant", { allBooks: true }, tx);
      const [r] = await tx<{ grantee: string }[]>`UPDATE identity.shares SET revoked_at = now(), revoked_by = ${by}
        WHERE tenant_id = ${tenant} AND share_id = ${shareId} AND revoked_at IS NULL RETURNING grantee`;
      if (!r) throw new IdentityError("not_found", `no active share ${shareId}`, 404);
      await this.audit(tx, tenant, by, [{ type: "ShareRevoked", data: { shareId, grantee: r.grantee } }]);
    });
  }

  /** The unexpired, unrevoked shares granted to this guest (share.read). Expired shares are never returned. */
  async sharesFor(tenant: string, principal: string): Promise<Share[]> {
    await this.authorize(tenant, principal, "share.read");
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ share_id: string; grantee: string; item_type: "snapshot" | "report"; item_id: string; expires_at: Date; granted_by: string }[]>`
      SELECT share_id, grantee, item_type, item_id, expires_at, granted_by FROM identity.shares
      WHERE tenant_id = ${tenant} AND grantee = ${principal} AND revoked_at IS NULL AND expires_at > ${new Date(this.now())} ORDER BY granted_at, share_id`);
    return rows.map((r) => ({ shareId: r.share_id, grantee: r.grantee, itemType: r.item_type, itemId: r.item_id, expiresAt: r.expires_at.toISOString(), grantedBy: r.granted_by }));
  }

  /** One share of this guest, if it is unexpired and unrevoked; otherwise 404 (an expired share is as if it never existed). */
  async shareFor(tenant: string, principal: string, shareId: string): Promise<Share> {
    const s = (await this.sharesFor(tenant, principal)).find((x) => x.shareId === shareId);
    if (!s) throw new IdentityError("not_found", `no current share ${shareId}`, 404);
    return s;
  }

  /** Shares granted in the workspace (share.grant): for the people who manage them. */
  async shares(tenant: string, by: string): Promise<(Share & { revoked: boolean; expired: boolean })[]> {
    await this.authorize(tenant, by, "share.grant", { allBooks: true });
    const now = this.now();
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ share_id: string; grantee: string; item_type: "snapshot" | "report"; item_id: string; expires_at: Date; granted_by: string; revoked_at: Date | null }[]>`
      SELECT share_id, grantee, item_type, item_id, expires_at, granted_by, revoked_at FROM identity.shares WHERE tenant_id = ${tenant} ORDER BY granted_at, share_id`);
    return rows.map((r) => ({ shareId: r.share_id, grantee: r.grantee, itemType: r.item_type, itemId: r.item_id, expiresAt: r.expires_at.toISOString(), grantedBy: r.granted_by,
      revoked: r.revoked_at !== null, expired: r.expires_at.getTime() <= now }));
  }

  /** Role model v2: may `by` publish snapshots of this book to investors (snapshot.publish)? Records the change in the audit stream, in `tx`. */
  async recordSnapshotPublication(tx: TransactionSql, tenant: string, by: string, p: { snapshotId: string; bookId: string; published: boolean }) {
    await this.authorize(tenant, by, "snapshot.publish", { book: p.bookId }, tx);
    await this.audit(tx, tenant, by, [{ type: "SnapshotPublished", data: p }]);
  }

  /**
   * A customer raises a query about its own records (portal.customer.query): recorded as a
   * PortalQueryOpened event on the party's portal stream, for a person to answer. The party is
   * the one the membership is bound to, never one named in the request.
   */
  async openPortalQuery(tenant: string, principal: string, q: { subject: string; message: string; reference?: string }) {
    const subject = q.subject.trim().slice(0, 200), message = q.message.trim().slice(0, 4000);
    if (subject.length < 2 || message.length < 2) throw new IdentityError("bad_query", "a query has a subject and a message");
    const queryId = `qry-${randomBytes(12).toString("hex")}`;
    return this.store.tenantTx(tenant, async (tx) => {
      const partyId = await this.boundParty(tenant, principal, "portal.customer.query", tx);
      await this.store.append("identity", tenant, { streamId: portalStream(tenant, partyId), expected: "any", events: [{ type: "PortalQueryOpened",
        data: { queryId, partyId, subject, message, ...(q.reference ? { reference: q.reference.slice(0, 200) } : {}) } }] }, { principal }, tx);
      return { queryId, partyId, subject, status: "open" as const };
    });
  }

  /** The queries this customer raised (its own party's portal stream only). */
  async portalQueries(tenant: string, principal: string) {
    const partyId = await this.boundParty(tenant, principal, "portal.customer.read");
    const events = await this.store.readStream(tenant, portalStream(tenant, partyId));
    return events.filter((e) => e.type === "PortalQueryOpened").map((e) => {
      const d = e.data as { queryId: string; subject: string; message: string; reference?: string };
      return { queryId: d.queryId, subject: d.subject, message: d.message, reference: d.reference ?? null, openedAt: e.recordedAt, openedBy: e.meta.principal };
    });
  }

  // ------------------------------------------------------------------ passkeys (WebAuthn)
  private challenge(kind: Ceremony, tenant: string): Uint8Array<ArrayBuffer> {
    const rand = randomBytes(16), exp = Buffer.alloc(8);
    exp.writeBigUInt64BE(BigInt(this.now() + CHALLENGE_TTL_MS));
    const tag = createHmac("sha256", this.challengeKey).update(`${kind}|${tenant}|`).update(rand).update(exp).digest().subarray(0, 16);
    const out = new Uint8Array(40);
    out.set(rand, 0); out.set(exp, 16); out.set(tag, 24);
    return out;
  }

  /** Accept a challenge we issued, for this ceremony and tenant, unexpired, once. */
  private checkChallenge(kind: Ceremony, tenant: string) {
    return (c: string) => {
      const b = Buffer.from(c, "base64url");
      if (b.length !== 40) return false;
      const rand = b.subarray(0, 16), exp = b.subarray(16, 24), tag = b.subarray(24);
      const want = createHmac("sha256", this.challengeKey).update(`${kind}|${tenant}|`).update(rand).update(exp).digest().subarray(0, 16);
      if (!timingSafeEqual(tag, want)) return false;
      const expires = Number(exp.readBigUInt64BE());
      return expires > this.now() && this.used.claim(rand.toString("hex"), expires, this.now());
    };
  }

  private validTenant(tenant: string) {
    if (!TENANT_RE.test(tenant)) throw new IdentityError("bad_workspace", "workspace names are lowercase letters, digits and dashes");
  }

  /** Serialize membership changes per tenant (first-owner races, last-owner checks). */
  private async lockTenant(tx: TransactionSql, tenant: string) {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:" + tenant}, 0))`;
  }

  /**
   * A workspace can be claimed by a first owner only while it has no members, no invitation (one
   * issued by the operator, used or not, means it is meant for somebody) and no data (identity
   * events alone, such as an agent grant from configuration, are not data).
   */
  private async claimable(tx: TransactionSql, tenant: string): Promise<boolean> {
    const [m] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND role <> 'agent' LIMIT 1`;
    if (m) return false;
    const [invited] = await tx`SELECT 1 FROM identity.enrolments WHERE tenant_id = ${tenant} LIMIT 1`;
    if (invited) return false;
    const [e] = await tx`SELECT 1 FROM es.events WHERE tenant_id = ${tenant} AND module <> 'identity' LIMIT 1`;
    return !e;
  }

  private async enrolment(tx: TransactionSql, tenant: string, code: string, lock = false) {
    type E = { principal: string; role: string; books: string[] | null; display_name: string; purpose: "enrol" | "recovery"; revoke_existing: boolean; party_id: string | null;
      recovery_channel: "operator" | "email" | null };
    const [r] = lock
      ? await tx<E[]>`
          SELECT principal, role, books, display_name, purpose, revoke_existing, party_id, recovery_channel FROM identity.enrolments
          WHERE tenant_id = ${tenant} AND token_hash = ${sha(code)} AND used_at IS NULL AND expires_at > now() FOR UPDATE`
      : await tx<E[]>`
          SELECT principal, role, books, display_name, purpose, revoke_existing, party_id, recovery_channel FROM identity.enrolments
          WHERE tenant_id = ${tenant} AND token_hash = ${sha(code)} AND used_at IS NULL AND expires_at > now()`;
    if (!r) throw new IdentityError("bad_code", "that invitation code is not valid (used, expired or for another workspace)", 403);
    return r;
  }

  /** Options for `navigator.credentials.create`: a first owner for a new workspace, or an invited member. */
  async registrationOptions(tenant: string, i: { displayName?: string; enrolment?: string; email?: string; signup?: string }): Promise<PublicKeyCredentialCreationOptionsJSON> {
    this.validTenant(tenant);
    i = await this.fromSignupLink(i);
    let displayName = (i.displayName ?? "").trim().slice(0, 80);
    // An invitation or recovery code already names the person: their name is optional then (ORG-07's reset link asks for none).
    if (displayName.length < 2 && !i.enrolment) throw new IdentityError("bad_name", "enter your name");
    const email = this.signupEmail(i);
    const principal = await this.store.tenantTx(tenant, async (tx) => {
      if (i.enrolment) {
        const e = await this.enrolment(tx, tenant, i.enrolment);
        if (displayName.length < 2) displayName = openName(await this.store.keys(tenant), e.display_name, enrolmentNameCtx(sha(i.enrolment)));
        return e.principal;
      }
      if (!(await this.claimable(tx, tenant))) throw new IdentityError("workspace_taken", "that workspace already exists: sign in with your passkey, or ask its owner for an invitation", 409);
      return `superuser:${slug(displayName) || "superuser"}`;
    });
    return generateRegistrationOptions({
      rpName: this.o.rpName ?? "Q-Kuber", rpID: this.o.rpId, userName: email ?? `${principal.split(":")[1]}@${tenant}`, userDisplayName: displayName,
      userID: passkeyUserId(tenant), challenge: this.challenge("reg", tenant), attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
  }

  /** ORG-14: the address a first user registers with (null: none given, or they join by invitation). */
  private signupEmail(i: { email?: string; enrolment?: string }): string | null {
    if (i.enrolment || i.email === undefined) return null;
    const email = normalizeEmail(i.email);
    if (!email) throw new IdentityError("bad_email", "enter one email address, like name@example.com");
    return email;
  }

  /** ORG-14 email first: an opened sign-up link names the person and proves the address; the caller's own values are ignored. */
  private async fromSignupLink<T extends { displayName?: string; enrolment?: string; email?: string; signup?: string }>(i: T): Promise<T> {
    if (i.signup === undefined) return i;
    if (i.enrolment !== undefined) throw new IdentityError("bad_code", "a sign-up link creates a new workspace; it does not go with an invitation", 403);
    const r = await this.signups.inspect(i.signup);
    return { ...i, displayName: r.name, email: r.email };
  }

  /**
   * Verify the new passkey and create the membership it belongs to, atomically. A first user's
   * `email` proves nothing until they open the confirmation link; then it is their recovery email.
   */
  async register(tenant: string, i: { displayName?: string; enrolment?: string; email?: string; signup?: string; response: RegistrationResponseJSON; session?: string | null }): Promise<Member> {
    this.validTenant(tenant);
    i = await this.fromSignupLink(i);
    const displayName = (i.displayName ?? "").trim().slice(0, 80);
    if (displayName.length < 2 && !i.enrolment) throw new IdentityError("bad_name", "enter your name");
    const email = this.signupEmail(i);
    let v;
    try {
      v = await verifyRegistrationResponse({ response: i.response, expectedChallenge: this.checkChallenge("reg", tenant),
        expectedOrigin: this.o.origins, expectedRPID: this.o.rpId, requireUserVerification: true });
    } catch (e) { throw new IdentityError("passkey_rejected", `passkey registration failed: ${e instanceof Error ? e.message : String(e)}`, 401); }
    if (!v.verified) throw new IdentityError("passkey_rejected", "passkey registration could not be verified", 401);
    const cred = v.registrationInfo.credential;
    const keys = await this.store.keys(tenant);
    const directoryHash = email ? await this.signups.hasher() : null;
    let recovered: Parameters<RecoveryHook>[1] | null = null;
    let confirm: ConfirmMail | null = null;
    const registered = await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      let member: Member;
      const events: NewEvent[] = [];
      let revokedOnRecovery: string[] = [];
      if (i.enrolment && (await this.enrolment(tx, tenant, i.enrolment, true)).purpose === "recovery") {
        // Recovery: the same member keeps role, books and history; only the passkeys change.
        const e = await this.enrolment(tx, tenant, i.enrolment, true);
        const hash = sha(i.enrolment);
        const [r] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
          WHERE tenant_id = ${tenant} AND principal = ${e.principal} AND status = 'active'`;
        if (!r) throw new IdentityError("bad_code", "that recovery code is for someone who is no longer an active member", 403);
        await tx`UPDATE identity.enrolments SET used_at = now() WHERE tenant_id = ${tenant} AND token_hash = ${hash}`;
        member = toMember(r, keys);
        if (e.revoke_existing) {
          revokedOnRecovery = (await tx<{ credential_id: string }[]>`
            UPDATE identity.credentials SET revoked_at = now(), revoked_by = ${"system:recovery"}
            WHERE tenant_id = ${tenant} AND principal = ${member.principal} AND revoked_at IS NULL RETURNING credential_id`).map((c) => c.credential_id);
        }
        // ORG-07: a reset by email signs the person out everywhere: paired devices go with the passkeys.
        const revokedDevices = e.recovery_channel === "email" && e.revoke_existing ? (await tx<{ device_id: string }[]>`
          UPDATE identity.devices SET revoked_at = now(), revoked_by = ${"system:recovery"}
          WHERE tenant_id = ${tenant} AND principal = ${member.principal} AND revoked_at IS NULL RETURNING device_id`).map((d) => d.device_id) : [];
        recovered = { principal: member.principal, channel: e.recovery_channel ?? "operator", revokedCredentials: revokedOnRecovery.length, revokedDevices: revokedDevices.length };
        events.push({ type: "InvitationRedeemed", data: { invitation: hash, principal: member.principal, credentialId: cred.id } },
          ...revokedOnRecovery.map((id) => ({ type: "CredentialRevoked" as const, data: { principal: member.principal, credentialId: id } })),
          ...revokedDevices.map((id) => ({ type: "DeviceRevoked" as const, data: { principal: member.principal, deviceId: id } })),
          { type: "RecoveryCompleted", data: { invitation: hash, principal: member.principal, credentialId: cred.id, revokedCredentials: revokedOnRecovery } });
      } else if (i.enrolment) {
        const e = await this.enrolment(tx, tenant, i.enrolment, true);
        const hash = sha(i.enrolment);
        await tx`UPDATE identity.enrolments SET used_at = now() WHERE tenant_id = ${tenant} AND token_hash = ${hash}`;
        const [prev] = await tx<{ status: string }[]>`SELECT status FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${e.principal}`;
        if (prev?.status !== "active") await this.assertSeat(tx, tenant, LEGACY_ALIASES[e.role] ?? e.role, "redeem");
        const name = displayName || openName(keys, e.display_name, enrolmentNameCtx(hash));
        // An invitation issued before role model v2 names a legacy role: the membership takes the role it maps to.
        const role = LEGACY_ALIASES[e.role] ?? e.role;
        const [r] = await tx<Row[]>`
          INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by, party_id)
          VALUES (${tenant}, ${e.principal}, ${role}, ${e.books}, ${keys.seal(name, memberNameCtx(e.principal))}, 'enrolment', ${e.principal}, ${e.party_id})
          ON CONFLICT (tenant_id, principal) DO UPDATE SET status = 'active', role = EXCLUDED.role, books = EXCLUDED.books, party_id = EXCLUDED.party_id,
            display_name = EXCLUDED.display_name, revoked_by = NULL, revoked_at = NULL
          RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
        member = toMember(r!, keys);
        events.push({ type: "InvitationRedeemed", data: { invitation: hash, principal: member.principal, credentialId: cred.id } },
          { type: "MemberAdded", data: { principal: member.principal, role: member.role, books: member.books, source: member.source,
            displayName: member.displayName, reactivated: !!prev, ...(member.partyId ? { partyId: member.partyId } : {}) } });
      } else {
        if (!(await this.claimable(tx, tenant))) throw new IdentityError("workspace_taken", "that workspace already exists", 409);
        const principal = `superuser:${slug(displayName) || "superuser"}`;
        const [r] = await tx<Row[]>`
          INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by)
          VALUES (${tenant}, ${principal}, 'superuser', NULL, ${keys.seal(displayName, memberNameCtx(principal))}, 'passkey', ${principal})
          RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
        member = toMember(r!, keys);
        events.push({ type: "MemberAdded", data: { principal, role: "superuser", books: null, source: "passkey", displayName: member.displayName, reactivated: false } });
        if (email && i.signup !== undefined) {
          // The link went to this address and works once: it is confirmed, so no second email is needed.
          await this.signups.claim(tx, tenant, i.signup);
          await this.emailRecovery.setProven(tx, keys, tenant, principal, email, directoryHash!);
          events.push({ type: "RecoveryEmailChanged", data: { principal, change: "verified" } });
        } else if (email) {
          confirm = await this.emailRecovery.startConfirmation(tx, keys, tenant, principal, email, directoryHash!);
          events.push({ type: "RecoveryEmailChanged", data: { principal, change: "requested" } });
        }
      }
      await tx`INSERT INTO identity.credentials (tenant_id, credential_id, principal, public_key, counter, transports)
        VALUES (${tenant}, ${cred.id}, ${member.principal}, ${Buffer.from(cred.publicKey)}, ${cred.counter}, ${cred.transports ?? []})`;
      events.push({ type: "CredentialRegistered", data: { principal: member.principal, credentialId: cred.id } });
      await this.audit(tx, tenant, member.principal, events);
      if (i.session) await this.bindSession(tx, tenant, i.session, member.principal, cred.id);
      return member;
    });
    if (recovered) for (const h of this.recoveryHooks) { try { h(tenant, recovered); } catch { /* a notification never undoes a recovery */ } }
    if (confirm) for (const h of this.signupHooks) { try { h(tenant, confirm); } catch { /* a confirmation email never undoes a registration */ } }
    return registered;
  }

  /**
   * A short-lived, one-time code for the SIGNED-IN caller to pair a device to THEIR OWN principal
   * (Phase 3: native apps) — never a code an admin issues naming someone else, and never one that
   * can be redeemed into a different principal than the one who requested it: `pairDevice` binds
   * the device to exactly `principal`, read back from this table, not from anything the pairing
   * request itself claims. Adding a persistent credential is sensitive the same way a second
   * passkey is (design 16.4): a signed-in session alone is not enough once the account already has
   * a passkey — which every session-holder does, sessions being bound to one at sign-in — so this
   * always requires a fresh step-up first, exactly like `addPasskey`.
   */
  async requestDevicePairingCode(tenant: string, principal: string, i: { stepUpAt?: number } = {}): Promise<{ code: string; expiresAt: string }> {
    this.validTenant(tenant);
    if (!stepUpFresh({ principal, su: i.stepUpAt }, this.now(), STEP_UP_MAX_AGE_MS))
      throw new IdentityError("step_up_required", "confirm with your passkey first, then pair the device", 403);
    const m = await this.member(tenant, principal);
    if (!m || m.role === "agent") throw denied(`${principal} is not a member of workspace ${tenant}`);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = new Date(this.now() + DEVICE_PAIRING_CODE_TTL_MS);
    await this.store.tenantTx(tenant, (tx) => tx`
      INSERT INTO identity.device_pairing_codes (tenant_id, code_hash, principal, expires_at) VALUES (${tenant}, ${sha(token)}, ${principal}, ${expiresAt})`);
    return { code: token, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Redeem a pairing code for a device keypair instead of a passkey (Phase 3: native apps).
   * Two distinct kinds of code, checked in this order:
   *   1. A self-issued code (`requestDevicePairingCode`): the caller already has an account and a
   *      session proved it before the code was ever issued — the device is bound to exactly that
   *      principal, no membership is created or changed.
   *   2. An admin's invitation code (the same one a passkey redeems): for onboarding someone with
   *      no account yet, so no session exists to prove "this is the same person" against — the
   *      device is bound to the invitation's principal, creating that membership if needed.
   * Never binds a device to a principal the pairing request itself merely names.
   */
  async pairDevice(tenant: string, i: { code: string; publicKey: Buffer; deviceName: string }): Promise<{ deviceId: string; member: Member }> {
    this.validTenant(tenant);
    const deviceName = i.deviceName.trim().slice(0, 80) || "device";
    if (i.publicKey.length !== 65 || i.publicKey[0] !== 0x04) throw new IdentityError("bad_key", "device public key must be an uncompressed P-256 point (65 bytes, starting 0x04)");
    const keys = await this.store.keys(tenant);
    const hash = sha(i.code);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [self] = await tx<{ principal: string }[]>`
        SELECT principal FROM identity.device_pairing_codes
        WHERE tenant_id = ${tenant} AND code_hash = ${hash} AND used_at IS NULL AND expires_at > now() FOR UPDATE`;
      if (self) {
        await tx`UPDATE identity.device_pairing_codes SET used_at = now() WHERE tenant_id = ${tenant} AND code_hash = ${hash}`;
        const member = await this.member(tenant, self.principal, tx);
        if (!member) throw new IdentityError("not_found", `${self.principal} is no longer an active member`, 404);
        const deviceId = randomBytes(16).toString("hex");
        await tx`INSERT INTO identity.devices (tenant_id, device_id, principal, public_key, name)
          VALUES (${tenant}, ${deviceId}, ${member.principal}, ${i.publicKey}, ${keys.seal(deviceName, deviceNameCtx(deviceId))})`;
        await this.audit(tx, tenant, member.principal, [{ type: "DeviceRegistered", data: { principal: member.principal, deviceId, name: deviceName } }]);
        return { deviceId, member };
      }
      const e = await this.enrolment(tx, tenant, i.code, true);
      if (e.purpose === "recovery") throw new IdentityError("bad_code", "that code is for passkey recovery, not device pairing", 403);
      await tx`UPDATE identity.enrolments SET used_at = now() WHERE tenant_id = ${tenant} AND token_hash = ${hash}`;
      const [prev] = await tx<{ status: string }[]>`SELECT status FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${e.principal}`;
      const name = openName(keys, e.display_name, enrolmentNameCtx(hash));
      const role = LEGACY_ALIASES[e.role] ?? e.role;
      const [r] = await tx<Row[]>`
        INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by, party_id)
        VALUES (${tenant}, ${e.principal}, ${role}, ${e.books}, ${keys.seal(name, memberNameCtx(e.principal))}, 'enrolment', ${e.principal}, ${e.party_id})
        ON CONFLICT (tenant_id, principal) DO UPDATE SET status = 'active', role = EXCLUDED.role, books = EXCLUDED.books, party_id = EXCLUDED.party_id,
          display_name = EXCLUDED.display_name, revoked_by = NULL, revoked_at = NULL
        RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
      const member = toMember(r!, keys);
      const deviceId = randomBytes(16).toString("hex");
      await tx`INSERT INTO identity.devices (tenant_id, device_id, principal, public_key, name)
        VALUES (${tenant}, ${deviceId}, ${member.principal}, ${i.publicKey}, ${keys.seal(deviceName, deviceNameCtx(deviceId))})`;
      const events: NewEvent[] = [
        { type: "InvitationRedeemed", data: { invitation: hash, principal: member.principal, credentialId: deviceId } },
        { type: "MemberAdded", data: { principal: member.principal, role: member.role, books: member.books, source: member.source,
          displayName: member.displayName, reactivated: !!prev, ...(member.partyId ? { partyId: member.partyId } : {}) } },
        { type: "DeviceRegistered", data: { principal: member.principal, deviceId, name: deviceName } },
      ];
      await this.audit(tx, tenant, member.principal, events);
      return { deviceId, member };
    });
  }

  /** A paired device's stored public key (raw P-256 point), to verify its signed requests. Null if unknown, another tenant, or revoked. */
  async devicePublicKey(tenant: string, deviceId: string): Promise<Buffer | null> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ public_key: Buffer }[]>`
      SELECT public_key FROM identity.devices WHERE tenant_id = ${tenant} AND device_id = ${deviceId} AND revoked_at IS NULL`);
    return r?.public_key ?? null;
  }

  /** The active member a paired device acts as. Resolved only once `@kuber/auth/device` has verified the request's signature. */
  async deviceMember(tenant: string, deviceId: string): Promise<Member | null> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<Row[]>`
      SELECT m.tenant_id, m.principal, m.role, m.books, m.display_name, m.status, m.source, m.party_id FROM identity.devices d
      JOIN identity.members m ON m.tenant_id = d.tenant_id AND m.principal = d.principal AND m.status = 'active'
      WHERE d.tenant_id = ${tenant} AND d.device_id = ${deviceId} AND d.revoked_at IS NULL`);
    return r ? toMember(r, await this.store.keys(tenant)) : null;
  }

  /** Devices paired to `tenant` (operator listing: `identity-cli devices`). */
  async devices(tenant: string): Promise<{ deviceId: string; principal: string; name: string; createdAt: string; revokedAt: string | null }[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ device_id: string; principal: string; name: string; created_at: Date; revoked_at: Date | null }[]>`
      SELECT device_id, principal, name, created_at, revoked_at FROM identity.devices WHERE tenant_id = ${tenant} ORDER BY created_at`);
    const keys = await this.store.keys(tenant);
    return rows.map((r) => ({ deviceId: r.device_id, principal: r.principal, name: openName(keys, r.name, deviceNameCtx(r.device_id)),
      createdAt: r.created_at.toISOString(), revokedAt: r.revoked_at?.toISOString() ?? null }));
  }

  /** Revoke a paired device: it can no longer sign requests. `by` may revoke its own devices; `anyMember` (members.manage, checked by the caller) any in the workspace. */
  async revokeDevice(tenant: string, by: string, deviceId: string, opts: { anyMember?: boolean } = {}) {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [d] = await tx<{ principal: string; revoked_at: Date | null }[]>`
        SELECT principal, revoked_at FROM identity.devices WHERE tenant_id = ${tenant} AND device_id = ${deviceId} FOR UPDATE`;
      if (!d || (!opts.anyMember && d.principal !== by)) throw new IdentityError("not_found", "no such device", 404);
      if (d.principal !== by) this.guestCannot(tenant, by, "revoke other people's devices");
      if (d.revoked_at) return;
      await tx`UPDATE identity.devices SET revoked_at = now(), revoked_by = ${by} WHERE tenant_id = ${tenant} AND device_id = ${deviceId}`;
      await this.audit(tx, tenant, by, [{ type: "DeviceRevoked", data: { principal: d.principal, deviceId } }]);
    });
  }

  /**
   * A one-time code that lets a paired device's own web view start a web session as the device's
   * member. Only a request the device itself signed reaches here (the caller passes the verified
   * device id), and the code names no principal of its own: redemption re-reads the device.
   */
  async requestDeviceWebHandoff(tenant: string, deviceId: string): Promise<{ code: string; expiresAt: string }> {
    this.validTenant(tenant);
    const member = await this.deviceMember(tenant, deviceId);
    if (!member) throw new IdentityError("unauthenticated", "this device is not paired to an active member", 401);
    if (member.role === "agent") throw denied("an agent has no web session");
    const code = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now() + DEVICE_WEB_HANDOFF_TTL_MS);
    await this.store.tenantTx(tenant, (tx) => tx`
      INSERT INTO identity.device_web_handoffs (tenant_id, code_hash, device_id, principal, expires_at)
      VALUES (${tenant}, ${sha(`web-handoff|${code}`)}, ${deviceId}, ${member.principal}, ${expiresAt})`);
    return { code, expiresAt: expiresAt.toISOString() };
  }

  /**
   * Redeem a device's web sign-in code (once, before it expires) for the member the device is
   * still paired to, binding `session` to that device: revoking the device signs the session out.
   */
  async redeemDeviceWebHandoff(tenant: string, code: string, session: string): Promise<Member> {
    this.validTenant(tenant);
    const refused = () => new IdentityError("bad_code", "that sign-in code has expired or was already used", 401);
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      const hash = sha(`web-handoff|${code}`);
      const [h] = await tx<{ device_id: string; principal: string }[]>`
        SELECT device_id, principal FROM identity.device_web_handoffs
        WHERE tenant_id = ${tenant} AND code_hash = ${hash} AND used_at IS NULL AND expires_at > ${new Date(this.now())} FOR UPDATE`;
      if (!h) throw refused();
      await tx`UPDATE identity.device_web_handoffs SET used_at = now() WHERE tenant_id = ${tenant} AND code_hash = ${hash}`;
      const [r] = await tx<Row[]>`
        SELECT m.tenant_id, m.principal, m.role, m.books, m.display_name, m.status, m.source, m.party_id FROM identity.devices d
        JOIN identity.members m ON m.tenant_id = d.tenant_id AND m.principal = d.principal AND m.status = 'active'
        WHERE d.tenant_id = ${tenant} AND d.device_id = ${h.device_id} AND d.revoked_at IS NULL AND d.principal = ${h.principal}`;
      if (!r) throw refused();
      await this.bindSession(tx, tenant, session, r.principal, null, h.device_id);
      return toMember(r, keys);
    });
  }

  /** Options for `navigator.credentials.get`: any discoverable passkey of this workspace. */
  /** Options to sign in; with ANY_WORKSPACE, before it is known which workspace the passkey belongs to (ORG-14). */
  async authenticationOptions(tenant: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    if (tenant !== ANY_WORKSPACE) this.validTenant(tenant);
    return generateAuthenticationOptions({ rpID: this.o.rpId, challenge: this.challenge("auth", tenant), userVerification: "required" });
  }

  /** Verify a passkey assertion; returns the active member it belongs to. */
  async authenticate(tenant: string, i: { response: AuthenticationResponseJSON; session?: string | null }): Promise<Member> {
    this.validTenant(tenant);
    return this.assertion(tenant, i.response, "auth", tenant, null, i.session ?? null);
  }

  /** A passkey assertion (user verification required) for `kind`, optionally by one principal only. */
  private async assertion(tenant: string, response: AuthenticationResponseJSON, kind: Ceremony, binding: string, principal: string | null, session: string | null = null): Promise<Member> {
    const fail = () => new IdentityError("passkey_rejected", "that passkey is not registered for this workspace", 401);
    const [c] = await this.store.tenantTx(tenant, (tx) => tx<{ credential_id: string; principal: string; public_key: Buffer; counter: string; transports: string[] }[]>`
      SELECT c.credential_id, c.principal, c.public_key, c.counter::text, c.transports FROM identity.credentials c
      JOIN identity.members m ON m.tenant_id = c.tenant_id AND m.principal = c.principal AND m.status = 'active'
      WHERE c.tenant_id = ${tenant} AND c.credential_id = ${String(response?.id ?? "")} AND c.revoked_at IS NULL`);
    if (!c) throw fail();
    if (principal !== null && c.principal !== principal) throw new IdentityError("passkey_rejected", "that passkey belongs to someone else", 401);
    let v;
    try {
      v = await verifyAuthenticationResponse({ response, 
        // Sign-in (only) also accepts a challenge issued before the workspace was known: one-time like any other.
        expectedChallenge: (c) => this.checkChallenge(kind, binding)(c) || (kind === "auth" && this.checkChallenge(kind, ANY_WORKSPACE)(c)),
        expectedOrigin: this.o.origins, expectedRPID: this.o.rpId, requireUserVerification: true,
        credential: { id: c.credential_id, publicKey: new Uint8Array(c.public_key), counter: Number(c.counter), transports: c.transports } });
    } catch (e) { throw new IdentityError("passkey_rejected", `passkey ${kind === "stepup" ? "confirmation" : "sign-in"} failed: ${e instanceof Error ? e.message : String(e)}`, 401); }
    if (!v.verified) throw fail();
    await this.store.tenantTx(tenant, async (tx) => {
      await tx`UPDATE identity.credentials SET counter = ${v.authenticationInfo.newCounter}, last_used_at = now()
        WHERE tenant_id = ${tenant} AND credential_id = ${c.credential_id}`;
      if (session) await this.bindSession(tx, tenant, session, c.principal, c.credential_id);
    });
    const m = await this.member(tenant, c.principal);
    if (!m) throw fail();
    return m;
  }

  // ------------------------------------------------------------------ another passkey for a signed-in member
  /**
   * Options for a signed-in member to register another passkey (design 16.4: owners and controllers
   * keep two authenticators). Their existing passkeys are excluded, so the same authenticator is not
   * registered twice.
   */
  async addPasskeyOptions(tenant: string, principal: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    this.guestCannot(tenant, principal, "hold a passkey (it is shared by every visitor)");
    this.validTenant(tenant);
    const m = await this.member(tenant, principal);
    if (!m || m.role === "agent") throw denied(`${principal} is not a member of workspace ${tenant}`);
    const creds = await this.credentials(tenant, principal);
    return generateRegistrationOptions({
      rpName: this.o.rpName ?? "Q-Kuber", rpID: this.o.rpId, userName: `${principal.split(":")[1]}@${tenant}`, userDisplayName: m.displayName,
      userID: passkeyUserId(tenant), challenge: this.challenge("addkey", `${tenant}|${principal}`), attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: creds.filter((c) => !c.revokedAt).map((c) => ({ id: c.credentialId, transports: c.transports as never })),
    });
  }

  /**
   * Register another passkey for a signed-in member. Adding a key to an account is itself sensitive:
   * a member who already has a passkey must have confirmed with it within the step-up window
   * (`stepUpAt`, the `su` claim), so a stolen session alone cannot add an attacker's key.
   */
  async addPasskey(tenant: string, principal: string, i: { response: RegistrationResponseJSON; stepUpAt?: number }): Promise<Credential> {
    this.guestCannot(tenant, principal, "hold a passkey (it is shared by every visitor)");
    this.validTenant(tenant);
    if ((await this.passkeyCount(tenant, principal)) > 0 && !stepUpFresh({ principal, su: i.stepUpAt }, this.now(), STEP_UP_MAX_AGE_MS))
      throw new IdentityError("step_up_required", "confirm with one of your existing passkeys first, then register the new one", 403);
    let v;
    try {
      v = await verifyRegistrationResponse({ response: i.response, expectedChallenge: this.checkChallenge("addkey", `${tenant}|${principal}`),
        expectedOrigin: this.o.origins, expectedRPID: this.o.rpId, requireUserVerification: true });
    } catch (e) { throw new IdentityError("passkey_rejected", `passkey registration failed: ${e instanceof Error ? e.message : String(e)}`, 401); }
    if (!v.verified) throw new IdentityError("passkey_rejected", "passkey registration could not be verified", 401);
    const cred = v.registrationInfo.credential;
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [m] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal} AND status = 'active' AND role <> 'agent'`;
      if (!m) throw denied(`${principal} is not a member of workspace ${tenant}`);
      const [dup] = await tx`SELECT 1 FROM identity.credentials WHERE tenant_id = ${tenant} AND credential_id = ${cred.id}`;
      if (dup) throw new IdentityError("passkey_exists", "that passkey is already registered", 409);
      await tx`INSERT INTO identity.credentials (tenant_id, credential_id, principal, public_key, counter, transports)
        VALUES (${tenant}, ${cred.id}, ${principal}, ${Buffer.from(cred.publicKey)}, ${cred.counter}, ${cred.transports ?? []})`;
      await this.audit(tx, tenant, principal, [{ type: "CredentialRegistered", data: { principal, credentialId: cred.id } }]);
    });
    return (await this.credentials(tenant, principal)).find((c) => c.credentialId === cred.id)!;
  }

  // ------------------------------------------------------------------ step-up (sensitive approvals)
  /** Options for re-confirming a signed-in person with one of their own passkeys. */
  async stepUpOptions(tenant: string, principal: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    this.validTenant(tenant);
    const creds = await this.store.tenantTx(tenant, (tx) => tx<{ credential_id: string; transports: string[] }[]>`
      SELECT c.credential_id, c.transports FROM identity.credentials c
      JOIN identity.members m ON m.tenant_id = c.tenant_id AND m.principal = c.principal AND m.status = 'active'
      WHERE c.tenant_id = ${tenant} AND c.principal = ${principal} AND c.revoked_at IS NULL`);
    if (!creds.length) throw new IdentityError("no_passkey", "you have no passkey in this workspace: ask an owner for an invitation to register one", 409);
    return generateAuthenticationOptions({ rpID: this.o.rpId, challenge: this.challenge("stepup", `${tenant}|${principal}`), userVerification: "required",
      allowCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports as never })) });
  }

  /** Verify a step-up: a fresh, user-verified assertion by this principal's own passkey. */
  async stepUp(tenant: string, principal: string, i: { response: AuthenticationResponseJSON }): Promise<{ principal: string; at: number }> {
    this.validTenant(tenant);
    const m = await this.assertion(tenant, i.response, "stepup", `${tenant}|${principal}`, principal);
    return { principal: m.principal, at: this.now() };
  }

  /** Development only (devSignIn): a member without any passkey confirms without one. */
  async devStepUp(tenant: string, principal: string): Promise<{ principal: string; at: number }> {
    if (!this.o.devSignIn && !this.isGuest(tenant, principal)) throw denied("development sign-in is disabled");
    const [c] = await this.store.tenantTx(tenant, (tx) => tx`
      SELECT 1 FROM identity.credentials WHERE tenant_id = ${tenant} AND principal = ${principal} AND revoked_at IS NULL LIMIT 1`);
    if (c) throw denied("you have a passkey: confirm with it");
    if (!(await this.member(tenant, principal))) throw denied(`${principal} is not a member of workspace ${tenant}`);
    return { principal, at: this.now() };
  }

  /**
   * Development sign-in (KUBER_DEV_SIGNIN=true only): a superuser by name, for a workspace that has
   * no people yet or where that superuser (or a legacy owner of that name) already exists. No proof
   * of identity: never in production.
   */
  async devSignIn(tenant: string, name: string, session?: string | null): Promise<Member> {
    if (!this.o.devSignIn) throw denied("development sign-in is disabled");
    this.validTenant(tenant);
    const who = slug(name) || "superuser";
    const principal = `superuser:${who}`;
    const keys = await this.store.keys(tenant);
    return this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [r] = await tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id FROM identity.members
        WHERE tenant_id = ${tenant} AND principal IN (${principal}, ${`owner:${who}`}) AND status = 'active' ORDER BY principal = ${principal} DESC LIMIT 1`;
      if (r) {
        if (session) await this.bindSession(tx, tenant, session, r.principal, null);
        return toMember(r, keys);
      }
      const [people] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND role <> 'agent' AND status = 'active' LIMIT 1`;
      if (people) throw denied("this workspace has members: sign in with a passkey");
      const [prev] = await tx`SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${principal}`;
      const [n] = await tx<Row[]>`
        INSERT INTO identity.members (tenant_id, principal, role, books, display_name, source, created_by)
        VALUES (${tenant}, ${principal}, 'superuser', NULL, ${keys.seal(name.trim().slice(0, 80), memberNameCtx(principal))}, 'dev', ${principal})
        ON CONFLICT (tenant_id, principal) DO UPDATE SET status = 'active', revoked_by = NULL, revoked_at = NULL
        RETURNING tenant_id, principal, role, books, display_name, status, source, party_id`;
      const member = toMember(n!, keys);
      await this.audit(tx, tenant, principal, [{ type: "MemberAdded", data: { principal, role: "superuser", books: null, source: "dev",
        displayName: member.displayName, reactivated: !!prev } }]);
      if (session) await this.bindSession(tx, tenant, session, principal, null);
      return member;
    });
  }

  /**
   * Demo guest sign-in (KUBER_GUEST_WORKSPACES only): the workspace's shared guest Superuser, created on first use.
   * No proof of identity, by design: the workspace is a public demo. Every visitor is the same principal.
   */
  async guestSignIn(tenant: string, session?: string | null): Promise<Member> {
    this.validTenant(tenant);
    if (!this.guestWorkspaces.includes(tenant)) throw denied(`workspace ${tenant} is not open to guests`);
    const keys = await this.store.keys(tenant);
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<Row[]>`SELECT tenant_id, principal, role, books, display_name, status, source, party_id
      FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${GUEST_PRINCIPAL} AND status = 'active'`);
    const member = r ? toMember(r, keys) : await this.addMember(tenant, "system:guest-access", { principal: GUEST_PRINCIPAL, books: null, displayName: "Guest", source: "operator" });
    if (session) await this.store.tenantTx(tenant, (tx) => this.bindSession(tx, tenant, session, GUEST_PRINCIPAL, null));
    return member;
  }

  // ------------------------------------------------------------------ passkey and session revocation
  /**
   * Passkeys (never the key material). With `principal`: that member's, revoked ones included.
   * Without: the active passkeys of every active member (member management).
   */
  async credentials(tenant: string, principal?: string): Promise<Credential[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ credential_id: string; principal: string; transports: string[]; created_at: Date; last_used_at: Date | null; revoked_at: Date | null }[]>`
      SELECT c.credential_id, c.principal, c.transports, c.created_at, c.last_used_at, c.revoked_at FROM identity.credentials c
      ${principal !== undefined
        ? tx`WHERE c.tenant_id = ${tenant} AND c.principal = ${principal}`
        : tx`JOIN identity.members m ON m.tenant_id = c.tenant_id AND m.principal = c.principal AND m.status = 'active'
             WHERE c.tenant_id = ${tenant} AND c.revoked_at IS NULL`}
      ORDER BY c.created_at`);
    return rows.map((r) => ({ credentialId: r.credential_id, principal: r.principal, transports: r.transports, createdAt: r.created_at.toISOString(),
      lastUsedAt: r.last_used_at?.toISOString() ?? null, revokedAt: r.revoked_at?.toISOString() ?? null }));
  }

  /**
   * Revoke a passkey: it can no longer sign in, and sessions bound to it at sign-in stop working.
   * `by` may revoke its own passkeys; `anyMember` (members.manage, checked by the caller) any in the
   * workspace. The workspace's only superuser keeps at least one passkey, or nobody could manage it
   * again without operator tooling.
   */
  async revokeCredential(tenant: string, by: string, credentialId: string, opts: { anyMember?: boolean } = {}) {
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [c] = await tx<{ principal: string; revoked_at: Date | null }[]>`
        SELECT principal, revoked_at FROM identity.credentials WHERE tenant_id = ${tenant} AND credential_id = ${credentialId} FOR UPDATE`;
      if (!c || (!opts.anyMember && c.principal !== by)) throw new IdentityError("not_found", "no such passkey", 404);
      if (c.principal !== by) this.guestCannot(tenant, by, "revoke other people's passkeys");
      if (c.revoked_at) return;
      const [n] = await tx<{ owner: boolean; owners: number; mine: number }[]>`
        SELECT EXISTS (SELECT 1 FROM identity.members WHERE tenant_id = ${tenant} AND principal = ${c.principal} AND role IN ('superuser', 'owner') AND status = 'active') AS owner,
               (SELECT count(*)::int FROM identity.members WHERE tenant_id = ${tenant} AND role IN ('superuser', 'owner') AND status = 'active') AS owners,
               (SELECT count(*)::int FROM identity.credentials WHERE tenant_id = ${tenant} AND principal = ${c.principal} AND revoked_at IS NULL) AS mine`;
      if (n!.owner && n!.owners <= 1 && n!.mine <= 1) throw new IdentityError("last_owner_passkey", "the workspace's only owner keeps at least one passkey", 409);
      await tx`UPDATE identity.credentials SET revoked_at = now(), revoked_by = ${by} WHERE tenant_id = ${tenant} AND credential_id = ${credentialId}`;
      await this.audit(tx, tenant, by, [{ type: "CredentialRevoked", data: { principal: c.principal, credentialId } }]);
    });
  }

  /** Record which principal and passkey a web session was issued for (first binding wins). */
  private async bindSession(tx: TransactionSql, tenant: string, session: string, principal: string, credentialId: string | null, deviceId: string | null = null) {
    await tx`INSERT INTO identity.sessions (tenant_id, session_hash, principal, credential_id, device_id)
      VALUES (${tenant}, ${sessionHash(session)}, ${principal}, ${credentialId}, ${deviceId}) ON CONFLICT (tenant_id, session_hash) DO NOTHING`;
  }

  /**
   * Sign-out: revoke a session id. Works for sessions the core never saw bound (revocation list),
   * and is idempotent. `by` is the signed-in principal the session belongs to.
   */
  async revokeSession(tenant: string, session: string, by: string) {
    const h = sessionHash(session);
    await this.store.tenantTx(tenant, async (tx) => {
      await this.lockTenant(tx, tenant);
      const [prev] = await tx<{ revoked_at: Date | null; principal: string | null }[]>`
        SELECT revoked_at, principal FROM identity.sessions WHERE tenant_id = ${tenant} AND session_hash = ${h} FOR UPDATE`;
      if (prev?.revoked_at) return;
      if (prev) await tx`UPDATE identity.sessions SET revoked_at = now(), revoked_by = ${by} WHERE tenant_id = ${tenant} AND session_hash = ${h}`;
      else await tx`INSERT INTO identity.sessions (tenant_id, session_hash, principal, revoked_at, revoked_by) VALUES (${tenant}, ${h}, ${by}, now(), ${by})`;
      await this.audit(tx, tenant, by, [{ type: "SessionRevoked", data: { session: h, principal: prev?.principal ?? by } }]);
    });
  }

  /**
   * Is this session still good for `principal`? No when it was revoked, when it was bound to
   * another principal, or when the passkey or paired device it was issued for has been revoked. A session the core
   * has no record of (issued before binding existed, or by development tooling) is good until revoked.
   */
  async sessionActive(tenant: string, session: string, principal: string): Promise<boolean> {
    const [r] = await this.store.tenantTx(tenant, (tx) => tx<{ revoked: boolean; principal: string | null; credential_revoked: boolean; device_revoked: boolean }[]>`
      SELECT s.revoked_at IS NOT NULL AS revoked, s.principal, c.revoked_at IS NOT NULL AS credential_revoked, d.revoked_at IS NOT NULL AS device_revoked
      FROM identity.sessions s LEFT JOIN identity.credentials c ON c.tenant_id = s.tenant_id AND c.credential_id = s.credential_id
      LEFT JOIN identity.devices d ON d.tenant_id = s.tenant_id AND d.device_id = s.device_id
      WHERE s.tenant_id = ${tenant} AND s.session_hash = ${sessionHash(session)}`);
    if (!r) return true;
    return !r.revoked && !r.credential_revoked && !r.device_revoked && (r.principal === null || r.principal === principal);
  }

  // ------------------------------------------------------------------ signed commands (design 14.4, 16.4)
  /** Active passkeys of a member. */
  async passkeyCount(tenant: string, principal: string, tx?: TransactionSql): Promise<number> {
    const q = (t: TransactionSql) => t<{ n: number }[]>`
      SELECT count(*)::int AS n FROM identity.credentials WHERE tenant_id = ${tenant} AND principal = ${principal} AND revoked_at IS NULL`;
    const [r] = tx ? await q(tx) : await this.store.tenantTx(tenant, q);
    return r!.n;
  }

  /**
   * Owners and controllers with exactly one active passkey (design 16.4: they must register two).
   * Members with none (operator-added, development sign-in) have nothing to sign with yet and are
   * not listed; with `requireTwoAuthenticators` on they cannot sign either.
   */
  async singlePasskeyPeople(tenant: string): Promise<string[]> {
    const rows = await this.store.tenantTx(tenant, (tx) => tx<{ principal: string }[]>`
      SELECT m.principal FROM identity.members m
      JOIN identity.credentials c ON c.tenant_id = m.tenant_id AND c.principal = m.principal AND c.revoked_at IS NULL
      WHERE m.tenant_id = ${tenant} AND m.status = 'active' AND m.role IN ${tx([...TWO_AUTHENTICATOR_ROLES])}
      GROUP BY m.principal HAVING count(*) = 1 ORDER BY m.principal`);
    return rows.map((r) => r.principal);
  }

  /** For /me: how many passkeys the member has and, for an owner or controller with one, the warning. */
  async passkeyStatus(tenant: string, principal: string): Promise<{ passkeys: number; requireTwoAuthenticators: boolean; warnings: { code: string; message: string }[] }> {
    const [n, s] = await Promise.all([this.passkeyCount(tenant, principal), this.settings(tenant)]);
    const warnings: { code: string; message: string }[] = [];
    if (TWO_AUTHENTICATOR_ROLES.has(roleOf(principal)) && n === 1) {
      warnings.push({ code: "single_passkey", message: s.requireTwoAuthenticators
        ? "You have one passkey. This workspace requires owners and controllers to register a second one before approving high-risk commands."
        : "You have only one passkey. Register a second one (another device or security key) so losing it does not lock you out of approving." });
    }
    return { passkeys: n, requireTwoAuthenticators: s.requireTwoAuthenticators, warnings };
  }

  /** Refuse when the tenant requires two authenticators and this owner or controller has fewer. */
  async requireSecondPasskey(tenant: string, principal: string, tx?: TransactionSql): Promise<void> {
    if (!TWO_AUTHENTICATOR_ROLES.has(roleOf(principal))) return;
    if (!(await this.settings(tenant, tx)).requireTwoAuthenticators) return;
    const n = await this.passkeyCount(tenant, principal, tx);
    if (n < 2) throw new IdentityError("second_passkey_required",
      `this workspace requires owners and controllers to register a second passkey before approving high-risk commands (you have ${n})`, 403);
  }

  /**
   * Step 1 of a signed command: WebAuthn options whose challenge is the digest of exactly `intent`
   * (built by the caller from the command itself), for the principal's own active passkeys.
   */
  async signingOptions(tenant: string, principal: string, intent: SigningIntent) {
    this.validTenant(tenant);
    try { return await this.signing.options(tenant, principal, intent); } catch (e) { throw asIdentityError(e); }
  }

  /**
   * Step 2: a verifier for the command's transaction. Pass the returned function as the command's
   * `attest`: it checks `response` is `principal`'s user-verified passkey signature over exactly
   * `intent`, consumes the single-use request and returns what the command's event stores.
   */
  signedCommand(tenant: string, principal: string, intent: SigningIntent, response: AuthenticationResponseJSON): (tx: TransactionSql) => Promise<CommandSignature> {
    return async (tx) => {
      try { return await this.signing.verify(tx, tenant, principal, intent, response); } catch (e) { throw asIdentityError(e); }
    };
  }

  /**
   * DEVELOPMENT SIGN-IN ONLY: the legacy `su` freshness path, as a fallback for a member who has no
   * passkey while development sign-in is enabled. Returns a record labelled "dev-step-up" (not a
   * signature), or null when the fallback does not apply (production, a member with a passkey, no
   * or stale step-up claim). Two-authenticator enforcement still applies.
   */
  async devAttestation(tenant: string, principal: string, stepUpAt: number | undefined): Promise<CommandSignature | null> {
    const guest = this.isGuest(tenant, principal);
    if (!this.o.devSignIn && !guest) return null;
    if (!stepUpFresh({ principal, su: stepUpAt }, this.now(), STEP_UP_MAX_AGE_MS)) return null;
    if ((await this.passkeyCount(tenant, principal)) > 0) return null;
    // The demo guest confirms without a passkey by design (it cannot hold one); recorded as such.
    if (guest) return { kind: "dev-step-up", note: GUEST_STEP_UP_NOTE, stepUpAt: stepUpAt!, principal };
    await this.requireSecondPasskey(tenant, principal);
    return { kind: "dev-step-up", note: DEV_STEP_UP_NOTE, stepUpAt: stepUpAt!, principal };
  }

  /**
   * Offline verification of every stored command signature in a tenant (`ops verify-signatures`,
   * evidence): each webauthn record is re-checked against the event it is stored in and the stored
   * public key of its credential (revoked keys still verify what they signed). Also lists
   * development confirmations and period operations committed without a signature.
   */
  async verifySignatures(tenant: string): Promise<SignatureReport> {
    const report: SignatureReport = { tenant, checked: 0, valid: 0, failures: [], devStepUps: [], unsignedPeriodOps: [] };
    const keys = new Map<string, { publicKey: Uint8Array; principal: string } | null>();
    let after = "0";
    for (;;) {
      const events = await this.store.tenantTx(tenant, (tx) => this.store.readEvents({ tenantId: tenant, types: [...SIGNED_EVENT_TYPES], after, limit: 500 }, tx));
      if (!events.length) break;
      after = events.at(-1)!.globalPosition;
      for (const env of events) {
        const sig = (env.data as { signature?: CommandSignature }).signature;
        if (!sig) {
          const d = env.data as { gate?: string; planId?: string; approvedBy?: string };
          if (env.type === "PlanApproved" && d.gate === "human" && !d.approvedBy && !/^(agent|system):/.test(env.meta.principal))
            report.unsignedPeriodOps.push({ eventId: env.eventId, planId: d.planId!, principal: env.meta.principal });
          continue;
        }
        if (sig.kind === "dev-step-up") { report.devStepUps.push({ eventId: env.eventId, type: env.type, principal: env.meta.principal }); continue; }
        report.checked++;
        const problems = await this.verifyStoredSignature(tenant, env, sig, keys);
        if (problems.length) report.failures.push({ eventId: env.eventId, type: env.type, streamId: env.streamId, problems });
        else report.valid++;
      }
    }
    return report;
  }

  /** Re-check one stored signature against its event (evidence records call this too). */
  async verifyStoredSignature(tenant: string, env: Pick<Envelope, "type" | "data" | "meta">, sig: CommandSignature,
                              cache = new Map<string, { publicKey: Uint8Array; principal: string } | null>()): Promise<string[]> {
    if (sig.kind !== "webauthn") return ["not a signature: development step-up"];
    const binding = expectedBinding(env);
    if (!binding) return [`${env.type} does not carry command signatures`];
    let key = cache.get(sig.credentialId);
    if (key === undefined) {
      const [c] = await this.store.tenantTx(tenant, (tx) => tx<{ public_key: Buffer; principal: string }[]>`
        SELECT public_key, principal FROM identity.credentials WHERE tenant_id = ${tenant} AND credential_id = ${sig.credentialId}`);
      key = c ? { publicKey: new Uint8Array(c.public_key), principal: c.principal } : null;
      cache.set(sig.credentialId, key);
    }
    const problems = await verifyCommandSignature(sig, binding, key?.publicKey ?? null);
    // The passkey belonged to the signer (or moved to their successor on a role change).
    if (key && !(await this.samePerson(tenant, sig.inputs.principal, key.principal))) problems.push(`credential ${sig.credentialId} belongs to ${key.principal}, not the signer ${sig.inputs.principal}`);
    return problems;
  }
}

const asIdentityError = (e: unknown) => (e instanceof SigningError ? new IdentityError(e.code, e.message, e.statusCode) : e);
