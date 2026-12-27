import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import {
  featureAccess, validateEvent, OWNER, ValuationMandate, PrepareValuationRun,
  type Envelope, type Licence, type FeatureAccess,
} from "@kuber/contracts";
import { can, generateLicenceKeyPair, issueLicenceKey, decodeLicenceKey, verifyLicenceKey, parsePublicKey } from "@kuber/identity";
import { ValuationService, ValuationError } from "@kuber/valuation";
import type { EventStore } from "@kuber/eventstore";
import type { Cell } from "@kuber/core";
import { registerValuationRoutes } from "../apps/core/src/valuation-routes.ts";

const mandate = { subjectCompany: "Fixture Ltd", subjectEntityRef: "fixture", purpose: "investment_decision", basis: "investment_value",
  accountingBasis: "IND_AS", unitOfAccount: "operating_enterprise", securityRef: null, valuationDate: "2026-09-30", informationCutoff: "2026-09-30", currency: "INR", intendedUse: "Synthetic test fixture only" };
const source = () => ({ sourceId: randomUUID(), title: "Synthetic financial statements", documentRef: "fixture:statements", sourceSpan: "Page 1, revenue schedule",
  declaredSha256: "a".repeat(64), evidenceClass: "S1", effectiveDate: "2026-06-30", publishedAt: "2026-07-01", availableAsOf: "2026-07-01" });
const money = (key: string, value: string, sourceId: string | null = null) => ({ key, value, unit: "currency_units", currency: "INR", evidenceClass: "S1", sourceId, rationale: "Synthetic fixture amount" });
const rate = (key: string, value: string) => ({ key, value, unit: "ratio", currency: null, evidenceClass: "S1", sourceId: null, rationale: "Synthetic fixture rate" });
const run = (sourceId: string) => ({ runId: randomUUID(), method: "dcf", sourceIds: [sourceId], assumptions: [
  money("fcff.1", "100", sourceId), money("fcff.2", "110"), money("fcff.3", "121"), rate("discount_rate", "0.10"), rate("terminal_growth", "0.02"), money("net_debt", "50"),
], scenarioVersion: "base-v1", seed: null });

/** Boundary fixture: validates the real event contracts; PostgreSQL isolation is tested separately. */
function fixture() {
  const streams = new Map<string, Envelope[]>();
  const access: FeatureAccess = { feature: "valuation", enabled: false, reason: "not_licensed", validUntil: null };
  const tx = vi.fn(async () => []);
  const guard = { permit: vi.fn(async (tenant: string, principal: string, action: string, scope?: { book?: string }) => {
    if (tenant !== "acme" || scope?.book !== "main" || !can(principal.split(":")[0]!, action as never)) throw Object.assign(new Error("Forbidden"), { status: 403 });
  }) };
  const store = {
    tenantTx: async (_t: string, fn: (tx: unknown) => unknown) => fn(tx),
    readStream: async (tenant: string, stream: string) => structuredClone(streams.get(`${tenant}|${stream}`) ?? []),
    append: async (owner: string, tenant: string, request: { streamId: string; expected: number; events: { type: keyof typeof OWNER; data: unknown }[] }, meta: { principal: string }) => {
      const key = `${tenant}|${request.streamId}`, old = streams.get(key) ?? [];
      if (request.expected !== old.length) throw new Error("Conflict");
      const events = request.events.map((e, n) => {
        if (OWNER[e.type] !== owner) throw new Error("Wrong event owner");
        return { type: e.type, data: validateEvent(e.type, e.data), streamVersion: old.length + n + 1, meta } as Envelope;
      });
      streams.set(key, [...old, ...events]); return events;
    },
  };
  const assertPremium = vi.fn(async () => { if (!access.enabled) throw Object.assign(new Error("Premium required"), { status: 402, code: "premium_required" }); });
  const service = new ValuationService({ store: store as unknown as EventStore, guard, assertPremium,
    access: async () => ({ ...access }), requireBook: async () => {}, now: () => "2026-11-15T00:00:00.000Z" });
  return { service, access, streams, assertPremium, guard };
}

describe("premium licences", () => {
  const key = generateLicenceKeyPair(), trusted = [parsePublicKey(key.publicKey)];
  const fields = { tenant: "acme", seats: 10, plan: "premium", validUntil: "2027-01-01", graceDays: 3, issuer: "Fixture provider" };
  const licence: Licence = { ...fields, used: 1, reserved: 0, source: "key" };
  it("legacy keys remain verifiable but their plan name grants nothing", () => {
    const encoded = issueLicenceKey(key.privateKeyPem, fields);
    expect(encoded).toMatch(/^KUBER-LIC-1\./);
    expect(verifyLicenceKey(encoded, trusted).v).toBe(1);
    expect(featureAccess(licence, "valuation", "2026-11-15").enabled).toBe(false);
  });
  it("v2 explicitly signs feature grants and rejects tampering and version mismatch", () => {
    const encoded = issueLicenceKey(key.privateKeyPem, { ...fields, features: ["valuation"] });
    expect(encoded).toMatch(/^KUBER-LIC-2\./);
    expect(verifyLicenceKey(encoded, trusted)).toMatchObject({ v: 2, features: ["valuation"] });
    const [prefix, body, signature] = encoded.split(".");
    const changed = JSON.parse(Buffer.from(body!, "base64url").toString()); changed.features = [];
    expect(() => verifyLicenceKey(`${prefix}.${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`, trusted)).toThrow(/signature/);
    expect(() => decodeLicenceKey(encoded.replace("KUBER-LIC-2.", "KUBER-LIC-1."))).toThrow();
    expect(() => verifyLicenceKey(encoded, [parsePublicKey(generateLicenceKeyPair().publicKey)])).toThrow(/trust/);
  });
  it("expiry, renewal grace, missing grants and malformed dates fail closed", () => {
    const paid = { ...licence, features: ["valuation"] as const };
    const l = { ...paid, features: [...paid.features] };
    expect(featureAccess(l, "valuation", "2027-01-04").enabled).toBe(true);
    expect(featureAccess(l, "valuation", "2027-01-05")).toMatchObject({ enabled: false, reason: "expired" });
    expect(featureAccess({ ...l, features: [] }, "valuation", "2026-11-15").enabled).toBe(false);
    expect(featureAccess({ ...l, source: null }, "valuation", "2026-11-15").enabled).toBe(false);
    expect(featureAccess({ ...l, validUntil: "2026-02-31" }, "valuation", "2026-11-15").enabled).toBe(false);
  });
});

describe("valuation boundary and immutable preparation", () => {
  it("denies unpaid direct calls, rejects role/book/tenant bypasses, and permits no agent self-approval", async () => {
    const f = fixture(), input = { engagementId: randomUUID(), mandate };
    await expect(f.service.create("acme", "main", "staff:a", input)).rejects.toMatchObject({ status: 402 });
    expect(f.streams.size).toBe(0);
    f.access.enabled = true;
    for (const [tenant, book, principal] of [["other", "main", "staff:a"], ["acme", "other", "staff:a"], ["acme", "main", "auditor:a"], ["acme", "main", "agent:a"], ["acme", "main", "admin:a"]]) {
      await expect(f.service.create(tenant!, book!, principal!, input)).rejects.toMatchObject({ status: 403 });
    }
    expect(can("agent", "valuation.approve")).toBe(false);
  });
  it("freezes idempotent mandates and source versions and prevents hindsight or scope injection", async () => {
    const f = fixture(); f.access.enabled = true;
    const input = { engagementId: randomUUID(), mandate }, create = () => f.service.create("acme", "main", "staff:a", input);
    expect(await create()).toEqual(await create());
    await expect(f.service.create("acme", "main", "staff:a", { ...input, mandate: { ...mandate, currency: "USD" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
    const src = source(), save = () => f.service.registerSource("acme", "main", "staff:a", input.engagementId, src);
    expect(await save()).toEqual(await save());
    await expect(f.service.registerSource("acme", "main", "staff:a", input.engagementId, { ...src, declaredSha256: "b".repeat(64) })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.service.registerSource("acme", "main", "staff:a", input.engagementId, { ...source(), availableAsOf: "2026-11-01" })).rejects.toMatchObject({ code: "future_information" });
    await expect(f.service.create("acme", "main", "staff:a", { ...input, tenant: "other" })).rejects.toBeInstanceOf(ZodError);
    expect((await f.service.lineage("acme", "main", "auditor:a", input.engagementId)).length).toBe(2);
  });
  it("binds frozen runs to sources and assumptions, rejects mixed currency, never fabricates results", async () => {
    const f = fixture(); f.access.enabled = true;
    const { engagementId } = await f.service.create("acme", "main", "staff:a", { engagementId: randomUUID(), mandate });
    const src = source(); await f.service.registerSource("acme", "main", "staff:a", engagementId, src);
    const input = run(src.sourceId), prepare = (i: unknown) => f.service.prepareRun("acme", "main", "staff:a", engagementId, i);
    const first = await prepare(input);
    expect(await prepare(input)).toEqual(first);
    expect(first).toMatchObject({ status: "PREPARED", manifest: { modelVersion: "dcf-v1", mandate } });
    expect(first).not.toHaveProperty("result");
    await expect(prepare({ ...input, scenarioVersion: "upside-v1" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(prepare({ ...input, runId: randomUUID(), sourceIds: [randomUUID()] })).rejects.toMatchObject({ code: "source_not_found" });
    await expect(prepare({ ...input, assumptions: [{ ...input.assumptions[0], unit: "currency_units", currency: "USD" }] })).rejects.toMatchObject({ code: "currency_mismatch" });
    const other = await f.service.create("acme", "main", "staff:a", { engagementId: randomUUID(), mandate });
    await expect(f.service.prepareRun("acme", "main", "staff:a", other.engagementId, { ...input, runId: randomUUID() })).rejects.toMatchObject({ code: "source_not_found" });
    await expect(prepare({ ...input, runId: randomUUID(), assumptions: input.assumptions.filter((a) => a.key !== "net_debt") })).rejects.toMatchObject({ code: "invalid_model_inputs", status: 422 });
    f.access.enabled = false; f.access.reason = "expired";
    expect((await f.service.detail("acme", "main", "auditor:a", engagementId)).runs).toHaveLength(1);
    await expect(prepare({ ...input, runId: randomUUID() })).rejects.toMatchObject({ status: 402 });
    await expect(f.service.executeRun("acme", "main", "controller:a", engagementId, first.runId)).rejects.toMatchObject({ status: 402 });
    await expect(f.service.detail("acme", "other", "auditor:a", engagementId)).rejects.toMatchObject({ status: 403 });
  });
  it("rejects invalid dates, ambiguous units, duplicate assumptions and missing simulation seeds", () => {
    expect(ValuationMandate.safeParse({ ...mandate, valuationDate: "2026-02-31" }).success).toBe(false);
    expect(ValuationMandate.safeParse({ ...mandate, informationCutoff: "2026-10-01" }).success).toBe(false);
    expect(ValuationMandate.safeParse({ ...mandate, unitOfAccount: "security" }).success).toBe(false);
    expect(ValuationMandate.safeParse({ ...mandate, basis: "fair_value", accountingBasis: "not_applicable" }).success).toBe(false);
    const r = run(randomUUID());
    expect(PrepareValuationRun.safeParse({ ...r, assumptions: [...r.assumptions, ...r.assumptions] }).success).toBe(false);
    expect(PrepareValuationRun.safeParse({ ...r, method: "simulation" }).success).toBe(false);
  });
  it("HTTP preparation cannot bypass the service paywall", async () => {
    const f = fixture(), app = Fastify();
    app.setErrorHandler((e, _req, reply) => reply.code((e as { status?: number }).status ?? 400).send({ error: (e as { code?: string }).code }));
    registerValuationRoutes(app, { valuation: f.service } as Cell, async () => ({ tenant: "acme", principal: "staff:a", member: { role: "staff" } as never }));
    const payload = { engagementId: randomUUID(), mandate }, base = "/v1/tenants/acme/books/main/valuations";
    try {
      expect((await app.inject({ method: "POST", url: `${base}/engagements`, payload })).statusCode).toBe(402);
      f.access.enabled = true;
      expect((await app.inject({ method: "POST", url: `${base}/engagements`, payload })).statusCode).toBe(201);
      expect((await app.inject({ method: "POST", url: `${base}/${payload.engagementId}/runs/${randomUUID()}/execute`, payload: {} })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: `${base}/access` })).json()).toMatchObject({ stage: "controlled", canPrepare: true, canRun: true, canReview: false, canApprove: false });
      f.access.enabled = false;
      expect((await app.inject({ method: "GET", url: `${base}/access` })).json()).toMatchObject({ canPrepare: false, canRun: false });
    } finally { await app.close(); }
  });
});

describe("AVM-001 execution, independent review and approval", () => {
  const fvMandate = { ...mandate, purpose: "financial_reporting", basis: "fair_value", accountingBasis: "IFRS", intendedUse: "Fair value of an unlisted equity investment" };
  async function executed(f: ReturnType<typeof fixture>, m: object = fvMandate) {
    f.access.enabled = true;
    const { engagementId } = await f.service.create("acme", "main", "staff:maker", { engagementId: randomUUID(), mandate: m });
    const src = { ...source(), evidenceClass: "F1" }; await f.service.registerSource("acme", "main", "staff:maker", engagementId, src);
    const input = run(src.sourceId), assumptions = input.assumptions.map((a) => ({ ...a, evidenceClass: "A1" }));
    const prepared = await f.service.prepareRun("acme", "main", "staff:maker", engagementId, { ...input, assumptions });
    const execution = await f.service.executeRun("acme", "main", "staff:maker", engagementId, prepared.runId);
    return { engagementId, src, runId: prepared.runId, execution };
  }
  it("AVM-001 executes the frozen manifest deterministically and classifies the fair value under IFRS 13", async () => {
    const f = fixture(), { engagementId, runId, execution } = await executed(f);
    expect(execution.result).toMatchObject({ method: "dcf", enterpriseValue: "1431.82", equityValue: "1381.82", currency: "INR" });
    expect(execution.result.fairValue).toMatchObject({ framework: "IFRS", level: 3, blockers: [], standard: "IFRS 13 Fair Value Measurement" });
    expect(execution.result.fairValue!.unobservableInputs).toContain("discount_rate");
    expect(await f.service.executeRun("acme", "main", "controller:other", engagementId, runId)).toEqual(execution);
    expect([...f.streams.values()][0]!.filter((e) => e.type === "ValuationRunExecuted")).toHaveLength(1);
  });
  it("AVM-001 separates preparer, verifier, reviewer and approver and binds every hash", async () => {
    const f = fixture(), { engagementId, src, runId, execution } = await executed(f);
    const verify = (who: string, sha = src.declaredSha256) => f.service.verifySource("acme", "main", who, engagementId, src.sourceId, { observedSha256: sha, note: "Compared with the signed statements" });
    await expect(verify("superuser:maker2")).resolves.toMatchObject({ outcome: "VERIFIED" });
    await expect(verify("controller:other", "b".repeat(64))).rejects.toMatchObject({ code: "source_already_verified" });
    const review = (who: string, outcome: "accepted" | "challenged", resultHash = execution.resultHash) =>
      f.service.reviewRun("acme", "main", who, engagementId, runId, { reviewId: randomUUID(), resultHash, outcome, comments: "Checked discount rate build-up and terminal growth" });
    await expect(review("staff:maker", "accepted")).rejects.toMatchObject({ status: 403 });
    await expect(review("controller:rev", "accepted", "c".repeat(64))).rejects.toMatchObject({ code: "stale_result" });
    const report = async () => (await f.service.report("acme", "main", "auditor:a", engagementId, runId)).reportHash;
    const approve = async (who: string, reportHash?: string) => f.service.approveRun("acme", "main", who, engagementId, runId,
      { resultHash: execution.resultHash, reportHash: reportHash ?? await report(), statement: "Approved as the fair value at 30 September 2026" });
    await expect(approve("controller:appr")).rejects.toMatchObject({ code: "review_required" });
    await review("controller:rev", "challenged");
    expect((await f.service.detail("acme", "main", "auditor:a", engagementId)).runs[0]!.state).toBe("CHALLENGED");
    await expect(approve("controller:appr")).rejects.toMatchObject({ code: "review_required" });
    const staleReport = await report();
    await review("controller:rev", "accepted");
    await expect(approve("controller:appr", staleReport)).rejects.toMatchObject({ code: "stale_report" });
    await expect(approve("staff:maker")).rejects.toMatchObject({ status: 403 });
    const approval = await approve("controller:appr");
    expect(approval).toMatchObject({ runId, supersedes: null, inputHash: execution.inputHash, resultHash: execution.resultHash });
    const detail = await f.service.detail("acme", "main", "auditor:a", engagementId);
    expect(detail).toMatchObject({ approvedRunId: runId, runs: [{ state: "APPROVED" }], sources: [{ state: "VERIFIED" }] });
    expect(await f.service.report("acme", "main", "auditor:a", engagementId, runId)).toMatchObject({ integrity: "approved", reportHash: approval.reportHash });
    await expect(review("controller:rev", "challenged")).rejects.toMatchObject({ code: "already_approved" });
    expect(can("agent", "valuation.review") || can("agent", "valuation.run") || can("staff", "valuation.approve")).toBe(false);
  });
  it("AVM-001 fair value approval needs verified, non-synthetic evidence; a rejected source cannot be reused", async () => {
    const f = fixture(), { engagementId, src, runId, execution } = await executed(f);
    await f.service.reviewRun("acme", "main", "controller:rev", engagementId, runId, { reviewId: randomUUID(), resultHash: execution.resultHash, outcome: "accepted", comments: "Inputs agree to the source pack" });
    const reportHash = (await f.service.report("acme", "main", "auditor:a", engagementId, runId)).reportHash;
    await expect(f.service.approveRun("acme", "main", "controller:appr", engagementId, runId, { resultHash: execution.resultHash, reportHash, statement: "Approved fair value" }))
      .rejects.toMatchObject({ code: "sources_unverified" });
    await expect(f.service.verifySource("acme", "main", "staff:maker", engagementId, src.sourceId, { observedSha256: src.declaredSha256, note: "Self check" })).rejects.toMatchObject({ status: 403 });
    expect(await f.service.verifySource("acme", "main", "controller:rev", engagementId, src.sourceId, { observedSha256: "d".repeat(64), note: "Document differs from the declared copy" }))
      .toMatchObject({ outcome: "REJECTED" });
    await expect(f.service.prepareRun("acme", "main", "staff:maker", engagementId, { ...run(src.sourceId) })).rejects.toMatchObject({ code: "source_rejected" });
    const synthetic = await executed(fixture(), { ...fvMandate, accountingBasis: "UK_GAAP" });
    const g = fixture(); g.access.enabled = true;
    const { engagementId: e2 } = await g.service.create("acme", "main", "staff:maker", { engagementId: randomUUID(), mandate: fvMandate });
    const s2 = source(); await g.service.registerSource("acme", "main", "staff:maker", e2, s2);
    const r2 = await g.service.prepareRun("acme", "main", "staff:maker", e2, run(s2.sourceId));
    const x2 = await g.service.executeRun("acme", "main", "staff:maker", e2, r2.runId);
    expect(x2.result.fairValue!.blockers.join(" ")).toMatch(/Synthetic or disputed sources/);
    expect(synthetic.execution.result.fairValue).toMatchObject({ framework: "UK_GAAP", level: 3, hierarchyCategory: "FRS 102 2A.1: Level 3" });
  });
  it("AVM-001 a later approved run supersedes the earlier one; investment values carry no fair value assessment", async () => {
    const f = fixture(), first = await executed(f, mandate);
    expect(first.execution.result.fairValue).toBeNull();
    const approveRun = async (runId: string, resultHash: string) => {
      await f.service.reviewRun("acme", "main", "controller:rev", first.engagementId, runId, { reviewId: randomUUID(), resultHash, outcome: "accepted", comments: "Reviewed for the investment committee" });
      const reportHash = (await f.service.report("acme", "main", "auditor:a", first.engagementId, runId)).reportHash;
      return f.service.approveRun("acme", "main", "superuser:cfo", first.engagementId, runId, { resultHash, reportHash, statement: "Approved for the investment decision" });
    };
    await approveRun(first.runId, first.execution.resultHash);
    const second = await f.service.prepareRun("acme", "main", "staff:maker", first.engagementId, { ...run(first.src.sourceId), scenarioVersion: "downside-v1" });
    const x = await f.service.executeRun("acme", "main", "treasurer:t", first.engagementId, second.runId);
    expect((await approveRun(second.runId, x.resultHash)).supersedes).toBe(first.runId);
    const detail = await f.service.detail("acme", "main", "auditor:a", first.engagementId);
    expect(detail.approvedRunId).toBe(second.runId);
    expect(detail.runs.map((r) => r.state).sort()).toEqual(["APPROVED", "SUPERSEDED"]);
  });
  it("AVM-001 a financial reporting mandate must use fair value", () => {
    expect(ValuationMandate.safeParse({ ...fvMandate, basis: "investment_value" }).success).toBe(false);
  });
});
