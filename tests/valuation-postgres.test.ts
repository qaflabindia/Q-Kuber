/** Real RLS, signed HTTP, licence migration and concurrent retries. Uses only synthetic fixtures. */
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import type { Cell } from "@kuber/core";
import { buildServer } from "@kuber/core";
import { generateLicenceKeyPair, issueLicenceKey, parsePublicKey } from "@kuber/identity";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

const enabled = process.env.KUBER_VALUATION_POSTGRES === "1";
describe.skipIf(!enabled)("premium valuation on PostgreSQL", () => {
  let cell: Cell, stop: () => Promise<void>, app: ReturnType<typeof buildServer>, send: ReturnType<typeof signedInject>;
  const vendor = generateLicenceKeyPair(), time = { value: Date.parse("2026-11-15T00:00:00Z") };
  const base = "/v1/tenants/valuation-fixture/books/main/valuations", tenant = "valuation-fixture";
  const engagementId = randomUUID();
  const mandate = { subjectCompany: "Fixture Ltd", subjectEntityRef: "fixture", purpose: "investment_decision", basis: "investment_value",
    accountingBasis: "IND_AS", unitOfAccount: "operating_enterprise", securityRef: null, valuationDate: "2026-09-30", informationCutoff: "2026-09-30", currency: "INR", intendedUse: "Integration fixture only" };
  beforeAll(async () => {
    ({ cell, stop } = await startCell({ value: "2026-11-15" }, { identity: { now: () => time.value, licencePublicKeys: [parsePublicKey(vendor.publicKey)] } }));
    await enrol(cell, tenant, ["superuser:owner", "staff:maker", "auditor:reviewer", "controller:checker"]);
    await enrol(cell, "valuation-other", ["superuser:owner"]);
    await cell.gl.openBook(tenant, "main", "Fixture", "company", "superuser:owner");
    await cell.gl.openBook(tenant, "restricted", "Restricted", "company", "superuser:owner");
    await cell.gl.openBook("valuation-other", "main", "Other", "company", "superuser:owner");
    await enrol(cell, tenant, ["staff:limited"], ["restricted"]);
    app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } }); send = signedInject(app);
  }, 120_000);
  afterAll(async () => { await app?.close(); await stop?.(); });
  const grant = (features?: ["valuation"], issuedAt = "2026-11-15T00:00:00Z") => issueLicenceKey(vendor.privateKeyPem, {
    tenant, seats: 10, plan: "premium", validUntil: "2026-11-16", graceDays: 1, issuer: "Fixture provider", issuedAt, ...(features ? { features } : {}),
  });
  it("migrates legacy licences without grants; v2 persists signed features and audit history", async () => {
    await cell.identity.applyLicenceKey(tenant, "superuser:owner", grant(undefined, "2026-11-14T00:00:00Z"));
    expect((await cell.identity.licence(tenant)).features).toEqual([]);
    const denied = await send({ method: "POST", url: `${base}/engagements`, tenant, principal: "staff:maker", payload: { engagementId, mandate } });
    expect(denied.statusCode).toBe(402);
    const key = grant(["valuation"]);
    await expect(cell.identity.applyLicenceKey("valuation-other", "superuser:owner", key)).rejects.toMatchObject({ code: "licence_other_workspace" });
    const applied = await send({ method: "POST", url: `/v1/tenants/${tenant}/licence/key`, tenant, principal: "superuser:owner", payload: { key } });
    expect(applied.statusCode).toBe(200);
    expect(applied.json().features).toEqual(["valuation"]);
    await expect(cell.identity.applyLicenceKey(tenant, "superuser:owner", grant(undefined, "2026-11-14T00:00:00Z"))).rejects.toMatchObject({ code: "licence_key_stale" });
    const events = await cell.store.readStream(tenant, `${tenant}/identity`);
    expect(events.filter((e) => e.type === "LicenceSet").at(-1)?.data).toMatchObject({ features: ["valuation"], previous: { features: [] } });
  });
  it("concurrent retries create one event; signed endpoints enforce actor, tenant and book scope", async () => {
    const responses = await Promise.all(Array.from({ length: 4 }, () => send({ method: "POST", url: `${base}/engagements`, tenant, principal: "staff:maker", payload: { engagementId, mandate } })));
    expect(responses.map((r) => r.statusCode)).toEqual([201, 201, 201, 201]);
    expect(await cell.valuation.list(tenant, "main", "auditor:reviewer")).toHaveLength(1);
    expect(await cell.valuation.lineage(tenant, "main", "auditor:reviewer", engagementId)).toHaveLength(1);
    expect((await send({ method: "GET", url: `${base}/${engagementId}`, tenant, principal: "staff:limited" })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(401);
    await expect(cell.valuation.detail("valuation-other", "main", "superuser:owner", engagementId)).rejects.toMatchObject({ status: 404 });
    await expect(cell.valuation.detail(tenant, "restricted", "superuser:owner", engagementId)).rejects.toMatchObject({ status: 404 });
    const raw = await cell.store.tenantTx("valuation-other", async (tx) => tx`SELECT stream_id FROM es.events WHERE stream_id = ${`${tenant}/valuation/main`}`);
    expect(raw).toHaveLength(0);
  });
  it("persists sources and frozen manifests through the encrypted event store", async () => {
    const sourceId = randomUUID(), runId = randomUUID();
    const source = { sourceId, title: "Fixture statements", documentRef: "fixture:statements", sourceSpan: "Page 1, revenue",
      declaredSha256: "a".repeat(64), evidenceClass: "S1", effectiveDate: "2026-06-30", publishedAt: "2026-07-01", availableAsOf: "2026-07-01" };
    await cell.valuation.registerSource(tenant, "main", "staff:maker", engagementId, source);
    const money = (key: string, value: string) => ({ key, value, unit: "currency_units", currency: "INR", evidenceClass: "S1", sourceId, rationale: "Synthetic fixture amount" });
    const ratio = (key: string, value: string) => ({ key, value, unit: "ratio", currency: null, evidenceClass: "S1", sourceId: null, rationale: "Synthetic fixture rate" });
    const input = { runId, method: "dcf", sourceIds: [sourceId], assumptions: [money("fcff.1", "100.25"), money("fcff.2", "110"), money("fcff.3", "121"),
      ratio("discount_rate", "0.10"), ratio("terminal_growth", "0.02"), money("net_debt", "50")], scenarioVersion: "base-v1", seed: null };
    const results = await Promise.all([1, 2].map(() => cell.valuation.prepareRun(tenant, "main", "staff:maker", engagementId, input)));
    expect(results[0]).toEqual(results[1]);
    const detail = await cell.valuation.detail(tenant, "main", "auditor:reviewer", engagementId);
    expect(detail.sources).toHaveLength(1); expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]?.manifest.assumptions.find((a) => a.key === "fcff.1")?.value).toBe("100.25");
    expect(await cell.valuation.lineage(tenant, "main", "auditor:reviewer", engagementId)).toHaveLength(3);
  });
  it("AVM-001 executes, reviews and approves over signed HTTP with separation of duties on PostgreSQL", async () => {
    const detail = await cell.valuation.detail(tenant, "main", "auditor:reviewer", engagementId), runId = detail.runs[0]!.runId;
    const at = (path: string) => `${base}/${engagementId}/runs/${runId}/${path}`;
    const executed = await send({ method: "POST", url: at("execute"), tenant, principal: "staff:maker", payload: {} });
    expect(executed.statusCode).toBe(201);
    const { resultHash, result } = executed.json();
    expect(result.equityValue).toMatch(/^\d+\.\d{2}$/);
    expect((await send({ method: "POST", url: at("reviews"), tenant, principal: "staff:maker", payload: { reviewId: randomUUID(), resultHash, outcome: "accepted", comments: "Self review" } })).statusCode).toBe(403);
    expect((await send({ method: "POST", url: at("reviews"), tenant, principal: "controller:checker", payload: { reviewId: randomUUID(), resultHash, outcome: "accepted", comments: "Inputs agree to the pack" } })).statusCode).toBe(201);
    const report = await send({ method: "GET", url: at("report"), tenant, principal: "auditor:reviewer" });
    expect(report.json()).toMatchObject({ integrity: "unapproved" });
    const approved = await send({ method: "POST", url: at("approve"), tenant, principal: "superuser:owner", payload: { resultHash, reportHash: report.json().reportHash, statement: "Approved for the investment committee" } });
    expect(approved.statusCode).toBe(201);
    expect((await send({ method: "GET", url: at("report"), tenant, principal: "auditor:reviewer" })).json()).toMatchObject({ integrity: "approved" });
    expect((await send({ method: "POST", url: at("approve"), tenant, principal: "auditor:reviewer", payload: {} })).statusCode).toBe(403);
  });
  it("expiry and removal stop direct/API writes while preserving authorized evidence reads", async () => {
    time.value = Date.parse("2026-11-18T00:00:00Z");
    expect((await cell.valuation.access(tenant, "main", "staff:maker")).enabled).toBe(false);
    await expect(cell.valuation.create(tenant, "main", "staff:maker", { engagementId: randomUUID(), mandate })).rejects.toMatchObject({ code: "premium_required" });
    expect((await cell.valuation.detail(tenant, "main", "auditor:reviewer", engagementId)).engagement.engagementId).toBe(engagementId);
    time.value = Date.parse("2026-11-15T12:00:00Z");
    await cell.identity.applyLicenceKey(tenant, "superuser:owner", grant(undefined, "2026-11-15T12:00:00Z"));
    const removed = await send({ method: "POST", url: `${base}/engagements`, tenant, principal: "staff:maker", payload: { engagementId: randomUUID(), mandate } });
    expect(removed.statusCode).toBe(402);
    expect((await cell.identity.licence(tenant)).features).toEqual([]);
    await cell.identity.revoke(tenant, "superuser:owner", "auditor:reviewer");
    await expect(cell.valuation.detail(tenant, "main", "auditor:reviewer", engagementId)).rejects.toMatchObject({ statusCode: 403 });
  });
});
