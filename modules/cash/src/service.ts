/**
 * Cash position and forecast (FIN-CASH-04/05). The position shows, for every cash account of a book, the ledger
 * balance, the latest bank balance and its date, restricted cash, uncleared payments and deposits, approved payment
 * batches not yet released, and from these the usable cash; then undrawn committed facilities and usable liquidity.
 * A bank balance older than the account's stale limit is flagged, and payment proposals are limited by it.
 *
 * Usable cash never counts money not yet in the bank: deposits in transit (including the receiving side of a transfer
 * between own accounts) are shown but not added, while uncleared payments are deducted, so a transfer between two
 * accounts can lower usable cash until it clears but can never inflate it.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger, JournalRecord } from "@kuber/gl";
import { balancesFromState } from "@kuber/ops";
import { bankBalanceAt, type BankService } from "@kuber/bank";
import { UNPOSTED, type SubledgerService } from "@kuber/subledger";
import type { TaxService } from "@kuber/tax";
import { addDays, buildForecast, type Candidate } from "./forecast.ts";
import { detectRecurring, isMessageChannel, type ConfirmedCapture, type RecurringProposal } from "./recurring.ts";

export class CashError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const cashStream = (tenant: string, book: string) => `${tenant}/cash/${book}`;

type Restriction = EventData<"CashRestrictionSet"> & { released: { on: string; reason: string } | null; by: string };
type Facility = EventData<"CreditFacilitySet">;
type FItem = EventData<"ForecastItemSet"> & { realised: { journalId: string; on: string } | null; removed: string | null; by: string };
type Decided = { status: "accepted"; itemId: string; by: string } | { status: "dismissed"; reason: string; by: string };
export interface CashBookState { version: number; restrictions: Map<string, Restriction>; facilities: Map<string, Facility>; items: Map<string, FItem>; policy: { minimumCash: bigint; horizonWeeks: number };
  /** Recurring proposals a person has decided (accepted into a forecast item, or dismissed): never proposed again. */
  proposals: Map<string, Decided> }
const empty = (): CashBookState => ({ version: 0, restrictions: new Map(), facilities: new Map(), items: new Map(), policy: { minimumCash: 0n, horizonWeeks: 13 }, proposals: new Map() });

function evolve(s: CashBookState, e: Envelope): CashBookState {
  const n = { ...s, version: e.streamVersion };
  switch (e.type) {
    case "CashRestrictionSet": { const d = e.data as EventData<"CashRestrictionSet">; n.restrictions = new Map(s.restrictions).set(d.restrictionId, { ...d, released: null, by: e.meta.principal }); break; }
    case "CashRestrictionReleased": { const d = e.data as EventData<"CashRestrictionReleased">, r = s.restrictions.get(d.restrictionId); if (r) n.restrictions = new Map(s.restrictions).set(d.restrictionId, { ...r, released: { on: d.on, reason: d.reason } }); break; }
    case "CreditFacilitySet": { const d = e.data as Facility; n.facilities = new Map(s.facilities).set(d.facilityId, d); break; }
    case "ForecastItemSet": { const d = e.data as EventData<"ForecastItemSet">; n.items = new Map(s.items).set(d.itemId, { ...d, realised: null, removed: null, by: e.meta.principal }); break; }
    case "ForecastItemRealised": { const d = e.data as EventData<"ForecastItemRealised">, x = s.items.get(d.itemId); if (x) n.items = new Map(s.items).set(d.itemId, { ...x, realised: { journalId: d.journalId, on: d.on } }); break; }
    case "ForecastItemRemoved": { const d = e.data as EventData<"ForecastItemRemoved">, x = s.items.get(d.itemId); if (x) n.items = new Map(s.items).set(d.itemId, { ...x, removed: d.reason }); break; }
    case "RecurringProposalAccepted": { const d = e.data as EventData<"RecurringProposalAccepted">; n.proposals = new Map(s.proposals).set(d.proposalId, { status: "accepted", itemId: d.itemId, by: e.meta.principal }); break; }
    case "RecurringProposalDismissed": { const d = e.data as EventData<"RecurringProposalDismissed">; n.proposals = new Map(s.proposals).set(d.proposalId, { status: "dismissed", reason: d.reason, by: e.meta.principal }); break; }
    case "CashPolicySet": { const d = e.data as EventData<"CashPolicySet">; n.policy = { minimumCash: BigInt(d.minimumCash), horizonWeeks: d.horizonWeeks }; break; }
  }
  return n;
}

export interface CashDeps { store: EventStore; gl: GeneralLedger; bank: BankService; subledger: SubledgerService; tax?: TaxService; guard: ModuleGuard; clock: () => string }
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const isCash = (s: BookState, id: string) => { const a = s.accounts.get(id); return !!a && a.isCashLike && a.nature === "asset" && !a.isGroupAccount; };

export interface AccountPosition {
  glAccountId: string; name: string; ledger: string; bankAccountId: string | null; bankBalance: string | null; bankAsOf: string | null; ageDays: number | null; stale: boolean; staleDays: number | null;
  outstandingPayments: string; depositsInTransit: string; internalTransfersInTransit: string; restricted: string; approvedOutflows: string; usable: string | null; problems: string[];
}

/** What the capture record knows about the provisional entries `journalIds`: the channel and the payee the message named. */
export type CaptureSources = (tenant: string, book: string, journalIds: string[]) => Promise<Map<string, { channel: string | null; payee: string | null }>>;

export class CashService {
  /** Set by the cell from the agent's capture record; without it no entry counts as a payment message and nothing is proposed. */
  captureSources?: CaptureSources;
  constructor(private d: CashDeps) {}

  async state(tenant: string, book: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, cashStream(tenant, book), 0, tx)).reduce(evolve, empty());
  }
  private async run(tenant: string, book: string, principal: string, decide: (s: CashBookState) => Promise<{ type: string; data: unknown }[]> | { type: string; data: unknown }[]) {
    return this.d.store.tenantTx(tenant, async (t) => {
      await this.d.guard.permit(tenant, principal, "cash.manage", { book }, t);
      const stream = cashStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.state(tenant, book, t);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("cash", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolve, s);
    });
  }
  private async cashAccount(tenant: string, book: string, id: string) {
    const gl = await this.d.gl.state(tenant, book);
    if (!isCash(gl, id)) throw new CashError("not_cash", `${id} is not a bank or cash account of book ${book}`, 400);
    return gl;
  }

  // ---------------------------------------------------------------- records
  async restrict(tenant: string, book: string, principal: string, r: { glAccountId: string; amount: string; reason: string; from: string; until: string | null }) {
    await this.cashAccount(tenant, book, r.glAccountId);
    if (BigInt(r.amount) <= 0n) throw new CashError("bad_amount", "a restriction is a positive amount", 400);
    const restrictionId = stableId("cash-restriction", `${tenant}/${book}/${r.glAccountId}/${r.from}/${r.reason}`);
    const s = await this.run(tenant, book, principal, (st) => (st.restrictions.has(restrictionId) ? [] : [{ type: "CashRestrictionSet", data: { restrictionId, bookId: book, ...r } }]));
    return s.restrictions.get(restrictionId)!;
  }
  async release(tenant: string, book: string, principal: string, restrictionId: string, on: string, reason: string) {
    const s = await this.run(tenant, book, principal, (st) => {
      const r = st.restrictions.get(restrictionId);
      if (!r) throw new CashError("no_restriction", `no restriction ${restrictionId}`, 404);
      return r.released ? [] : [{ type: "CashRestrictionReleased", data: { restrictionId, bookId: book, on, reason } }];
    });
    return s.restrictions.get(restrictionId)!;
  }
  async setFacility(tenant: string, book: string, principal: string, f: Omit<Facility, "facilityId" | "bookId"> & { facilityId?: string }) {
    const gl = await this.d.gl.state(tenant, book);
    const loan = gl.accounts.get(f.loanAccountId);
    if (!loan || loan.nature !== "liability") throw new CashError("bad_account", `${f.loanAccountId} is not a borrowing (liability) account of book ${book}`, 400);
    const facilityId = f.facilityId ?? stableId("cash-facility", `${tenant}/${book}/${f.lender}/${f.loanAccountId}`);
    const s = await this.run(tenant, book, principal, () => [{ type: "CreditFacilitySet", data: { ...f, facilityId, bookId: book } }]);
    return s.facilities.get(facilityId)!;
  }
  async setPolicy(tenant: string, book: string, principal: string, p: { minimumCash: string; horizonWeeks: number }) {
    const s = await this.run(tenant, book, principal, () => [{ type: "CashPolicySet", data: { bookId: book, ...p } }]);
    return { minimumCash: s.policy.minimumCash.toString(), horizonWeeks: s.policy.horizonWeeks };
  }
  /** A forecast assumption: an override of an open item's date or probability, or a manual receipt or disbursement. */
  async setItem(tenant: string, book: string, principal: string, i: Omit<EventData<"ForecastItemSet">, "itemId" | "bookId"> & { itemId?: string }) {
    if (i.kind === "override" && !i.ref) throw new CashError("bad_item", "an override names the open item it moves (ref)", 400);
    if (i.kind === "manual" && (!i.direction || !i.amount || BigInt(i.amount) <= 0n)) throw new CashError("bad_item", "a manual item has a direction and a positive amount", 400);
    const itemId = i.itemId ?? stableId("cash-forecast", `${tenant}/${book}/${i.kind}/${i.ref ?? i.description}/${i.kind === "override" ? "" : i.date}`);
    const s = await this.run(tenant, book, principal, () => [{ type: "ForecastItemSet", data: { ...i, itemId, bookId: book } }]);
    return s.items.get(itemId)!;
  }
  /** A manual forecast item happened: its actual journal replaces it. */
  async realise(tenant: string, book: string, principal: string, itemId: string, journalId: string) {
    const gl = await this.d.gl.state(tenant, book);
    const j = gl.journals.get(journalId);
    if (!j) throw new CashError("no_journal", `no journal ${journalId} in book ${book}`, 404);
    const s = await this.run(tenant, book, principal, (st) => {
      const x = st.items.get(itemId);
      if (!x) throw new CashError("no_item", `no forecast item ${itemId}`, 404);
      if (x.kind !== "manual") throw new CashError("not_manual", "an override follows its open item: it leaves the forecast when the item is settled", 400);
      if (x.recurrence !== "none") throw new CashError("recurring", "a recurring item's past occurrences leave the forecast by date; change or remove it for later ones", 400);
      if (!j.lines.some((l) => isCash(gl, l.accountId))) throw new CashError("not_cash", `${journalId} does not move a bank or cash account`, 400);
      return x.realised ? [] : [{ type: "ForecastItemRealised", data: { itemId, bookId: book, journalId, on: j.txnDate } }];
    });
    return s.items.get(itemId)!;
  }
  async removeItem(tenant: string, book: string, principal: string, itemId: string, reason: string) {
    const s = await this.run(tenant, book, principal, (st) => {
      const x = st.items.get(itemId);
      if (!x) throw new CashError("no_item", `no forecast item ${itemId}`, 404);
      return x.removed ? [] : [{ type: "ForecastItemRemoved", data: { itemId, bookId: book, reason } }];
    });
    return s.items.get(itemId)!;
  }

  // ---------------------------------------------------------------- recurring proposals (parity plan: governed recurring schedules)
  /**
   * Recurring receipts and payments proposed from repeated confirmed payment messages, not yet decided by a person and
   * not already covered by a live recurring assumption of the same direction, amount and rhythm. Proposing writes nothing.
   */
  async recurringProposals(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return { asOf, proposals: await this.openProposals(tenant, book, asOf, await this.state(tenant, book)) };
  }

  private async openProposals(tenant: string, book: string, asOf: string, s: CashBookState): Promise<RecurringProposal[]> {
    const gl = await this.d.gl.state(tenant, book);
    if (!gl.exists) throw new CashError("no_book", `book ${book} does not exist`, 404);
    const found: { journalId: string; txnDate: string; cash: { accountId: string; amount: bigint }; counter: { accountId: string; partyId: string | null } }[] = [];
    for (const [journalId, j] of liveJournals(gl)) {
      if (!j.confirmedBy || j.txnDate > asOf) continue;                    // only entries the bank has confirmed
      const cash = j.lines.filter((l) => isCash(gl, l.accountId)), other = j.lines.filter((l) => !isCash(gl, l.accountId));
      if (cash.length !== 1 || other.length !== 1) continue;                // a plain payment or receipt, as a message capture posts it
      found.push({ journalId, txnDate: j.txnDate, cash: { accountId: cash[0]!.accountId, amount: BigInt(cash[0]!.amount) }, counter: { accountId: other[0]!.accountId, partyId: other[0]!.partyId ?? null } });
    }
    const sources = found.length && this.captureSources ? await this.captureSources(tenant, book, found.map((f) => f.journalId)) : new Map<string, { channel: string | null; payee: string | null }>();
    const captures: ConfirmedCapture[] = [];
    for (const f of found) {
      const src = sources.get(f.journalId);
      if (!src || !isMessageChannel(src.channel)) continue;
      captures.push({ journalId: f.journalId, txnDate: f.txnDate, direction: f.cash.amount > 0n ? "in" : "out", amount: f.cash.amount < 0n ? -f.cash.amount : f.cash.amount,
        cashAccount: f.cash.accountId, counterAccount: f.counter.accountId, partyId: f.counter.partyId, payee: src.payee, channel: src.channel });
    }
    const covered = new Set([...s.items.values()].filter((x) => x.kind === "manual" && !x.removed && x.recurrence !== "none" && (!x.until || x.until >= asOf))
      .map((x) => `${x.direction}|${x.amount}|${x.recurrence}`));
    return detectRecurring(book, captures, asOf).filter((p) => !s.proposals.has(p.proposalId) && !covered.has(`${p.direction}|${p.amount}|${p.recurrence}`));
  }

  /**
   * A person accepts a proposal: it becomes a recurring manual forecast assumption from its next date (projected cash,
   * never a journal). The proposal is evaluated again under the stream lock, so a stale or decided one cannot be accepted.
   */
  async acceptRecurringProposal(tenant: string, book: string, principal: string, proposalId: string,
                                o: { owner?: string; until?: string | null; probabilityBp?: number } = {}) {
    const asOf = this.d.clock();
    let proposal: RecurringProposal | undefined;
    const s = await this.run(tenant, book, principal, async (st) => {
      const decided = st.proposals.get(proposalId);
      if (decided) throw new CashError("decided", `proposal ${proposalId} was already ${decided.status}`, 409);
      proposal = (await this.openProposals(tenant, book, asOf, st)).find((p) => p.proposalId === proposalId);
      if (!proposal) throw new CashError("no_proposal", `no open recurring proposal ${proposalId} on ${asOf}`, 404);
      if (o.until && o.until < proposal.nextDate) throw new CashError("bad_until", `the assumption ends (${o.until}) before its first date (${proposal.nextDate})`, 400);
      const p = proposal;
      return [
        { type: "ForecastItemSet", data: { itemId: p.proposalId, bookId: book, kind: "manual", ref: `recurring-proposal:${p.proposalId}`, direction: p.direction, amount: p.amount,
          date: p.nextDate, probabilityBp: o.probabilityBp ?? 10_000, owner: o.owner ?? (p.direction === "in" ? "Collections" : "Payables"), confidence: p.confidence,
          description: p.description.slice(0, 500), recurrence: p.recurrence, until: o.until ?? null } },
        { type: "RecurringProposalAccepted", data: { proposalId: p.proposalId, bookId: book, itemId: p.proposalId, recurrence: p.recurrence, journalIds: p.evidence.map((e) => e.journalId) } },
      ];
    });
    return { proposal: proposal!, item: s.items.get(proposalId)! };
  }

  /** A person says the pattern is not a standing arrangement. Nothing else changes; the same pattern is not proposed again. */
  async dismissRecurringProposal(tenant: string, book: string, principal: string, proposalId: string, reason: string) {
    const asOf = this.d.clock();
    await this.run(tenant, book, principal, async (st) => {
      const decided = st.proposals.get(proposalId);
      if (decided) throw new CashError("decided", `proposal ${proposalId} was already ${decided.status}`, 409);
      if (!(await this.openProposals(tenant, book, asOf, st)).some((p) => p.proposalId === proposalId))
        throw new CashError("no_proposal", `no open recurring proposal ${proposalId} on ${asOf}`, 404);
      return [{ type: "RecurringProposalDismissed", data: { proposalId, bookId: book, reason } }];
    });
    return { proposalId, status: "dismissed" as const, reason };
  }

  // ---------------------------------------------------------------- position (FIN-CASH-04)
  async position(tenant: string, book: string, principal: string, asOf: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return this.positionOf(tenant, book, asOf);
  }

  /** The position without its authorization check (payment proposals and the forecast call it). */
  async positionOf(tenant: string, book: string, asOf: string) {
    const [gl, s, banks, sub] = await Promise.all([this.d.gl.state(tenant, book), this.state(tenant, book), this.d.bank.accounts(tenant, book), this.d.subledger.state(tenant, book)]);
    if (!gl.exists) throw new CashError("no_book", `no book ${book}`, 404);
    const bal = balancesFromState(gl, { to: asOf });
    const ids = [...gl.accounts.keys()].filter((id) => isCash(gl, id)).sort();
    const accounts: AccountPosition[] = [];
    for (const id of ids) {
      const problems: string[] = [];
      const reg = banks.find((b) => b.glAccountId === id && b.status !== "closed") ?? null;
      const restricted = [...s.restrictions.values()].filter((r) => r.glAccountId === id && r.from <= asOf && (!r.until || r.until >= asOf) && (!r.released || r.released.on > asOf))
        .reduce((t, r) => t + BigInt(r.amount), 0n);
      let approved = 0n;
      for (const b of sub.batches.values()) if (UNPOSTED.has(b.status) && b.bankGlAccountId === id) approved += BigInt(b.total);
      let bankBalance: bigint | null = null, bankAsOf: string | null = null, outstanding = 0n, transit = 0n, internal = 0n;
      if (reg) {
        const st = (await this.d.bank.statementInfo(tenant, reg.bankAccountId)).filter((x) => x.status === "verified");
        // The latest bank evidence on or before the date: a statement covering it, else the end of the latest earlier one.
        const lastEnd = st.filter((x) => x.periodTo <= asOf).map((x) => x.periodTo).sort().at(-1);
        const covering = bankBalanceAt(st, asOf);
        const at = covering ?? (lastEnd ? bankBalanceAt(st, lastEnd) : null);
        if (at) { bankBalance = at.balance; const stmt = st.find((x) => x.statementId === at.statementId)!; bankAsOf = stmt.periodTo < asOf ? stmt.periodTo : asOf; }
        else problems.push("no verified bank statement covers this date: usable cash is unknown");
        if (at) {
          try {
            const r = await this.d.bank.reconciliation(tenant, book, reg.bankAccountId, bankAsOf!);
            outstanding = r.outstandingPayments.reduce((t, x) => t + BigInt(x.amount), 0n);
            for (const x of r.depositsInTransit) { transit += BigInt(x.amount); if (otherCashLeg(gl, x.journalId, id)) internal += BigInt(x.amount); }
          } catch (e) { problems.push(`the bank reconciliation could not be computed: ${e instanceof Error ? e.message : String(e)}`); }
          // Payments in the books after the statement date have not reached the bank yet either.
          for (const [, j] of liveJournals(gl)) {
            if (j.txnDate <= bankAsOf! || j.txnDate > asOf) continue;
            for (const l of j.lines) if (l.accountId === id) { const v = BigInt(l.amount); if (v < 0n) outstanding += -v; else { transit += v; if (otherCashLeg(gl, j.journalId ?? "", id, j)) internal += v; } }
          }
        }
      }
      const ageDays = bankAsOf ? daysBetween(bankAsOf, asOf) : null;
      const stale = !!reg && (ageDays === null || ageDays > reg.staleDays);
      if (reg && ageDays !== null && stale) problems.push(`the bank balance is ${ageDays} days old (limit ${reg.staleDays}): payments are limited to it`);
      // Registered accounts: what the bank holds less what is already paid out of it; unregistered (cash in hand): the ledger.
      const base = reg ? (bankBalance === null ? null : bankBalance - outstanding) : bal.get(id) ?? 0n;
      const usable = base === null ? null : base - restricted - approved;
      accounts.push({ glAccountId: id, name: gl.accounts.get(id)!.name, ledger: (bal.get(id) ?? 0n).toString(), bankAccountId: reg?.bankAccountId ?? null,
        bankBalance: bankBalance?.toString() ?? null, bankAsOf, ageDays, stale, staleDays: reg?.staleDays ?? null, outstandingPayments: outstanding.toString(), depositsInTransit: transit.toString(),
        internalTransfersInTransit: internal.toString(), restricted: restricted.toString(), approvedOutflows: approved.toString(), usable: usable?.toString() ?? null, problems });
    }
    const facilities = [...s.facilities.values()].map((f) => {
      const drawn = -(bal.get(f.loanAccountId) ?? 0n);
      const live = !f.expiresOn || f.expiresOn >= asOf;
      const undrawn = live && BigInt(f.limit) > drawn ? BigInt(f.limit) - drawn : 0n;
      return { ...f, drawn: drawn.toString(), undrawn: undrawn.toString(), counts: live && f.committed };
    });
    const sum = (k: keyof AccountPosition) => accounts.reduce((t, a) => t + BigInt((a[k] as string | null) ?? "0"), 0n);
    const unknown = accounts.filter((a) => a.usable === null).map((a) => a.glAccountId);
    const usableCash = sum("usable"), undrawn = facilities.filter((f) => f.counts).reduce((t, f) => t + BigInt(f.undrawn), 0n);
    return {
      asOf, accounts, facilities,
      restrictions: [...s.restrictions.values()].filter((r) => !r.released || r.released.on > asOf),
      totals: { ledger: sum("ledger").toString(), bank: sum("bankBalance").toString(), outstandingPayments: sum("outstandingPayments").toString(), depositsInTransit: sum("depositsInTransit").toString(),
        internalTransfersInTransit: sum("internalTransfersInTransit").toString(), restricted: sum("restricted").toString(), approvedOutflows: sum("approvedOutflows").toString(),
        usableCash: usableCash.toString(), undrawnFacilities: undrawn.toString(), usableLiquidity: (usableCash + undrawn).toString() },
      stale: accounts.filter((a) => a.stale).map((a) => a.glAccountId), unknown,
      complete: unknown.length === 0,
    };
  }

  /** For payment proposals (FIN-AP-04 × FIN-CASH-04): what may be paid from a bank account on a date, or null when it is not a registered bank account. */
  async payable(tenant: string, book: string, glAccountId: string, asOf: string) {
    const p = await this.positionOf(tenant, book, asOf);
    const a = p.accounts.find((x) => x.glAccountId === glAccountId);
    if (!a || !a.bankAccountId) return null;
    // Batches already approved are deducted by the proposal itself; add them back so they are not deducted twice.
    return { usable: a.usable === null ? null : BigInt(a.usable) + BigInt(a.approvedOutflows), restricted: BigInt(a.restricted), stale: a.stale, bankAsOf: a.bankAsOf, ageDays: a.ageDays, staleDays: a.staleDays };
  }

  // ---------------------------------------------------------------- forecast (FIN-CASH-05)
  async forecast(tenant: string, book: string, principal: string, asOf: string, weeks?: number) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const [pos, s] = await Promise.all([this.positionOf(tenant, book, asOf), this.state(tenant, book)]);
    const horizon = weeks ?? s.policy.horizonWeeks;
    const end = addDays(asOf, horizon * 7 - 1);
    const overrides = new Map([...s.items.values()].filter((x) => x.kind === "override" && !x.removed).map((x) => [x.ref!, x]));
    const used = new Set<string>();
    const candidates: Candidate[] = [];
    for (const side of ["receivable", "payable"] as const) {
      const r = await this.d.subledger.report(tenant, book, side, asOf);
      for (const it of r.items) {
        const open = BigInt(it.inrOpen) - BigInt(it.disputed) - BigInt(it.reserved);
        if (open <= 0n) continue;
        const o = overrides.get(it.itemId);
        if (o) used.add(it.itemId);
        const overdue = it.dueDate < asOf;
        candidates.push({ source: side, ref: it.itemId, description: `${side === "receivable" ? "Invoice" : "Bill"} ${it.docNo ?? it.journalId} · ${it.partyName ?? it.partyId}`, partyId: it.partyId,
          date: o?.date ?? (overdue ? asOf : it.dueDate), direction: side === "receivable" ? "in" : "out", amount: open, probabilityBp: o?.probabilityBp ?? 10_000,
          owner: o?.owner ?? (side === "receivable" ? "Collections" : "Payables"), confidence: o?.confidence ?? (overdue && side === "receivable" ? "low" : "medium"),
          assumption: o ? o.description : overdue ? `overdue since ${it.dueDate}: expected now` : "due date" });
      }
    }
    if (this.d.tax) {
      try {
        const t = await this.d.tax.tdsRegister(tenant, book, principal);
        for (const r of t.rows) if (BigInt(r.outstanding) > 0n)
          candidates.push({ source: "tds", ref: `tds:${r.period}:${r.section}`, description: `TDS ${r.section} for ${r.period}`, partyId: null, date: r.dueDate < asOf ? asOf : r.dueDate,
            direction: "out", amount: BigInt(r.outstanding), probabilityBp: 10_000, owner: "Tax", confidence: "high", assumption: `due ${r.dueDate}` });
      } catch { /* no tax records */ }
    }
    for (const x of s.items.values()) {
      if (x.kind !== "manual" || x.removed || x.realised) continue;
      for (const date of occurrences(x, asOf, end))
        candidates.push({ source: "manual", ref: x.itemId, description: x.description, partyId: null, date, direction: x.direction!, amount: BigInt(x.amount!), probabilityBp: x.probabilityBp,
          owner: x.owner, confidence: x.confidence, assumption: x.recurrence === "none" ? null : `${x.recurrence}${x.until ? ` until ${x.until}` : ""}` });
    }
    // Deposits already in the books but not yet in the bank (a settled invoice's receipt, the receiving side of a transfer
    // between own accounts): expected now. The paying side is already out of usable cash, so a transfer nets to nil.
    for (const a of pos.accounts) if (BigInt(a.depositsInTransit) > 0n && a.usable !== null)
      candidates.push({ source: "transit", ref: `transit:${a.glAccountId}`, description: `Deposits in transit to ${a.name}`, partyId: null, date: asOf, direction: "in",
        amount: BigInt(a.depositsInTransit), probabilityBp: 10_000, owner: "Treasury", confidence: "high", assumption: "recorded in the books, not yet on the statement" });
    const opening = BigInt(pos.totals.usableCash);
    const f = buildForecast(asOf, horizon, opening, s.policy.minimumCash, candidates);
    // An override whose open item is gone: the item was settled (or reversed), and its actual is in the ledger.
    const settled = [...overrides.values()].filter((o) => !used.has(o.ref!)).map((o) => ({ itemId: o.itemId, ref: o.ref, description: o.description }));
    const pastManual = [...s.items.values()].filter((x) => x.kind === "manual" && !x.removed && !x.realised && x.recurrence === "none" && x.date < asOf)
      .map((x) => ({ itemId: x.itemId, date: x.date, description: x.description }));
    return { ...f, asOf, opening: opening.toString(), positionComplete: pos.complete, staleAccounts: pos.stale, settledOverrides: settled, pastManualItems: pastManual,
      items: [...s.items.values()] };
  }
}

function liveJournals(s: BookState): [string, JournalRecord & { journalId?: string }][] {
  const reversals = new Set<string>();
  for (const j of s.journals.values()) if (j.reversedBy) reversals.add(j.reversedBy);
  return [...s.journals].filter(([id, j]) => !j.reversedBy && !reversals.has(id)).map(([id, j]) => [id, { ...j, journalId: id }]);
}
/** A receipt into `account` whose journal pays out of another own cash account: a transfer between own accounts. */
function otherCashLeg(s: BookState, journalId: string, account: string, j0?: JournalRecord) {
  const j = j0 ?? s.journals.get(journalId);
  return !!j && j.lines.some((l) => l.accountId !== account && isCash(s, l.accountId) && BigInt(l.amount) < 0n);
}
/** The dates of a manual item within [from, to]: once, weekly or monthly from its date until its end. */
function occurrences(x: FItem, from: string, to: string) {
  const out: string[] = [];
  let d = x.date, i = 0;
  const step = (n: number) => {
    if (x.recurrence === "weekly") return addDays(x.date, 7 * n);
    const [y, m, dd] = x.date.split("-").map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1 + n, 1)), last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(dd, last)).padStart(2, "0")}`;
  };
  if (x.recurrence === "none") return x.date >= from && x.date <= to ? [x.date] : [];
  while (d <= to && (!x.until || d <= x.until) && i < 600) { if (d >= from) out.push(d); i++; d = step(i); }
  return out;
}
