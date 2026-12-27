/**
 * Phase 5 (AGT-23): policy triggers. The statutory calendar (GST, TDS, PF/ESI, advance tax), the
 * period-end close and a bank statement arriving create owned Orchestrator tasks, deduplicated per
 * period or statement, authorized again as the owner, never back-filled, paused when the owner
 * loses authority. Deterministic: no model calls (tasks are created, not run).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cell } from "@kuber/core";
import { Orchestrator } from "../apps/core/src/orchestrator/index.ts";
import { TRIGGERS, Triggers, dueOccurrences, lastPassed } from "../apps/core/src/agent/triggers.ts";
import { startCell, enrol } from "./helpers.ts";

const T = "agenttrig", B = "main", SU = "superuser:ravi", ADMIN = "admin:ali", CTRL = "controller:asha", TREAS = "treasurer:meena", STAFF = "staff:pia", LEAVER = "controller:leaves";
const clock = { value: "2026-11-05" };
let cell: Cell, stop: () => Promise<void>, o: Orchestrator, triggers: Triggers;
const def = (id: string) => TRIGGERS.find((t) => t.id === id)!;
const tasks = async (who: string) => (await o.list(T, who, B)).filter((t) => t.status !== "cancelled");

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [SU, ADMIN, CTRL, TREAS, STAFF, LEAVER]);
  await cell.gl.openBook(T, B, T, "company", SU);
  await cell.bank.registerAccount(T, B, TREAS, { bankAccountId: "HDFC-OP", glAccountId: "BANK", bankName: "HDFC Bank", accountNumber: "50100012345678", ifsc: "HDFC0001234", openingDate: "2026-09-01" });
  await cell.settle();
  o = new Orchestrator(cell, async () => ({ answer: "not run", completion: "complete" }) as never, 1);
  triggers = new Triggers(cell);
}, 120_000);
afterAll(async () => { o?.stop(); await stop?.(); });

describe("the statutory calendar from the policies", () => {
  it("GST is due on the 20th for the previous month and starts 7 days before", () => {
    expect(dueOccurrences(def("gst-payment"), "2026-11-12", "2026-10-20")).toEqual([]);
    expect(dueOccurrences(def("gst-payment"), "2026-11-13", "2026-10-20")).toEqual([{ period: "2026-10", label: "October 2026", due: "2026-11-20" }]);
  });
  it("TDS for March is due on 30 April, every other month on the 7th", () => {
    expect(dueOccurrences(def("tds-deposit"), "2027-04-02", "2027-03-07")).toEqual([]);
    expect(dueOccurrences(def("tds-deposit"), "2027-04-25", "2027-03-07")).toEqual([{ period: "2027-03", label: "March 2027", due: "2027-04-30" }]);
    expect(dueOccurrences(def("tds-deposit"), "2026-12-02", "2026-11-07")).toEqual([{ period: "2026-11", label: "November 2026", due: "2026-12-07" }]);
  });
  it("advance tax falls on 15 June, September, December and March with the cumulative share", () => {
    const [dec] = dueOccurrences(def("advance-tax"), "2026-12-05", "2026-09-15");
    expect(dec).toMatchObject({ due: "2026-12-15", period: "FY2026-27-third" });
    expect(dec!.label).toMatch(/75%/);
    expect(dueOccurrences(def("advance-tax"), "2027-03-05", "2026-12-15")[0]).toMatchObject({ due: "2027-03-15", period: "FY2026-27-final" });
    expect(dueOccurrences(def("advance-tax"), "2026-11-05", "2026-09-15")).toEqual([]);
  });
  it("the close runs on the last day of each month and says when it is a quarter or year end", () => {
    expect(dueOccurrences(def("period-close"), "2026-12-31", "2026-11-30")[0]).toMatchObject({ due: "2026-12-31", period: "2026-12" });
    expect(dueOccurrences(def("period-close"), "2026-12-31", "2026-11-30")[0]!.label).toMatch(/quarter end/);
    expect(dueOccurrences(def("period-close"), "2027-03-31", "2027-02-28")[0]!.label).toMatch(/financial year end/);
  });
  it("turning a trigger on never back-fills: the baseline is the last run date already passed", () => {
    expect(lastPassed(def("gst-payment"), "2026-11-05")).toBe("2026-10-20");
    expect(lastPassed(def("gst-payment"), "2026-11-14")).toBe("2026-11-20");
  });
});

describe("owned triggers create tasks", () => {
  it("only an Admin turns a trigger on, and the owner must hold a role the policy names", async () => {
    await expect(triggers.set(T, B, STAFF, "gst-payment", { action: "on", owner: CTRL }, clock.value)).rejects.toThrow();
    await expect(triggers.set(T, B, ADMIN, "gst-payment", { action: "on", owner: STAFF }, clock.value)).rejects.toThrow(/owned by controller or superuser/);
    await expect(triggers.set(T, B, ADMIN, "gst-payment", { action: "on" }, clock.value)).rejects.toThrow(/Name the person/);
    const v = await triggers.set(T, B, ADMIN, "gst-payment", { action: "on", owner: CTRL }, clock.value);
    expect(v).toMatchObject({ status: "active", owner: CTRL, lastDue: "2026-10-20", next: { due: "2026-11-20", runOn: "2026-11-13" } });
    const list = await triggers.list(T, B, STAFF, clock.value);
    expect(list.map((t) => t.id)).toEqual(TRIGGERS.map((t) => t.id));
    expect(list.find((t) => t.id === "tds-deposit")!.status).toBe("off");
  });

  it("the GST task is created for the owner on its run date, once", async () => {
    expect(await o.runTriggers("2026-11-12")).toEqual([]);
    const first = await o.runTriggers("2026-11-13");
    expect(first).toHaveLength(1);
    expect(await o.runTriggers("2026-11-13")).toEqual([]);
    const [task] = await tasks(CTRL);
    expect(task!.goal).toMatch(/GST payment for October 2026 \(GSTR-3B due 2026-11-20\) under POL-101/);
    expect(task!.goal).toMatch(/Started by the GST payment trigger/);
    expect(task!.id).toBe(first[0]!.task);
    // A missed run (core down) still starts the overdue work, saying so.
    await triggers.set(T, B, ADMIN, "pf-esi", { action: "on", owner: CTRL }, "2026-11-05");
    const late = await o.runTriggers("2026-11-17");
    expect(late.map((r) => r.trigger)).toEqual(["pf-esi"]);
    expect((await tasks(CTRL)).find((t) => t.id === late[0]!.task)!.goal).toMatch(/^This is overdue \(due 2026-11-15\)\. Prepare the PF and ESI/);
  });

  it("a bank statement arriving starts a reconciliation with a lock on that account; earlier statements are not back-filled", async () => {
    const csv = "Date,Narration,Ref,Withdrawal,Deposit,Balance\n2026-10-02,NEFT CR ORBIT,901,,1000.00,1000.00";
    await cell.bank.importStatement(T, B, STAFF, { bankAccountId: "HDFC-OP", csv, periodFrom: "2026-10-01", periodTo: "2026-10-15" });
    await cell.settle();
    await triggers.set(T, B, ADMIN, "bank-reconciliation", { action: "on", owner: TREAS }, clock.value);
    expect(await o.runTriggers(clock.value)).toEqual([]);
    const csv2 = "Date,Narration,Ref,Withdrawal,Deposit,Balance\n2026-10-20,UPI DR TEA,902,50.00,,950.00";
    const r = await cell.bank.importStatement(T, B, STAFF, { bankAccountId: "HDFC-OP", csv: csv2, periodFrom: "2026-10-16", periodTo: "2026-10-31" });
    await cell.settle();
    const run = await o.runTriggers(clock.value);
    expect(run).toHaveLength(1);
    expect(await o.runTriggers(clock.value)).toEqual([]);
    const task = (await tasks(TREAS)).find((t) => t.id === run[0]!.task)!;
    expect(task.goal).toMatch(/Reconcile bank account HDFC-OP for the statement of 2026-10-16 to 2026-10-31/);
    expect(r.status).toBe("held");
    expect(task.goal).toMatch(/statement is held: report why before matching/);
    expect(task.resources).toEqual(["bank_account:HDFC-OP"]);
  });

  it("an owner who loses authority pauses the trigger with the reason; it never runs as someone else", async () => {
    await triggers.set(T, B, ADMIN, "period-close", { action: "on", owner: LEAVER }, "2026-11-05");
    await cell.identity.revoke(T, SU, LEAVER);
    const run = await o.runTriggers("2026-11-30");
    expect(run.find((r) => r.trigger === "period-close")!.error).toBeTruthy();
    expect((await tasks(SU)).some((t) => /period close/i.test(t.goal))).toBe(false);
    expect((await triggers.list(T, B, ADMIN, "2026-11-30")).find((t) => t.id === "period-close")).toMatchObject({ status: "paused", owner: LEAVER });
    await expect(triggers.set(T, B, ADMIN, "period-close", { action: "on", owner: LEAVER }, "2026-11-30")).rejects.toThrow(/not a member/);
    const back = await triggers.set(T, B, ADMIN, "period-close", { action: "on", owner: CTRL }, "2026-11-30");
    expect(back).toMatchObject({ status: "active", owner: CTRL, lastError: null });
    await triggers.set(T, B, ADMIN, "period-close", { action: "off" }, "2026-11-30");
    expect((await triggers.list(T, B, ADMIN, "2026-11-30")).find((t) => t.id === "period-close")!.status).toBe("off");
  });
});
