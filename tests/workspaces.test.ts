import { describe, expect, it } from "vitest";
import {
  assertWorkspaceAccess, infrastructureNames, onboardingDigest, provisionRecord, workspaceIdFor,
  transitionWorkspace,
  type OnboardingRequest,
} from "../packages/workspaces/src/index.ts";

const request = (overrides: Partial<OnboardingRequest> = {}): OnboardingRequest => ({
  requestId: "req_20261029_001",
  idempotencyKey: "idem_20261029_001",
  tenantId: "ten_acme_001",
  region: "india-mumbai",
  environment: "staging",
  templateRevision: "template-2026.10.29",
  requestedOwner: "owner:acme",
  requestedAt: "2026-10-29T12:00:00.000Z",
  ...overrides,
});

describe("physical tenant workspace contract", () => {
  it("derives one opaque workspace and infrastructure identity for an onboarding retry", () => {
    const a = provisionRecord(request(), "2026-10-29T12:01:00.000Z");
    const b = provisionRecord(request(), "2026-10-29T12:02:00.000Z");
    expect(b.workspaceId).toBe(a.workspaceId);
    expect(b.databaseName).toBe(a.databaseName);
    expect(b.idempotencyDigest).toBe(a.idempotencyDigest);
    expect(a.databaseName).not.toContain("acme");
    expect(a.state).toBe("pending");
  });

  it("changes the workspace for a different idempotency key", () => {
    expect(workspaceIdFor(request())).not.toBe(workspaceIdFor(request({ idempotencyKey: "idem_20261029_002" })));
    expect(onboardingDigest(request())).not.toBe(onboardingDigest(request({ templateRevision: "template-2026.10.30" })));
  });

  it("keeps infrastructure names bounded and PII-free", () => {
    const names = infrastructureNames({ environment: "production", region: "india-hyderabad", workspaceId: workspaceIdFor(request()) });
    expect(names.databaseName).toMatch(/^kbr_production_india-hyderabad_/);
    expect(names.databaseName.length).toBeLessThanOrEqual(63);
    expect(names.volumeName).toContain("_pgdata");
    expect(names.credentialSecretRef).toMatch(/^kbr\/production\/workspace\/ws_/);
  });

  it("rejects a tenant or workspace substitution at the access boundary", () => {
    const record = provisionRecord(request(), "2026-10-29T12:01:00.000Z");
    const access = { tenantId: record.tenantId, workspaceId: record.workspaceId, databaseName: record.databaseName,
      credentialSecretRef: record.credentialSecretRef, expiresAt: "2027-10-29T13:00:00.000Z" };
    expect(() => assertWorkspaceAccess(access, record.tenantId, record.workspaceId, "2026-10-29T12:00:00.000Z")).not.toThrow();
    expect(() => assertWorkspaceAccess(access, "ten_other_001", record.workspaceId)).toThrow(/does not match/);
    expect(() => assertWorkspaceAccess(access, record.tenantId, "ws_other_001")).toThrow(/does not match/);
    expect(() => assertWorkspaceAccess({ ...access, expiresAt: "2026-10-29T11:00:00.000Z" }, record.tenantId, record.workspaceId, "2026-10-29T12:00:00.000Z")).toThrow(/expired/);
  });

  it("rejects non-opaque names and invalid lifecycle input before provisioning", () => {
    expect(() => provisionRecord(request({ tenantId: "Acme Ltd" }), "2026-10-29T12:01:00.000Z")).toThrow(/opaque/);
    expect(() => provisionRecord(request({ templateRevision: "" }), "2026-10-29T12:01:00.000Z")).toThrow(/templateRevision/);
    expect(() => provisionRecord(request(), "not-a-date")).toThrow(/ISO-8601/);
  });

  it("enforces provisioning and migration lifecycle transitions", () => {
    const pending = provisionRecord(request(), "2026-10-29T12:01:00.000Z");
    const provisioning = transitionWorkspace(pending, "provisioning", "2026-10-29T12:02:00.000Z");
    expect(() => transitionWorkspace(pending, "ready", "2026-10-29T12:02:00.000Z", "schema-1")).toThrow(/invalid workspace transition/);
    expect(() => transitionWorkspace(provisioning, "ready", "2026-10-29T12:03:00.000Z")).toThrow(/applied schema/);
    const ready = transitionWorkspace(provisioning, "ready", "2026-10-29T12:03:00.000Z", "schema-1");
    expect(ready.state).toBe("ready");
    expect(() => transitionWorkspace(ready, "pending", "2026-10-29T12:04:00.000Z")).toThrow(/invalid workspace transition/);
  });
});
