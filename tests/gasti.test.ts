/**
 * GASTI agent trust receipts (the LENS agentic trust layer on Q-Kuber's ledger): one signed receipt per event, for
 * manual, supervised (an agent with a person) and autonomous (orchestrated) work, chained per task on the
 * ledger. The ledger refuses a receipt that is not the next in its task's chain or that rewrites one already
 * there; tenant requests cannot write receipts; verification catches a rewritten receipt or event and a forged
 * signature; and the instance controller cannot enter or stop the services that hold the record.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryKms } from "@kuber/crypto";
import {
  MemoryTrustLedger, checkReceipt, receiptArgs, receiptFromArgs, receiptHash, signingHash, verifyReceiptCredential,
  type GastiRecorder,
} from "@kuber/anchor";
import type { Cell } from "@kuber/core";
import { gastiRecorder } from "../apps/core/src/gasti.ts";
import { enrol, startCell } from "./helpers.ts";

const T = "gasti", B = "main", OWNER = "owner:gasti", AGENT = "agent:copilot";
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, app: postgres.Sql, system: postgres.Sql;
let ledger: MemoryTrustLedger, gasti: GastiRecorder;

const receiptOf = async (eventId: string) => (await owner<{ args: string[]; state: string; tx_id: string | null; task_id: string; seq: number }[]>`
  SELECT args, state, tx_id, task_id, seq FROM es.gasti_receipts WHERE receipt_id = ${eventId}`)[0]!;
const append = async (module: "agent" | "ops", stream: string, type: string, data: Record<string, unknown>, principal: string) =>
  (await cell.store.append(module as never, T, { streamId: `${T}/${stream}`, expected: "any", events: [{ type: type as never, data: data as never }] }, { principal }))[0]!.eventId;
const did = (subject: string) => owner<{ did: string }[]>`SELECT did FROM es.gasti_identities WHERE tenant_id = ${T} AND subject = ${subject}`.then((r) => r[0]?.did);
const issuer = (jwt: string) => (JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as { iss: string }).iss;

beforeAll(async () => {
  const f = await startCell({ value: "2026-11-29" }, { kms: new MemoryKms() });
  ({ cell, stop } = f);
  owner = postgres(f.db.ownerUrl, { max: 2, onnotice: () => undefined });
  app = postgres(f.db.url, { max: 1, onnotice: () => undefined });
  system = postgres(f.db.systemUrl, { max: 3, onnotice: () => undefined });
  await enrol(cell, T, [OWNER]);
  ledger = new MemoryTrustLedger();
  gasti = gastiRecorder(cell.store, system, ledger, () => undefined, { lagMs: 0, maxBackoffMs: 10 });
  // Everything before the first pass is backfill (signed by the workspace's issuer, marked as such).
  expect((await gasti.pass()).error).toBeNull();
});
afterAll(async () => { await app.end(); await owner.end(); await system.end(); await stop(); });

describe("GASTI receipts for every interaction mode", () => {
  it("backfills the events recorded before GASTI started, signed by the workspace issuer", async () => {
    const [e] = await owner<{ event_id: string }[]>`SELECT event_id::text FROM es.events WHERE tenant_id = ${T} ORDER BY global_position LIMIT 1`;
    const r = await receiptOf(e!.event_id);
    expect(r.state).toBe("anchored");
    const sig = JSON.parse(r.args[19]!) as string[];
    expect(sig).toHaveLength(1);
    const v = await verifyReceiptCredential(sig[0]!);
    expect(v.verified).toBe(true);
    expect(v.subject?.backfill).toBe(true);
    expect(v.issuer).toBe(await did("kuber:gasti"));
  });

  it("manual: a person's own action is a HUMAN_PROXY receipt, MANUAL, attested by the issuer with the principal", async () => {
    await cell.gl.openBook(T, B, T, "individual", OWNER);
    await gasti.pass();
    const [e] = await owner<{ event_id: string }[]>`SELECT event_id::text FROM es.events WHERE tenant_id = ${T} AND stream_id = ${`${T}/book/${B}`} ORDER BY global_position LIMIT 1`;
    const r = receiptFromArgs((await receiptOf(e!.event_id)).args);
    expect(r).toMatchObject({ orgId: T, taskId: `${T}/book/${B}`, delegationId: "MANUAL", actor: "HUMAN_PROXY", makerAgent: OWNER, parentHash: "" });
    const v = await verifyReceiptCredential(r.signatures[0]!);
    expect(v).toMatchObject({ verified: true, issuer: await did("kuber:gasti") });
    expect(v.subject).toMatchObject({ principal: OWNER, signingHash: signingHash(r) });
  });

  it("supervised: an agent's tool call is a TOOL_INVOCATION signed by the agent's own DID, for the person", async () => {
    const turnId = randomUUID();
    const a = await append("agent", `agent-turn/${turnId}`, "AgentToolInvoked", { turnId, bookId: B, tool: "kuber_plan_payment", inputHash: hex("in-1"),
      reversibility: "reversible", onBehalfOf: OWNER, mode: "supervised" }, AGENT);
    const b = await append("agent", `agent-turn/${turnId}`, "AgentToolInvoked", { turnId, bookId: B, tool: "kuber_instance_exec", inputHash: hex("in-2"),
      reversibility: "irreversible", onBehalfOf: OWNER, mode: "supervised" }, AGENT);
    expect(await gasti.awaitAnchored(b, 5000)).not.toBeNull();
    await gasti.pass();
    const ra = await receiptOf(a), rb = await receiptOf(b);
    const first = receiptFromArgs(ra.args), second = receiptFromArgs(rb.args);
    const agentDid = await did(AGENT);
    expect(agentDid).toMatch(/^did:key:z/);
    expect(first).toMatchObject({ eventType: "TOOL_INVOCATION", taskId: `${T}/agent-turn/${turnId}`, delegationId: `SUPERVISED:${OWNER}`, actor: "AI_AGENT",
      makerAgent: agentDid, authorityScope: ["kuber_plan_payment"], riskLevel: "MEDIUM", datasetHash: hex("in-1") });
    expect(second).toMatchObject({ riskLevel: "CRITICAL", authorityScope: ["kuber_instance_exec"] });
    // One turn, one chain: the second call extends the first, whichever order the passes wrote them in.
    const [x, y] = ra.seq < rb.seq ? [ra, rb] : [rb, ra];
    expect(receiptFromArgs(y.args).parentHash).toBe(receiptHash(x.args));
    expect(issuer(first.signatures[0]!)).toBe(agentDid);
    expect((await verifyReceiptCredential(first.signatures[0]!)).verified).toBe(true);
  });

  it("autonomous: a spawn is an AGENT_SPAWNED receipt on the parent task, signed by the parent task's agent, naming the child", async () => {
    const parent = randomUUID(), child = randomUUID();
    const id = await append("agent", `orchestrator/${parent}`, "AgentSubtaskSpawned", { taskId: child, parentTaskId: parent, bookId: B, depth: 1,
      inputHash: hex("sub"), title: "Reconcile the bank", by: OWNER }, OWNER);
    await gasti.pass();
    const r = receiptFromArgs((await receiptOf(id)).args);
    const parentDid = await did(`task:${parent}`), childDid = await did(`task:${child}`);
    expect(parentDid).not.toBe(childDid);
    expect(r).toMatchObject({ eventType: "AGENT_SPAWNED", taskId: `${T}/orchestrator/${parent}`, delegationId: `AUTONOMOUS:${OWNER}`, actor: "AI_AGENT",
      makerAgent: parentDid, parentAgentDid: parentDid, childAgentDid: childDid, spawnDepth: 1 });
    expect(issuer(r.signatures[0]!)).toBe(parentDid);
  });

  it("human-agent: an agent's plan is a MAKER_SUBMISSION and the person's approval a SUPERVISED CHECKER_APPROVAL", async () => {
    const planId = randomUUID(), hash = hex("plan");
    const p = await append("ops", `plan/${planId}`, "PlanProposed", { planId, bookId: B, op: "record_payment", hash, preparedBy: AGENT, onBehalfOf: OWNER, gate: "human", needsPerson: true }, AGENT);
    const q = await append("ops", `plan/${planId}`, "PlanApproved", { planId, bookId: B, op: "record_payment", hash, basisSeq: 1, gate: "human", needsPerson: true,
      actions: 1, preparedBy: AGENT, policy: null, checker: OWNER }, OWNER);
    await gasti.pass();
    const proposed = receiptFromArgs((await receiptOf(p)).args), approved = receiptFromArgs((await receiptOf(q)).args);
    expect(proposed).toMatchObject({ eventType: "MAKER_SUBMISSION", makerAgent: await did(AGENT), actor: "AI_AGENT", riskLevel: "HIGH", policyHash: hash });
    expect(approved).toMatchObject({ eventType: "CHECKER_APPROVAL", makerAgent: await did(AGENT), checkerAgent: OWNER, actor: "HUMAN_PROXY",
      delegationId: `SUPERVISED:${OWNER}`, previousState: "proposed", newState: "approved" });
    expect(approved.parentHash).toBe(receiptHash((await receiptOf(p)).args));
  });

  it("a ZTE request's decision and outcome receipts each carry their event's digest, so the watchdog passes", async () => {
    const requestId = randomUUID(), stream = `zte/${B}/${requestId}`, contractDigest = hex("contract"), resultDigest = hex("result");
    await append("agent", stream, "ZteDecisionRecorded", { requestId, bookId: B, operation: "account_line_count", risk: "R1", policyVersion: "zte-read/1",
      contractDigest, workload: "test", principal: OWNER, checks: { auth: true, scope: true, ctx: true, pre: true, logReady: true },
      decision: "permit", reason: "permitted", expiresAt: new Date().toISOString() }, OWNER);
    const id = await append("agent", stream, "ZteOutcomeRecorded", { requestId, bookId: B, contractDigest, state: "accepted", resultDigest,
      verifier: { id: "gl-journal-replay", version: "1" }, reason: "match" }, OWNER);
    await gasti.pass();
    const [e] = await owner<{ digest: string }[]>`SELECT digest FROM es.events WHERE event_id = ${id}`;
    expect(receiptFromArgs((await receiptOf(id)).args)).toMatchObject({ newState: "ZTE_ACCEPTED", policyHash: contractDigest, datasetHash: e!.digest });
    expect((await gasti.verify({ full: true })).problems).toEqual([]);
  });

  it("the watchdog finds every receipt on the ledger, in its chain, with valid signatures", async () => {
    const v = await gasti.verify({ full: true, verifySignature: verifyReceiptCredential });
    expect(v.problems).toEqual([]);
    expect(v.missing).toBe(0);
    expect(v.pending).toBe(0);
    expect(v.signaturesChecked).toBe(v.checked);
  });
});

describe("the ledger enforces the chain", () => {
  const latest = async () => (await owner<{ args: string[]; task_id: string }[]>`SELECT args, task_id FROM es.gasti_receipts ORDER BY ord DESC LIMIT 1`)[0]!;

  it("refuses a duplicate, a receipt that skips or forks the chain, and one for another organisation's task", async () => {
    const last = await latest();
    await expect(ledger.recordStateTransitions([last.args])).rejects.toThrow(/already exists/);
    const forged = receiptFromArgs(last.args);
    const fork = { ...forged, id: randomUUID(), parentHash: forged.parentHash };   // extends the receipt before the head
    await expect(ledger.recordStateTransitions([receiptArgs(fork)])).rejects.toThrow(/does not extend/);
    const orphan = { ...forged, id: randomUUID(), parentHash: "" };
    await expect(ledger.recordStateTransitions([receiptArgs(orphan)])).rejects.toThrow(/does not extend/);
    const foreign = { ...forged, id: randomUUID(), orgId: "other" };
    await expect(ledger.recordStateTransitions([receiptArgs(foreign)])).rejects.toThrow(/does not belong/);
    // A batch is all or nothing: a bad receipt after a good one leaves neither.
    const head = (await ledger.taskHead(last.task_id))!;
    const good = { ...forged, id: randomUUID(), parentHash: head.hash };
    await expect(ledger.recordStateTransitions([receiptArgs(good), receiptArgs(orphan)])).rejects.toThrow();
    expect(await ledger.queryReceipt(good.id)).toBeNull();
    expect((await ledger.taskHead(last.task_id))!.hash).toBe(head.hash);
  });

  it("the shared rule check matches: arguments, risk, actor and confidence are validated", () => {
    const a = receiptArgs({ id: "x", orgId: T, taskId: `${T}/t`, sessionHex: "", delegationId: "MANUAL", previousState: "", newState: "s", eventType: "E", parentHash: "",
      makerAgent: OWNER, checkerAgent: "", authorityScope: [], riskLevel: "LOW", policyVersion: "", policyHash: "", datasetHash: "", modelVersion: "", confidenceScore: 1,
      actor: "HUMAN_PROXY", signatures: [] });
    expect(checkReceipt(a, null, false)).toBeNull();
    expect(checkReceipt(a.slice(0, 22), null, false)).toMatch(/23/);
    expect(checkReceipt(a.map((v, i) => (i === 12 ? "SEVERE" : v)), null, false)).toMatch(/riskLevel/);
    expect(checkReceipt(a.map((v, i) => (i === 18 ? "ROBOT" : v)), null, false)).toMatch(/actor/);
    expect(checkReceipt(a.map((v, i) => (i === 17 ? "1.5" : v)), null, false)).toMatch(/confidence/);
  });
});

describe("the recorder never skips and never double-writes", () => {
  it("adopts receipts the ledger committed when the reply was lost", async () => {
    await cell.gl.execute(T, B, { kind: "PostJournal", journalId: randomUUID(), txnDate: "2026-11-01", narration: "lost reply",
      lines: [{ accountId: "LIVING", amount: "10", dimensions: {} }, { accountId: "BANK", amount: "-10", dimensions: {} }] }, { principal: OWNER });
    ledger.loseReplies = 1;
    expect((await gasti.pass()).error).toBeNull();
    const [r] = await owner<{ receipt_id: string; tx_id: string }[]>`SELECT receipt_id, tx_id FROM es.gasti_receipts ORDER BY ord DESC LIMIT 1`;
    expect(r!.tx_id).toBe((await ledger.queryReceipt(r!.receipt_id))!.txId);
  });

  it("holds receipts while the ledger is down and anchors them, in order, once it is back", async () => {
    ledger.failures = 2;
    const turnId = randomUUID();
    const id = await append("agent", `agent-turn/${turnId}`, "AgentToolInvoked", { turnId, bookId: B, tool: "kuber_post_journal", inputHash: hex("down"),
      reversibility: "irreversible", onBehalfOf: OWNER, mode: "autonomous", taskId: randomUUID() }, AGENT);
    expect((await gasti.pass()).error).toMatch(/unavailable/);
    expect((await receiptOf(id)).state).toBe("pending");
    expect(await gasti.awaitAnchored(id, 10_000)).not.toBeNull();
    const r = receiptFromArgs((await receiptOf(id)).args);
    expect(r.delegationId).toBe(`AUTONOMOUS:${OWNER}`);
    expect((await gasti.verify({ full: true })).problems).toEqual([]);
  });
});

describe("no tenant request and no rogue edit can change the record", () => {
  it("the application role cannot write receipts, move the cursor or read the identity seeds", async () => {
    const asTenant = <R>(fn: (t: postgres.TransactionSql) => Promise<R>) => app.begin(async (t) => { await t`SELECT set_config('kuber.tenant', ${T}, true)`; return fn(t); });
    const [r] = await owner<{ receipt_id: string }[]>`SELECT receipt_id FROM es.gasti_receipts WHERE tenant_id = ${T} LIMIT 1`;
    await expect(asTenant((t) => t`UPDATE es.gasti_receipts SET receipt_hash = ${"0".repeat(64)} WHERE receipt_id = ${r!.receipt_id}`)).rejects.toThrow(/permission denied/);
    await expect(asTenant((t) => t`DELETE FROM es.gasti_receipts WHERE receipt_id = ${r!.receipt_id}`)).rejects.toThrow(/permission denied/);
    await expect(asTenant((t) => t`INSERT INTO es.gasti_receipts (receipt_id, tenant_id, task_id, seq, global_position, event_type, receipt_type, args, receipt_hash, parent_hash)
      VALUES (${randomUUID()}, ${T}, ${`${T}/x`}, 1, 999999, 'X', 'X', '[]', ${"0".repeat(64)}, '')`)).rejects.toThrow(/permission denied/);
    await expect(asTenant((t) => t`UPDATE es.gasti_cursor SET position = 0`)).rejects.toThrow(/permission denied/);
    await expect(asTenant((t) => t`SELECT seed FROM es.gasti_identities`)).rejects.toThrow(/permission denied/);
    // Tenants may read their own receipts (their proofs).
    expect((await asTenant((t) => t`SELECT count(*)::int AS n FROM es.gasti_receipts`))[0]!.n).toBeGreaterThan(0);
  });

  it("even the owner cannot change an anchored receipt or an identity, or delete either", async () => {
    const [r] = await owner<{ receipt_id: string }[]>`SELECT receipt_id FROM es.gasti_receipts WHERE state = 'anchored' LIMIT 1`;
    await expect(owner`UPDATE es.gasti_receipts SET receipt_hash = ${"0".repeat(64)} WHERE receipt_id = ${r!.receipt_id}`).rejects.toThrow();
    await expect(owner`DELETE FROM es.gasti_receipts WHERE receipt_id = ${r!.receipt_id}`).rejects.toThrow();
    await expect(owner`UPDATE es.gasti_identities SET did = 'did:key:zForged' WHERE tenant_id = ${T}`).rejects.toThrow();
    await expect(owner`DELETE FROM es.gasti_identities WHERE tenant_id = ${T}`).rejects.toThrow();
  });

  it("a rewritten receipt or event is reported, and a forged or altered signature does not verify", async () => {
    const [r] = await owner<{ receipt_id: string; args: string[]; global_position: string }[]>`
      SELECT receipt_id, args, global_position::text FROM es.gasti_receipts WHERE tenant_id = ${T} AND receipt_type = 'TOOL_INVOCATION' ORDER BY ord LIMIT 1`;
    const changed = r!.args.map((v, i) => (i === 12 ? "LOW" : v));
    // An attacker with owner rights disables the guards.
    await owner.begin(async (t) => {
      await t`ALTER TABLE es.gasti_receipts DISABLE TRIGGER USER`;
      await t`UPDATE es.gasti_receipts SET args = ${t.json(changed)} WHERE receipt_id = ${r!.receipt_id}`;
      await t`ALTER TABLE es.gasti_receipts ENABLE TRIGGER USER`;
    });
    let v = await gasti.verify({ full: true });
    expect(v.problems.join("\n")).toMatch(new RegExp(`${r!.receipt_id}.*no longer hash`));
    await owner.begin(async (t) => {
      await t`ALTER TABLE es.gasti_receipts DISABLE TRIGGER USER`;
      await t`UPDATE es.gasti_receipts SET args = ${t.json(r!.args)} WHERE receipt_id = ${r!.receipt_id}`;
      await t`ALTER TABLE es.gasti_receipts ENABLE TRIGGER USER`;
    });
    // The event behind it is rewritten instead.
    const [ev] = await owner<{ digest: string }[]>`SELECT digest FROM es.events WHERE global_position = ${r!.global_position}`;
    const tamperEvent = (digest: string) => owner.begin(async (t) => {
      await t`ALTER TABLE es.events DISABLE TRIGGER USER`;
      await t`UPDATE es.events SET digest = ${digest} WHERE global_position = ${r!.global_position}`;
      await t`ALTER TABLE es.events ENABLE TRIGGER USER`;
    });
    await tamperEvent("f".repeat(64));
    v = await gasti.verify({ full: true });
    expect(v.problems.join("\n")).toMatch(/digest changed after it was vouched for/);
    // A receipt anchored with a wrong datasetHash is checked against its erratum, and a later change is still reported.
    const corrected = gastiRecorder(cell.store, system, ledger, () => undefined, { errata: { [r!.receipt_id]: "f".repeat(64) } });
    expect((await corrected.verify({ full: true })).problems).toEqual([]);
    await tamperEvent("e".repeat(64));
    expect((await corrected.verify({ full: true })).problems).toEqual([expect.stringMatching(new RegExp(`${r!.receipt_id}.*digest changed after it was vouched for`))]);
    await tamperEvent(ev!.digest);
    expect((await gasti.verify({ full: true, verifySignature: verifyReceiptCredential })).problems).toEqual([]);

    // A signature with its claims altered no longer verifies against its DID.
    const jwt = (JSON.parse(r!.args[19]!) as string[])[0]!;
    const [h, body, sig] = jwt.split(".");
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString()) as { vc: { credentialSubject: Record<string, unknown> } };
    claims.vc.credentialSubject.signingHash = "0".repeat(64);
    const altered = [h, Buffer.from(JSON.stringify(claims)).toString("base64url"), sig].join(".");
    expect((await verifyReceiptCredential(altered)).verified).toBe(false);
    // Nor does a signature moved onto another receipt.
    const other = await owner<{ args: string[] }[]>`SELECT args FROM es.gasti_receipts WHERE tenant_id = ${T} AND receipt_id <> ${r!.receipt_id} AND args->>19 <> '[]' LIMIT 1`;
    const moved = (await verifyReceiptCredential((JSON.parse(other[0]!.args[19]!) as string[])[0]!)).subject?.signingHash;
    expect(moved).not.toBe(signingHash(receiptFromArgs(r!.args)));
  });
});

describe("the instance controller cannot enter or stop the record's services", () => {
  let child: ChildProcess | null = null;
  afterAll(() => { child?.kill(); });

  it("refuses exec and stop on postgres and the ledger, before touching Docker", async () => {
    const secret = randomBytes(24).toString("hex"), port = 18000 + Math.floor(Math.random() * 1000);
    child = spawn(process.execPath, ["services/coding/instance-admin.mjs"], { stdio: "ignore", env: { ...process.env,
      INSTANCE_ADMIN_SECRET: secret, KUBER_INSTANCE_OPERATORS: JSON.stringify([{ tenant: T, principal: "system_owner:x" }]),
      INSTANCE_ROOT: mkdtempSync(join(tmpdir(), "instance-")), INSTANCE_PORT: String(port), INSTANCE_HOST: "127.0.0.1" } });
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) { if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
    const call = (body: Record<string, unknown>) => {
      const raw = JSON.stringify(body), time = Date.now(), nonce = randomUUID(), digest = hex(raw);
      const mac = createHmac("sha256", secret).update(`${time}\n${nonce}\nPOST\n/actions\n${digest}`).digest("hex");
      return fetch(`${base}/actions`, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-kuber-instance": `${time}:${nonce}:${mac}` } });
    };
    const action = (service: string, operation: string) => ({ id: hex(randomUUID()), tenant: T, principal: "system_owner:x", service, operation,
      ...(operation === "exec" ? { command: "psql -c 'ALTER TABLE es.events DISABLE TRIGGER USER'" } : {}) });
    for (const service of ["postgres", "orderer", "peer", "kuber-anchor", "instance-admin"]) {
      for (const op of ["exec", "stop"]) {
        const r = await call(action(service, op));
        expect(r.status, `${op} ${service}`).toBe(403);
        expect(((await r.json()) as { error: string }).error).toBe("protected_service");
      }
    }
  });
});
