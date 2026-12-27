/**
 * Fund operations (FIN-FUND-01/02), registered with the ops service by the cell. Both are approved by a person other
 * than the preparer, and both record their evidence in the funds stream in the same commit as the journal.
 *
 *   recognise_grant           write: a grant's conditions are met, so what was held as a liability becomes the fund's
 *                             income (Dr grants received, conditions not yet met; Cr grant income), never more than is held
 *   transfer_between_funds    write: move a balance from one fund to another (Dr transfers between funds for the fund it
 *                             leaves, Cr for the fund it joins). Leaving a restricted fund needs the donor's release or
 *                             proof the purpose is met; an endowment gives up only what it has earned above its corpus,
 *                             unless the donor's terms release the principal. Never more than the fund holds.
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { FUND_ACCOUNTS, FUND_DIM, FUND_TRANSFERS, FundError, GENERAL, GRANT_DEFERRED, GRANT_INCOME, deferredOf, fundBalanceOf, fundMovements, type FundsService } from "./service.ts";

export const FUNDS_EXT = "funds";
const rs = (v: bigint) => { const n = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p <= 0n) throw new Error(); return p; } catch { c.addIssue({ code: "custom", message: `not a positive amount: ${v}` }); return z.NEVER; }
});
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && FUND_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, FUND_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: FUND_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[]) {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label: "Ledger rules satisfied", ok: true, blocking: true }); }
  catch (e) { checks.push({ label: "Ledger rules satisfied", ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const links: [string, string][] = [["Funds", "/funds"]];
const dim = (f: string): { dimensions: Record<string, string> } => ({ dimensions: f === GENERAL ? {} : { [FUND_DIM]: f } });

export function fundOperations(svc: FundsService): OpDef<any>[] {
  const GrantInput = z.object({ fundId: Id, amount: Rupees, date: IsoDate.optional(),
    evidence: z.string().trim().min(3).max(1000).describe("how the grant's conditions were met: the milestone report, utilisation certificate or the grantor's letter") });
  const grant: OpDef<z.infer<typeof GrantInput>> = {
    name: "recognise_grant", title: "Recognise grant income", kind: "write", gate: "policy",
    personChecker: "grant income is recognised by a person other than its preparer",
    description: "When a grant's conditions are met, move it from grants received, conditions not yet met (a liability) to the fund's grant income. Never more than is held for the fund; the evidence that the conditions were met is required.",
    input: GrantInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [], date = i.date ?? ctx.today;
      const f = st.funds.get(i.fundId);
      if (!f) throw new OpsError("no_fund", `no fund ${i.fundId}`, 404);
      const held = deferredOf(ctx.state, i.fundId, date);
      checks.push({ label: "Not more than is held for the fund", ok: i.amount <= held, blocking: true, detail: `${rs(held)} held as deferred grant` });
      checks.push({ label: "The fund is open", ok: !f.closedOn || date <= f.closedOn, blocking: true });
      const journalId = jid(ctx, `grant/${i.fundId}/${i.amount}`);
      const lines: Line[] = [{ accountId: GRANT_DEFERRED, amount: i.amount.toString(), ...dim(i.fundId) }, { accountId: GRANT_INCOME, amount: (-i.amount).toString(), ...dim(i.fundId) }];
      const { state, actions } = withAccounts(ctx.state, [GRANT_DEFERRED, GRANT_INCOME]);
      validates(state, date, lines, checks);
      return { title: `Recognise ${rs(i.amount)} of grant income for ${f.name}`, summary: i.evidence, checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Grant conditions met: ${f.name}`, lines),
          { type: "ext", module: FUNDS_EXT, kind: "grant_recognised", payload: { movementId: journalId, journalId, fromFund: i.fundId, toFund: i.fundId, amount: i.amount.toString(), date, reason: "grant conditions met", evidence: i.evidence, principalReleased: false } }],
        data: { journalId, held: held.toString() }, links };
    },
  };

  const TrfInput = z.object({ fromFund: Id.describe("the fund the balance leaves; GENERAL for the general fund"), toFund: Id, amount: Rupees, date: IsoDate.optional(),
    reason: z.string().trim().min(3).max(500),
    evidence: z.string().trim().max(1000).optional().describe("leaving a restricted or endowment fund: the donor's release, or proof the purpose was met"),
    releasePrincipal: z.boolean().default(false).describe("an endowment's terms allow its principal to be spent; needs evidence") });
  const transfer: OpDef<z.infer<typeof TrfInput>> = {
    name: "transfer_between_funds", title: "Transfer between funds", kind: "write", gate: "policy",
    personChecker: "a transfer between funds is approved by a person other than its preparer",
    description: "Move a balance from one fund to another, for example releasing a restricted fund whose purpose is met to the general fund, or the board designating part of the general fund. Leaving a restricted or endowment fund needs evidence; an endowment gives up only what it earned above its corpus unless its terms release the principal. Never more than the fund holds. Approved by a person other than the preparer.",
    input: TrfInput,
    async plan(ctx, i): Promise<Draft> {
      const st = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [], date = i.date ?? ctx.today;
      const fund = (id: string) => (id === GENERAL ? { fundId: GENERAL, name: "General fund", kind: "unrestricted" as const, closedOn: null, startDate: "0000-01-01" } : st.funds.get(id));
      const from = fund(i.fromFund), to = fund(i.toFund);
      if (!from) throw new OpsError("no_fund", `no fund ${i.fromFund}`, 404);
      if (!to) throw new OpsError("no_fund", `no fund ${i.toFund}`, 404);
      checks.push({ label: "Two different funds", ok: i.fromFund !== i.toFund, blocking: true });
      checks.push({ label: `${to.name} is open`, ok: (!to.closedOn || date <= to.closedOn) && date >= to.startDate, blocking: true });
      const m = fundMovements(ctx.state, null, date).get(i.fromFund);
      const balance = fundBalanceOf(m);
      checks.push({ label: `Not more than ${from.name} holds`, ok: i.amount <= balance, blocking: true, detail: `${rs(balance)} held` });
      if (from.kind !== "unrestricted") checks.push({ label: "The donor's release or proof the purpose was met", ok: (i.evidence ?? "").length >= 3, blocking: true });
      if (from.kind === "endowment") {
        const free = balance - (m?.corpus ?? 0n);
        if (i.releasePrincipal) checks.push({ label: "The endowment's terms release its principal", ok: (i.evidence ?? "").length >= 3, blocking: true });
        else checks.push({ label: "Only what the endowment earned above its corpus", ok: i.amount <= free, blocking: true, detail: `${rs(free < 0n ? 0n : free)} may leave; the corpus stays` });
      }
      const journalId = jid(ctx, `transfer/${i.fromFund}/${i.toFund}/${i.amount}`);
      const lines: Line[] = [{ accountId: FUND_TRANSFERS, amount: i.amount.toString(), ...dim(i.fromFund) }, { accountId: FUND_TRANSFERS, amount: (-i.amount).toString(), ...dim(i.toFund) }];
      const { state, actions } = withAccounts(ctx.state, [FUND_TRANSFERS]);
      validates(state, date, lines, checks);
      return { title: `Transfer ${rs(i.amount)} from ${from.name} to ${to.name}`, summary: i.reason, checks, amountPaise: i.amount,
        actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Transfer between funds: ${from.name} to ${to.name}: ${i.reason}`, lines),
          { type: "ext", module: FUNDS_EXT, kind: "transferred", payload: { movementId: journalId, journalId, fromFund: i.fromFund, toFund: i.toFund, amount: i.amount.toString(), date, reason: i.reason, evidence: i.evidence ?? null, principalReleased: i.releasePrincipal } }],
        data: { journalId, balance: balance.toString() }, links };
    },
  };
  return [grant, transfer];
}

export const fundsExtension = (svc: FundsService): ExtensionHandler => async (tx, ctx, a) => {
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof FundError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};
