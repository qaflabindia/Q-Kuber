/**
 * F16: tenant-scoped policy provenance. A decision records the content hashes of the policy
 * versions that governed it and its inputs; each tenant's registry holds those exact sources,
 * immutably; a decision is reproduced against the stored versions; and approval of a version is a
 * two-person, human-only act (Finance and Security) that no agent can perform or fake.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EventData } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { parsePolicy } from "@kuber/policy";
import { POLICY_DIR, enrol, startCell } from "./helpers.ts";

const T1 = "prov-a", T2 = "prov-b", B = "main";
const P = { root: "superuser:root", cara: "controller:cara", sam: "system_owner:sam", staff: "staff:sid", other: "superuser:otto" };
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql;
const clock = { value: "2026-10-05" };

const decisions = async (tenant: string) => (await cell.store.readEvents({ tenantId: tenant, types: ["PolicyDecisionMade"] })).map((e) => e.data as EventData<"PolicyDecisionMade">);

beforeAll(async () => {
  const f = await startCell(clock);
  ({ cell, stop } = f);
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  await enrol(cell, T1, [P.root, P.cara, P.sam, P.staff]);
  await enrol(cell, T2, [P.other]);
  await cell.gl.openBook(T1, B, "a", "freelancer", P.root);
  await cell.channels.submitStatement(T1, B, readFileSync(join(POLICY_DIR, "..", "samples", "hdfc_2026_10.csv"), "utf8"), P.root);
  await cell.settle();
});
afterAll(async () => { await owner.end(); await stop(); });

describe("decisions carry their provenance", () => {
  it("every decision records the policy content hashes and the inputs it was computed from", async () => {
    const ds = await decisions(T1);
    expect(ds.length).toBeGreaterThan(0);
    for (const d of ds) {
      expect(d.decision.policyHashes).toHaveLength(d.decision.policyIds.length);
      expect(d.decision.policyHashes!.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
      expect(d.inputs).toMatchObject({ eventCode: expect.any(String), on: expect.any(String) });
    }
  });
  it("the hash is of the complete policy file, so it matches the file on disk", async () => {
    const [d] = await decisions(T1);
    const id = d!.decision.policyIds[0]!;
    const file = (await import("node:fs")).readdirSync(POLICY_DIR).find((f) => f.startsWith(id));
    const text = readFileSync(join(POLICY_DIR, file!), "utf8");
    expect(d!.decision.policyHashes![0]).toBe(createHash("sha256").update(text).digest("hex"));
    expect(parsePolicy(text).contentHash).toBe(d!.decision.policyHashes![0]);
  });
});

describe("the tenant's registry", () => {
  it("holds exactly the versions its decisions cited, with their sources, and nothing for another tenant", async () => {
    const hashes = new Set((await decisions(T1)).flatMap((d) => d.decision.policyHashes!));
    for (const h of hashes) {
      const p = await cell.identity.policyRegistry.provenance(T1, h);
      expect(p).toMatchObject({ registered: true, approved: false, approvals: [] });
      expect(await cell.identity.policyRegistry.provenance(T2, h)).toMatchObject({ registered: false });   // tenant-scoped
    }
    const rows = await owner<{ content_hash: string; source_text: string }[]>`SELECT content_hash, source_text FROM identity.policy_versions WHERE tenant_id = ${T1}`;
    expect(new Set(rows.map((r) => r.content_hash))).toEqual(hashes);
    for (const r of rows) expect(createHash("sha256").update(r.source_text).digest("hex")).toBe(r.content_hash);
    const events = await cell.store.readEvents({ tenantId: T1, types: ["PolicyVersionRegistered"] });
    expect(events.length).toBe(hashes.size);                                                       // once per version, not per decision
  });
  it("registers the whole library on demand, idempotently", async () => {
    const first = await cell.identity.policyRegistry.registerLibrary(T1);
    expect(first).toBeGreaterThan(0);
    expect(await cell.identity.policyRegistry.registerLibrary(T1)).toBe(0);
  });
  it("versions and approvals are immutable in the database", async () => {
    await expect(owner`UPDATE identity.policy_versions SET source_text = 'edited' WHERE tenant_id = ${T1}`).rejects.toThrow(/immutable/);
    await expect(owner`UPDATE identity.policy_versions SET status = 'draft' WHERE tenant_id = ${T1}`).rejects.toThrow(/immutable/);
  });
  it("lists the approval history to a reader only", async () => {
    const h = await cell.identity.policyRegistry.history(T1, P.root);
    expect(h.length).toBeGreaterThan(0);
    expect(await cell.identity.policyRegistry.history(T1, P.root, "POL-502")).toSatisfy((x: { policy_id: string }[]) => x.every((r) => r.policy_id === "POL-502"));
    await expect(cell.identity.policyRegistry.history(T1, "stranger:x")).rejects.toThrow();
  });
});

describe("reproducing a decision", () => {
  it("recomputes every recorded decision from the stored versions, not from the library", async () => {
    for (const d of await decisions(T1)) {
      const r = await cell.identity.policyRegistry.reproduce(T1, d.decision, d.inputs as never);
      expect(r, JSON.stringify(r.problems)).toMatchObject({ reproduced: true, problems: [] });
      expect(r.decision).toMatchObject({ level: d.decision.level, action: d.decision.action });
    }
  });
  it("another tenant cannot reproduce it: the versions are not registered there", async () => {
    const [d] = await decisions(T1);
    const r = await cell.identity.policyRegistry.reproduce(T2, d!.decision, d!.inputs as never);
    expect(r.reproduced).toBe(false);
    expect(r.problems.join()).toMatch(/no stored source/);
  });
  it("a decision that does not match its inputs is not reproduced", async () => {
    const [d] = await decisions(T1);
    const wrong = { ...d!.decision, level: d!.decision.level === "L4" ? "L0" : "L4" } as EventData<"PolicyDecisionMade">["decision"];
    const r = await cell.identity.policyRegistry.reproduce(T1, wrong, d!.inputs as never);
    expect(r.reproduced).toBe(false);
    expect(r.problems.join()).toMatch(/recomputed/);
  });
  it("a decision from before provenance was recorded is reported as such, never as reproduced", async () => {
    const r = await cell.identity.policyRegistry.reproduce(T1, { policyIds: ["POL-502"], level: "L3", action: "post_then_ratify" }, undefined);
    expect(r).toMatchObject({ reproduced: false });
  });
  it("tampered stored source is detected", async () => {
    const [d] = await decisions(T1);
    const h = d!.decision.policyHashes![0]!;
    const [orig] = await owner<{ source_text: string }[]>`SELECT source_text FROM identity.policy_versions WHERE tenant_id = ${T1} AND content_hash = ${h}`;
    const setSource = (text: string) => owner.begin(async (t) => {
      await t`ALTER TABLE identity.policy_versions DISABLE TRIGGER policy_versions_immutable`;
      await t`UPDATE identity.policy_versions SET source_text = ${text} WHERE tenant_id = ${T1} AND content_hash = ${h}`;
      await t`ALTER TABLE identity.policy_versions ENABLE TRIGGER policy_versions_immutable`;
    });
    await setSource(orig!.source_text + " ");
    try {
      const r = await cell.identity.policyRegistry.reproduce(T1, d!.decision, d!.inputs as never);
      expect(r).toMatchObject({ reproduced: false });
      expect(r.problems.join()).toMatch(/does not match its hash/);
    } finally { await setSource(orig!.source_text); }
  });
});

describe("approval is human-only and two-person", () => {
  let hash: string;
  beforeAll(async () => { hash = (await decisions(T1))[0]!.decision.policyHashes![0]!; });

  it("no agent, system or service principal can approve, whatever it claims", async () => {
    for (const who of ["agent:policy", "agent:copilot", "system:scheduler", "service:bot"]) {
      await expect(cell.identity.policyRegistry.approve(T1, who, hash, "finance"), who).rejects.toThrow(/not a person|forbidden|not a member/i);
      await expect(cell.identity.policyRegistry.approve(T1, who, hash, "security"), who).rejects.toThrow(/not a person|forbidden|not a member/i);
    }
    expect((await cell.identity.policyRegistry.provenance(T1, hash)).approvals).toEqual([]);
  });
  it("roles are enforced: staff cannot; a controller can sign for Finance but not Security; a system owner for Security only", async () => {
    await expect(cell.identity.policyRegistry.approve(T1, P.staff, hash, "finance")).rejects.toThrow(/may not|forbidden/i);
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, hash, "security")).rejects.toThrow(/may not|forbidden/i);
    await expect(cell.identity.policyRegistry.approve(T1, P.sam, hash, "finance")).rejects.toThrow(/may not|forbidden/i);
  });
  it("another tenant's administrator cannot approve this tenant's version", async () => {
    await expect(cell.identity.policyRegistry.approve(T1, P.other, hash, "finance")).rejects.toThrow();
    await expect(cell.identity.policyRegistry.approve(T2, P.other, hash, "finance")).rejects.toThrow(/not registered/);
  });
  it("an unregistered or malformed hash is refused", async () => {
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, "0".repeat(64), "finance")).rejects.toThrow(/not registered/);
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, "xyz", "finance")).rejects.toThrow(/SHA-256/);
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, hash, "ceo" as never)).rejects.toThrow(/role must be/);
  });
  it("one person cannot supply both approvals; the version is approved only with Finance and Security by two people", async () => {
    const afterFinance = await cell.identity.policyRegistry.approve(T1, P.cara, hash, "finance", "reviewed against POL-002");
    expect(afterFinance).toMatchObject({ approved: false, approvals: [{ role: "finance", by: P.cara, note: "reviewed against POL-002" }] });
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, hash, "security")).rejects.toThrow(/may not|forbidden/i);
    // a superuser holds both actions, but not as the same person
    await expect(cell.identity.policyRegistry.approve(T1, P.cara, hash, "finance")).rejects.toThrow(/already/);
    const afterSecurity = await cell.identity.policyRegistry.approve(T1, P.sam, hash, "security");
    expect(afterSecurity.approved).toBe(true);
    expect(afterSecurity.approvals.map((a) => a.role)).toEqual(["finance", "security"]);
    await expect(cell.identity.policyRegistry.approve(T1, P.root, hash, "finance")).rejects.toThrow(/already has a finance approval/);
  });
  it("a superuser cannot be both approvers of another version", async () => {
    const other = (await decisions(T1)).flatMap((d) => d.decision.policyHashes!).find((h) => h !== hash) ?? (await owner<{ content_hash: string }[]>`SELECT content_hash FROM identity.policy_versions WHERE tenant_id = ${T1} AND content_hash <> ${hash} LIMIT 1`)[0]!.content_hash;
    await cell.identity.policyRegistry.approve(T1, P.root, other, "finance");
    await expect(cell.identity.policyRegistry.approve(T1, P.root, other, "security")).rejects.toThrow(/different person/);
    expect((await cell.identity.policyRegistry.provenance(T1, other)).approved).toBe(false);
  });
  it("approvals are events with the approver recorded, and are immutable rows", async () => {
    const evs = await cell.store.readEvents({ tenantId: T1, types: ["PolicyVersionApproved"] });
    expect(evs.find((e) => (e.data as { contentHash: string }).contentHash === hash && e.meta.principal === P.cara)).toBeTruthy();
    await expect(owner`UPDATE identity.policy_approvals SET approved_by = 'superuser:mallory' WHERE tenant_id = ${T1}`).rejects.toThrow(/immutable/);
  });
  it("registering a version never approves it", async () => {
    expect((await cell.identity.policyRegistry.registerLibrary(T2).then(() => owner<{ content_hash: string }[]>`SELECT content_hash FROM identity.policy_versions WHERE tenant_id = ${T2} LIMIT 1`))[0]).toBeTruthy();
    const [v] = await owner<{ content_hash: string }[]>`SELECT content_hash FROM identity.policy_versions WHERE tenant_id = ${T2} LIMIT 1`;
    expect(await cell.identity.policyRegistry.provenance(T2, v!.content_hash)).toMatchObject({ registered: true, approved: false, approvals: [] });
  });
});
