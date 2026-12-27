/**
 * UAT-COM: the common write-workflow test, table-driven. Every write workflow below runs through the
 * same seven scenarios, each on a tenant of its own:
 *
 *   replay       concurrent and repeated submission of one approved plan applies it exactly once
 *   crash        a failure as the approval is recorded, or after it while posting, applies nothing; the retry commits
 *   revoked      an approver removed before execution: their approval is never used
 *   book switch  a person without access to the plan's book cannot execute it
 *   payee change a bank-detail change of a party the plan pays holds it; a plan that pays nobody is not held
 *   period end   a hard lock after the plan was simulated: nothing posts into the locked period
 *   rebuild      after the commit, every projection rebuilt from the events matches the live one
 *
 * Workflows: manual voucher, record, post drafts, close, schedule approval, suspense resolution and
 * controlled adjustment, each prepared as an ops plan and committed through cell.ops.commit.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { uuid, type Account, type Line } from "@kuber/contracts";
import { OpsAdmin, type Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const clock = { value: "2026-11-10" };
let cell: Cell, stop: () => Promise<void>, owner: postgres.Sql, admin: OpsAdmin;

const B = "main", SIDE = "side", LOCK = "2026-10-31";
const P = { owner: "owner:u", maker: "controller:a", checker: "controller:b", prep: "preparer:p", side: "controller:side" };
const BANK1 = { accountNumber: "50100012345678", ifsc: "HDFC0001234", holderName: "Varma Supplies" };
const BANK2 = { accountNumber: "91020033334444", ifsc: "ICIC0004321", holderName: "Varma Supplies" };
const L = (accountId: string, amount: bigint, extra: Partial<Line> = {}): Line => ({ accountId, amount: amount.toString(), dimensions: {}, ...extra });
const acct = (accountId: string, nature: Account["nature"]): Account => ({ accountId, name: accountId, nature, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [] });

/** What a workflow's commit should change, seen from outside. */
interface Prepared { op: string; input: unknown; maker: string; applied(planId: string): Promise<boolean> }
interface Workflow {
  name: string;
  /** Book-specific setup, then the ops plan to commit. */
  prepare(t: string): Promise<Prepared>;
  /** The party the plan pays, if it is a payment (payee-change scenario). */
  pays?: string;
  /** Whether the commit appends anything after the PlanApproved event (a second crash point exists). */
  appendsAfterApproval: boolean;
}

const gl = (t: string, cmd: unknown, principal = P.owner) => cell.gl.execute(t, B, cmd as never, { principal });
const journalPosted = (t: string, journalId: string) => cell.gl.state(t, B).then((s) => s.journals.has(journalId));
const planCommitted = (t: string, planId: string) => cell.ops.get(t, planId).then((p) => p.status === "committed");

const WORKFLOWS: Workflow[] = [
  {
    name: "manual voucher", pays: "V-1", appendsAfterApproval: true,
    async prepare(t) {
      return { op: "journal", maker: P.prep, input: { voucherType: "payment", date: "2026-10-20", narration: "Pay Varma Supplies",
        lines: [{ account: "CREDITORS", debit: "5000", party: "V-1" }, { account: "BANK", credit: "5000" }] },
        applied: async (planId) => journalPosted(t, (await cell.ops.get(t, planId)).journals[0]!.journalId) };
    },
  },
  {
    name: "record", pays: "V-1", appendsAfterApproval: true,
    async prepare(t) {
      return { op: "record", maker: P.prep, input: { date: "2026-10-20", narration: "Pay Varma Supplies", amount: "5000", direction: "out", account: "CREDITORS", via: "BANK", party: "V-1" },
        applied: async (planId) => journalPosted(t, (await cell.ops.get(t, planId)).journals[0]!.journalId) };
    },
  },
  {
    name: "post drafts", appendsAfterApproval: true,
    async prepare(t) {
      // Drafts for a person: autonomy halted while the statement is imported, then resumed.
      await cell.identity.autonomy.set(t, P.owner, { book: B, halted: true, reason: "test: drafts only" });
      await cell.channels.submitStatement(t, B, "Date,Narration,Withdrawal Amt,Deposit Amt\n15/10/2026,UPI/DR/612345678901/GITHUB/github@hdfcbank,1680.00,\n", P.owner);
      await cell.settle();
      await cell.identity.autonomy.set(t, P.owner, { book: B, halted: false, reason: "test: drafts imported" });
      const [d] = await cell.agent.queue(t, { bookId: B });
      expect(d, "a draft awaits a person").toBeTruthy();
      const id = d!.draft_id;
      return { op: "post", maker: P.prep, input: { draftIds: [id], overrides: { [id]: "BIZEXP" }, minConfidence: 0 },
        applied: async () => { await cell.settle(); return !(await cell.agent.queue(t, { bookId: B })).some((x) => x.draft_id === id); } };
    },
  },
  {
    name: "close", appendsAfterApproval: true,
    async prepare(t) {
      return { op: "close", maker: P.maker, input: { periodEnd: "2026-09-30" }, applied: (planId) => planCommitted(t, planId) };
    },
  },
  {
    name: "schedule approval", appendsAfterApproval: false,
    async prepare(t) {
      await gl(t, { kind: "AddAccount", account: acct("ACCRUED", "liability") });
      const s = await cell.ops.schedules.create(t, B, P.prep, { name: "Audit fee accrual", kind: "recurring", start: "2026-11-01", end: "2027-01-31",
        lines: [L("BIZEXP", 1_200_000n), L("ACCRUED", -1_200_000n)] });
      return { op: "schedule_approve", maker: P.prep, input: { scheduleId: s.scheduleId },
        applied: async () => (await cell.ops.schedules.get(t, s.scheduleId))!.status === "approved" };
    },
  },
  {
    name: "suspense resolution", appendsAfterApproval: true,
    async prepare(t) {
      await gl(t, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-05", narration: "UPI/DR/UNKNOWN", source: { stream: `${t}/txn/unknown-1` },
        lines: [L("SUSPENSE", 50_000n), L("BANK", -50_000n)] }, "agent:kuber");
      await cell.settle();
      const [item] = await cell.agent.suspense.list(t, B);
      return { op: "resolve_suspense", maker: P.prep, input: { itemId: item!.itemId, toAccount: "BIZEXP", note: "vendor identified" },
        applied: async () => (await cell.agent.suspense.get(t, item!.itemId))!.status === "resolved" };
    },
  },
  {
    name: "controlled adjustment", appendsAfterApproval: true,
    async prepare(t) {
      return { op: "record", maker: P.maker, input: { date: "2026-10-13", narration: "Customer paid", amount: "250", direction: "in", account: "DEBTORS", via: "BANK",
        controlledAdjustment: { reason: "unapplied receipt", partyId: "C-1" } },
        applied: async (planId) => journalPosted(t, (await cell.ops.get(t, planId)).journals[0]!.journalId) };
    },
  },
];

let tenants = 0;
/** A tenant of its own: members, the book with an opening balance and a September entry, a verified supplier and a customer, then the workflow's plan. */
async function setup(w: Workflow) {
  const t = `ucom${++tenants}`;
  await enrol(cell, t, [P.owner, P.maker, P.checker, P.prep]);
  await enrol(cell, t, [P.side], [SIDE]);
  for (const b of [B, SIDE]) await cell.gl.openBook(t, b, t, "company", P.owner);
  await gl(t, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-09-01", narration: "Opening", lines: [L("BANK", 10_000_000n), L("OPENING", -10_000_000n)] });
  await cell.parties.register(t, P.prep, { partyId: "V-1", entityId: t, kind: "vendor", name: "Varma Supplies" });
  await cell.parties.register(t, P.prep, { partyId: "C-1", entityId: t, kind: "customer", name: "Chitra Retail" });
  const first = await cell.parties.requestBankChange(t, P.prep, "V-1", { bank: BANK1 });
  // Verified by the owner: whoever verifies a party's bank details may not approve a payment to it (ROLE-03).
  await cell.parties.verifyBankChange(t, P.owner, "V-1", first.changeId, { method: "call_back", reference: "call 1" });
  await cell.parties.releaseBankChange(t, P.maker, "V-1", first.changeId);
  await gl(t, { kind: "PostJournal", journalId: uuid(), txnDate: "2026-10-02", narration: "Bill from Varma", lines: [L("BIZEXP", 1_000_000n), L("CREDITORS", -1_000_000n, { partyId: "V-1" })] });
  await cell.settle();
  const prep = await w.prepare(t);
  const plan = await cell.ops.plan(t, B, prep.maker, prep.op, prep.input);
  expect(plan.blocked, JSON.stringify(plan.checks.filter((c) => !c.ok))).toBe(false);
  expect(plan.status).toBe("proposed");
  const before = await cell.gl.state(t, B);
  return { t, plan, applied: () => prep.applied(plan.planId), maker: prep.maker, seq: before.seq };
}
const commit = (t: string, planId: string, hash: string, principal = P.checker) => cell.ops.commit(t, planId, principal, hash);
const seqOf = async (t: string) => { await cell.settle(); return (await cell.gl.state(t, B)).seq; };

beforeAll(async () => {
  let db: { ownerUrl: string };
  ({ cell, stop, db } = await startCell(clock));
  owner = postgres(db.ownerUrl, { max: 2, onnotice: () => undefined });
  admin = new OpsAdmin(owner, cell);
}, 120_000);
afterAll(async () => { await owner?.end(); await stop?.(); });

describe("UAT-COM common write-workflow harness", () => {
  describe.each(WORKFLOWS)("UAT-COM $name", (w) => {
    it("replay: concurrent and repeated submission of one plan applies it exactly once", async () => {
      const { t, plan, applied, seq } = await setup(w);
      const runs = await Promise.allSettled([1, 2, 3].map(() => commit(t, plan.planId, plan.hash)));
      expect(runs.map((r) => r.status), JSON.stringify(runs.filter((r) => r.status === "rejected"))).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      const outs = runs.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof commit>>>).value);
      expect(outs.every((o) => o.status === "committed")).toBe(true);
      expect(outs.filter((o) => !("replayed" in o && o.replayed))).toHaveLength(1);
      expect(await commit(t, plan.planId, plan.hash)).toMatchObject({ status: "committed", replayed: true });
      expect(await applied()).toBe(true);
      expect(await seqOf(t)).toBe(seq + plan.journals.length);
      expect((await cell.store.readStream(t, `${t}/plan/${plan.planId}`)).filter((e) => e.type === "PlanApproved")).toHaveLength(1);          // one approval
    });

    it("crash: a failure as the approval is recorded, or after it while posting, applies nothing; the retry commits", async () => {
      const { t, plan, applied, seq } = await setup(w);
      const append = cell.store.append.bind(cell.store);
      const crashAt = async (point: "approval" | "after") => {
        let approved = false, crashed = false;
        const spy = vi.spyOn(cell.store, "append").mockImplementation(async (...args) => {
          const isApproval = args[0] === "ops" && (args[2] as { events: { type: string }[] }).events.some((e) => e.type === "PlanApproved");
          if (!crashed && ((point === "approval" && isApproval) || (point === "after" && approved))) { crashed = true; throw new Error("Injected connection failure"); }
          if (isApproval) approved = true;
          return append(...args);
        });
        try { return { result: await commit(t, plan.planId, plan.hash).then(() => "committed" as const, (e: Error) => e.message), crashed }; }
        finally { spy.mockRestore(); }
      };
      // The approval is recorded and then the connection fails: nothing is applied.
      const atApproval = await crashAt("approval");
      expect(atApproval.crashed).toBe(true);
      expect(atApproval.result).toMatch(/nothing was applied/);
      expect((await cell.ops.get(t, plan.planId)).status).toBe("proposed");
      expect(await applied()).toBe(false);
      expect(await seqOf(t)).toBe(seq);
      expect((await cell.store.readStream(t, `${t}/plan/${plan.planId}`)).filter((e) => e.type === "PlanApproved")).toHaveLength(0);         // no approval without its effects
      // The connection fails after the approval, while the effects are written: nothing is applied either.
      // A workflow whose commit writes nothing after the approval has no such point, and this attempt is the retry.
      const afterApproval = await crashAt("after");
      expect(afterApproval.crashed, "a crash point after the approval exists exactly when the workflow writes after it").toBe(w.appendsAfterApproval);
      if (w.appendsAfterApproval) {
        expect(afterApproval.result).toMatch(/nothing was applied/);
        expect((await cell.ops.get(t, plan.planId)).status).toBe("proposed");
        expect(await applied()).toBe(false);
        expect(await seqOf(t)).toBe(seq);
        expect((await cell.store.readStream(t, `${t}/plan/${plan.planId}`)).filter((e) => e.type === "PlanApproved")).toHaveLength(0);
        expect((await commit(t, plan.planId, plan.hash)).status).toBe("committed");
      } else expect(afterApproval.result).toBe("committed");
      expect(await applied()).toBe(true);
      expect(await seqOf(t)).toBe(seq + plan.journals.length);
    });

    it("revoked: an approver removed before execution; their approval is never used", async () => {
      const { t, plan, maker, applied, seq } = await setup(w);
      await cell.ops.approve(t, plan.planId, P.checker, plan.hash);
      await cell.identity.revoke(t, P.owner, P.checker);
      expect((await cell.ops.approvals(t, plan.planId))[0]).toMatchObject({ status: "invalidated" });
      await expect(commit(t, plan.planId, plan.hash)).rejects.toThrow(/not a member/);         // the removed approver cannot execute it
      const r = await commit(t, plan.planId, plan.hash, maker).catch((e: Error) => e);
      if (r instanceof Error) {
        expect(await applied()).toBe(false);
        expect(await seqOf(t)).toBe(seq);
      } else {
        // Executed on the maker's own authority, never the removed approver's.
        expect(r).not.toHaveProperty("approvedBy");
        const ev = (await cell.store.readStream(t, `${t}/plan/${plan.planId}`)).find((e) => e.type === "PlanApproved");
        expect(ev!.data).toMatchObject({ checker: maker });
        expect(ev!.data).not.toHaveProperty("approvedBy");
      }
    });

    it("book switch: a person without access to the plan's book cannot execute it", async () => {
      const { t, plan, applied, seq } = await setup(w);
      await expect(commit(t, plan.planId, plan.hash, P.side)).rejects.toThrow(/book|not a member|may not/);
      expect(await applied()).toBe(false);
      expect(await seqOf(t)).toBe(seq);
      expect((await cell.ops.get(t, plan.planId)).status).toBe("proposed");
      expect((await commit(t, plan.planId, plan.hash)).status).toBe("committed");                 // the plan itself is unharmed
    });

    it("payee change: a bank-detail change of a party the plan pays holds it; a plan that pays nobody is not held", async () => {
      const { t, plan, applied, seq } = await setup(w);
      const change = await cell.parties.requestBankChange(t, P.prep, "V-1", { bank: BANK2, source: "email: 'new account'" });
      expect(change).toMatchObject({ status: "pending", hold: true });
      if (w.pays) {
        await expect(commit(t, plan.planId, plan.hash)).rejects.toThrow(/held/);
        expect(await applied()).toBe(false);
        expect(await seqOf(t)).toBe(seq);
        expect((await cell.ops.get(t, plan.planId)).status).toBe("proposed");
        await cell.parties.verifyBankChange(t, P.owner, w.pays, change.changeId, { method: "call_back", reference: "number on file" });
        await cell.parties.releaseBankChange(t, P.maker, w.pays, change.changeId);
      }
      expect((await commit(t, plan.planId, plan.hash)).status).toBe("committed");
      expect(await applied()).toBe(true);
    });

    it("period end: after a hard lock, nothing the plan simulated earlier posts into the locked period", async () => {
      const { t, plan, applied } = await setup(w);
      await gl(t, { kind: "LockPeriod", periodEnd: LOCK, level: "hard" });
      await cell.settle();
      const before = new Set((await cell.gl.state(t, B)).journals.keys());
      const r = await commit(t, plan.planId, plan.hash).catch((e: Error) => e);
      await cell.settle();
      const added = [...(await cell.gl.state(t, B)).journals.entries()].filter(([id]) => !before.has(id));
      expect(added.filter(([, j]) => j.txnDate <= LOCK).map(([id]) => id)).toEqual([]);
      if (r instanceof Error) {
        expect(r.message).toMatch(/simulate again|lock|locked|stale|period/);
        expect(await applied()).toBe(false);
      }
    });

    it("rebuild: after the commit, every projection rebuilt from the events matches the live one", async () => {
      const { t, plan, applied } = await setup(w);
      expect((await commit(t, plan.planId, plan.hash)).status).toBe("committed");
      expect(await applied()).toBe(true);
      await cell.settle();
      for (const name of ["reporting", "agent", "evidence"]) {
        const [live] = await admin.check(name, t);
        expect(live!.ok, `${name}: ${live!.problems.join("; ")}`).toBe(true);
        const [r] = await admin.rebuild(name, t);
        expect(r!.after, name).toBe(live!.fingerprint);
        expect(r!.check.ok, name).toBe(true);
      }
    });
  });
});
