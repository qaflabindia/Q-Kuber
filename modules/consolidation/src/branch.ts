/**
 * HO and branch accounting (design 6.5, decentralised mode; FIN-GRP-01; POL-505). A branch is a book of
 * the same legal entity as its head-office (HO) book. The branch holds a Head Office account; HO holds
 * a Branch account for each branch. Everything changes through ops plans (branch-operations.ts):
 *
 *   register     HO links a branch book (same legal entity); each book may register its GSTIN
 *   send         the sender's plan posts its side against its reciprocal account and records the
 *                transfer as sent, in transit, in the same commit
 *   receive      the receiver's plan posts what actually arrived; anything short stays in transit,
 *                open and visible. A sender never posts in the receiver's book, nor the reverse
 *   reconcile    per HO/branch pair: the two reciprocal balances, the transfers still in transit, and
 *                any difference the transfers do not explain (an untagged entry: visible, never plugged)
 *   combine      the legal entity's trial balance at period end: HO plus branches, reciprocal accounts
 *                replaced by what is in transit, and loading on goods still in branch stock removed
 *
 * Goods go from HO to a branch at invoice price: HO credits stock at cost and the loading (invoice
 * price above cost) to BRANCH_LOADING, a stock reserve, until combination. Each GSTIN is a distinct
 * person under GST law: a transfer of goods or a charge between two GSTINs is a taxable supply with a
 * tax invoice (IGST between states, CGST and SGST within one), output tax at the sender and the input
 * credit at the receiver.
 */
import type { TransactionSql } from "postgres";
import { stableId, type Account, type Line } from "@kuber/contracts";
import type { EventStore } from "@kuber/eventstore";
import type { BookState, GeneralLedger } from "@kuber/gl";
import { OpsError, balancesFromState, type ExtensionHandler } from "@kuber/ops";
import { branchNameCtx, branchTransferCtx } from "./migrations.ts";
import type { ConsolidationGuard } from "./service.ts";

export const branchRegisterStream = (tenant: string, legalEntityId: string) => `${tenant}/branches/${legalEntityId}`;
export const branchTransferStream = (tenant: string, transferId: string) => `${tenant}/branch-transfer/${transferId}`;
/** Line dimension tying a reciprocal-account line to its transfer (reconciliation explains balances by it). */
export const BRANCH_TRANSFER_DIM = "branch_transfer";
/** HO's Branch account for a branch book, and the branch's Head Office account. */
export const branchAccountId = (branchBookId: string) => `BR_${branchBookId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
export const HO_ACCOUNT = "HO_ACCOUNT";
/** Stock reserve at HO: loading on goods sent to branches at invoice price, not yet realised outside the entity. */
export const BRANCH_LOADING = "BRANCH_LOADING";
/** POL-505: in-transit items older than this are reported at close. */
export const IN_TRANSIT_ALERT_DAYS = 15;

export const reciprocalAccount = (book: string, link: BranchLink): Account => book === link.hoBookId
  ? { accountId: branchAccountId(link.branchBookId), name: `Branch account: ${link.name}`, nature: "asset", isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [], taxonomyTag: "BS.other_current_assets" }
  : { accountId: HO_ACCOUNT, name: "Head Office account", nature: "liability", isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [], taxonomyTag: "BS.other_current_liabilities" };
export const loadingAccount = (): Account =>
  ({ accountId: BRANCH_LOADING, name: "Stock reserve: loading on goods sent to branches", nature: "liability", isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [], taxonomyTag: "BS.other_current_liabilities" });

export interface BranchLink { branchBookId: string; hoBookId: string; legalEntityId: string; name: string; planId: string }
export interface TaxInvoice { invoiceNo: string | null; supplierGstin: string; recipientGstin: string; rateBp: number; taxablePaise: bigint; igstPaise: bigint; cgstPaise: bigint; sgstPaise: bigint }
export interface Transfer {
  transferId: string; legalEntityId: string; fromBookId: string; toBookId: string; kind: "cash" | "charge" | "goods"; sentOn: string;
  /** receivedPaise includes any write-off (what never arrived, closed by the receiver as a loss). */
  valuePaise: bigint; receivedPaise: bigint; writtenOffPaise: bigint; costPaise: bigint | null; loadingPaise: bigint; status: "in_transit" | "received" | "written_off";
  /** Between two branches: the plan with which HO routed it (its Branch accounts), or null while it waits for HO. */
  routedPlanId: string | null;
  narration: string; tax: TaxInvoice | null; senderJournalId: string; planId: string;
}
export const outstanding = (t: Pick<Transfer, "valuePaise" | "receivedPaise">) => t.valuePaise - t.receivedPaise;
export const taxOf = (t: TaxInvoice | null) => (t ? t.igstPaise + t.cgstPaise + t.sgstPaise : 0n);
/** Input credit claimed once `received` of `value` has arrived (floor; exact at full receipt). */
export const taxUpTo = (tax: bigint, value: bigint, received: bigint) => (value === 0n ? 0n : (tax * received) / value);

/** GST on a taxable value between two GSTINs: IGST between states, CGST and SGST (half each, SGST taking the odd paisa) within one. */
export function gstOn(taxable: bigint, rateBp: number, supplierGstin: string, recipientGstin: string): Omit<TaxInvoice, "invoiceNo"> {
  const tax = (taxable * BigInt(rateBp) + 5000n) / 10000n;                    // half up, to the paisa
  const inter = supplierGstin.slice(0, 2) !== recipientGstin.slice(0, 2);
  const cgst = inter ? 0n : tax / 2n;
  return { supplierGstin, recipientGstin, rateBp, taxablePaise: taxable, igstPaise: inter ? tax : 0n, cgstPaise: cgst, sgstPaise: inter ? 0n : tax - cgst };
}

/** Indian financial year label of a date, e.g. 2026-10-20 -> 2026-27. */
const fyOf = (d: string) => { const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)); const s = m >= 4 ? y : y - 1; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** One HO/branch pair as of a date: reciprocal balances, transfers in transit, and what they leave unexplained. */
export interface PairReconciliation {
  hoBookId: string; branchBookId: string; name: string; asOf: string;
  /** HO's Branch account (debit positive) and the branch's Head Office account (debit positive, so normally negative). */
  hoBalance: bigint; branchBalance: bigint;
  inTransit: { transferId: string; kind: Transfer["kind"]; direction: "ho_to_branch" | "branch_to_ho" | "branch_to_branch"; sentOn: string; sentPaise: bigint; receivedPaise: bigint; inTransitPaise: bigint; ageDays: number }[];
  /** hoBalance + branchBalance less every transfer's net: entries on the reciprocal accounts that no transfer explains. */
  unexplained: bigint;
}

export interface CombinedRow { accountId: string; name: string; nature: string; byBook: Record<string, bigint>; elimination: bigint; combined: bigint }
export interface Combination {
  hoBookId: string; periodEnd: string; books: string[]; rows: CombinedRow[]; pairs: PairReconciliation[];
  /** Loading still unrealised: on branch closing stock of goods from HO and on goods in transit. */
  unrealisedLoading: bigint; realisedLoading: bigint; total: bigint; profit: bigint;
  outOfScope: string[]; problems: string[];
}

export class Branches {
  constructor(readonly d: { store: EventStore; gl: GeneralLedger; guard: ConsolidationGuard }) {}

  // ================================================================ register
  async links(tenant: string, tx?: TransactionSql): Promise<BranchLink[]> {
    const keys = await this.d.store.keys(tenant);
    const q = (t: TransactionSql) => t<{ branch_book_id: string; ho_book_id: string; legal_entity_id: string; name: string; plan_id: string }[]>`
      SELECT branch_book_id, ho_book_id, legal_entity_id, name, plan_id FROM consolidation.branches WHERE tenant_id = ${tenant} ORDER BY branch_book_id`;
    const rows = tx ? await q(tx) : await this.d.store.tenantTx(tenant, q);
    return rows.map((r) => ({ branchBookId: r.branch_book_id, hoBookId: r.ho_book_id, legalEntityId: r.legal_entity_id, name: keys.openText(r.name, branchNameCtx(r.branch_book_id)), planId: r.plan_id }));
  }
  /** The link joining two books, whichever way round, or null. */
  async pair(tenant: string, a: string, b: string): Promise<BranchLink | null> {
    return (await this.links(tenant)).find((l) => (l.hoBookId === a && l.branchBookId === b) || (l.hoBookId === b && l.branchBookId === a)) ?? null;
  }
  async gstin(tenant: string, book: string): Promise<string | null> {
    const [r] = await this.d.store.tenantTx(tenant, (tx) => tx<{ gstin: string }[]>`SELECT gstin FROM consolidation.book_gstins WHERE tenant_id = ${tenant} AND book_id = ${book}`);
    return r?.gstin ?? null;
  }

  // ================================================================ transfers
  private rowToTransfer = (keys: Awaited<ReturnType<EventStore["keys"]>>) => (r: TransferRow): Transfer => {
    const detail = keys.openJson<{ narration: string; costPaise: string | null; tax: NonNullable<SendPayload["tax"]> | null }>(r.detail, branchTransferCtx(r.transfer_id));
    const x = detail.tax;
    const tax: TaxInvoice | null = x ? { invoiceNo: r.invoice_no, supplierGstin: x.supplierGstin, recipientGstin: x.recipientGstin, rateBp: x.rateBp,
      taxablePaise: BigInt(x.taxablePaise), igstPaise: BigInt(x.igstPaise), cgstPaise: BigInt(x.cgstPaise), sgstPaise: BigInt(x.sgstPaise) } : null;
    return { transferId: r.transfer_id, legalEntityId: r.legal_entity_id, fromBookId: r.from_book_id, toBookId: r.to_book_id, kind: r.kind, sentOn: r.sent_on,
      valuePaise: BigInt(r.value_paise), receivedPaise: BigInt(r.received_paise), costPaise: detail.costPaise === null ? null : BigInt(detail.costPaise),
      writtenOffPaise: BigInt(r.written_off_paise), routedPlanId: r.routed_plan_id, loadingPaise: BigInt(r.loading_paise), status: r.status, narration: detail.narration, tax, senderJournalId: r.sender_journal_id, planId: r.plan_id };
  };
  async transfer(tenant: string, transferId: string, tx?: TransactionSql): Promise<Transfer | null> {
    const keys = await this.d.store.keys(tenant);
    const q = (t: TransactionSql) => t<TransferRow[]>`SELECT transfer_id, legal_entity_id, from_book_id, to_book_id, kind, sent_on::text AS sent_on, value_paise, received_paise, written_off_paise, routed_plan_id, loading_paise, status, invoice_no, detail, sender_journal_id, plan_id FROM consolidation.branch_transfers WHERE tenant_id = ${tenant} AND transfer_id = ${transferId}`;
    const [r] = tx ? await q(tx) : await this.d.store.tenantTx(tenant, q);
    return r ? this.rowToTransfer(keys)(r) : null;
  }
  /** Transfers sent from or to `book`, oldest first. */
  async transfers(tenant: string, book: string): Promise<Transfer[]> {
    const keys = await this.d.store.keys(tenant);
    const rows = await this.d.store.tenantTx(tenant, (tx) => tx<TransferRow[]>`SELECT transfer_id, legal_entity_id, from_book_id, to_book_id, kind, sent_on::text AS sent_on, value_paise, received_paise, written_off_paise, routed_plan_id, loading_paise, status, invoice_no, detail, sender_journal_id, plan_id FROM consolidation.branch_transfers
      WHERE tenant_id = ${tenant} AND (from_book_id = ${book} OR to_book_id = ${book}) ORDER BY sent_on, transfer_id`);
    return rows.map(this.rowToTransfer(keys));
  }

  // ================================================================ reconciliation and combination
  /** Transfer nets on a reciprocal account up to `asOf`, from the journals' branch_transfer dimension. */
  private static nets(s: BookState, accountId: string, asOf: string) {
    const by = new Map<string, bigint>();
    let total = 0n;
    for (const j of s.journals.values()) {
      if (j.txnDate > asOf) continue;
      for (const l of j.lines) {
        if (l.accountId !== accountId) continue;
        const a = BigInt(l.amount);
        total += a;
        const t = l.dimensions?.[BRANCH_TRANSFER_DIM];
        if (t) by.set(t, (by.get(t) ?? 0n) + a);
      }
    }
    return { by, total };
  }

  async reconcile(tenant: string, link: BranchLink, asOf: string): Promise<PairReconciliation> {
    const [ho, br] = await Promise.all([this.d.gl.state(tenant, link.hoBookId), this.d.gl.state(tenant, link.branchBookId)]);
    const h = Branches.nets(ho, branchAccountId(link.branchBookId), asOf), b = Branches.nets(br, HO_ACCOUNT, asOf);
    // Every transfer this branch sent or received: with HO, or with another branch (HO routes those through its Branch accounts).
    const transfers = new Map((await this.transfers(tenant, link.branchBookId)).map((t) => [t.transferId, t]));
    const ids = new Set([...h.by.keys(), ...b.by.keys()]);
    let explained = 0n;
    const inTransit: PairReconciliation["inTransit"] = [];
    for (const id of ids) {
      const t = transfers.get(id);
      if (!t) continue;                                                    // a tag naming no transfer of this pair explains nothing
      // Either way the sender debits its reciprocal account and the receiver credits its own: the net is what is still in transit.
      const net = (h.by.get(id) ?? 0n) + (b.by.get(id) ?? 0n);
      explained += net;
      if (net === 0n) continue;
      // The sending side of this pair: the branch's own entry when it sent, else HO's (its own transfer, or its routing of another branch's).
      const sent = t.fromBookId === link.branchBookId ? b.by.get(id) ?? 0n : h.by.get(id) ?? 0n;
      const direction = t.fromBookId === link.hoBookId ? "ho_to_branch" : t.toBookId === link.hoBookId ? "branch_to_ho" : "branch_to_branch";
      inTransit.push({ transferId: id, kind: t.kind, direction, sentOn: t.sentOn, sentPaise: sent,
        receivedPaise: sent - net, inTransitPaise: net, ageDays: days(t.sentOn, asOf) });
    }
    return { hoBookId: link.hoBookId, branchBookId: link.branchBookId, name: link.name, asOf, hoBalance: h.total, branchBalance: b.total,
      inTransit, unexplained: h.total + b.total - explained };
  }

  /**
   * The legal entity's combined trial balance at `periodEnd`: HO and its branches (those in the person's
   * scope; others named and left out). Reciprocal accounts are replaced by what is in transit (cash
   * separately from goods and charges) and by any unexplained difference, shown as such. BRANCH_LOADING is
   * replaced by the loading still unrealised (on `closingStock`, the branches' closing stock of goods from
   * HO at invoice price before tax, and on goods in transit) and the rest, realised, as income.
   */
  async combine(tenant: string, principal: string, hoBookId: string, periodEnd: string, closingStock: Map<string, bigint>): Promise<Combination> {
    const problems: string[] = [], outOfScope: string[] = [];
    const links = (await this.links(tenant)).filter((l) => l.hoBookId === hoBookId);
    const scoped: BranchLink[] = [];
    for (const l of links) {
      try { await this.d.guard.authorize(tenant, principal, "read", { book: l.branchBookId }); scoped.push(l); } catch { outOfScope.push(l.branchBookId); }
    }
    const books = [hoBookId, ...scoped.map((l) => l.branchBookId)];
    const states = new Map(await Promise.all(books.map(async (b) => [b, await this.d.gl.state(tenant, b)] as const)));
    const rows = new Map<string, CombinedRow>();
    const row = (accountId: string, name: string, nature: string) => {
      let r = rows.get(accountId);
      if (!r) rows.set(accountId, r = { accountId, name, nature, byBook: {}, elimination: 0n, combined: 0n });
      return r;
    };
    for (const b of books) {
      const s = states.get(b)!;
      for (const [id, bal] of balancesFromState(s, { to: periodEnd })) {
        if (bal === 0n) continue;
        const a = s.accounts.get(id);
        const r = row(id, a?.name ?? id, a?.nature ?? "unknown");
        r.byBook[b] = (r.byBook[b] ?? 0n) + bal;
      }
    }
    const eliminate = (accountId: string, amount: bigint) => { const r = rows.get(accountId); if (r) r.elimination -= amount; };
    const pairs: PairReconciliation[] = [];
    let cashTransit = 0n, goodsTransit = 0n, unexplained = 0n, loadingInTransit = 0n;
    for (const l of scoped) {
      const p = await this.reconcile(tenant, l, periodEnd);
      pairs.push(p);
      eliminate(branchAccountId(l.branchBookId), p.hoBalance);
      eliminate(HO_ACCOUNT, p.branchBalance);
      for (const t of p.inTransit) {
        if (t.kind === "cash") cashTransit += t.inTransitPaise; else goodsTransit += t.inTransitPaise;
        const tr = await this.transfer(tenant, t.transferId);
        if (tr && tr.kind === "goods" && tr.loadingPaise > 0n) loadingInTransit += (tr.loadingPaise * t.inTransitPaise) / tr.valuePaise;
      }
      if (p.unexplained !== 0n) { unexplained += p.unexplained; problems.push(`${l.hoBookId} / ${l.branchBookId}: reciprocal accounts differ by ${p.unexplained} paise that no transfer explains`); }
    }
    if (cashTransit) row("TRANSIT_CASH", "Cash in transit between HO and branches", "asset").elimination += cashTransit;
    if (goodsTransit) row("TRANSIT_GOODS", "Goods and charges in transit between HO and branches", "asset").elimination += goodsTransit;
    if (unexplained) row("BRANCH_UNEXPLAINED", "HO and branch accounts: unexplained difference", "asset").elimination += unexplained;
    // Loading: what is still in branch stock or in transit stays unrealised (a stock reserve against inventory); the rest was sold outside the entity.
    const loading = -(balancesFromState(states.get(hoBookId)!, { to: periodEnd }).get(BRANCH_LOADING) ?? 0n);
    let unrealisedLoading = loadingInTransit;
    for (const l of scoped) {
      const goods = (await this.transfers(tenant, l.branchBookId)).filter((t) => t.kind === "goods" && t.fromBookId === hoBookId && t.sentOn <= periodEnd);
      if (!goods.length) continue;
      const stock = closingStock.get(l.branchBookId);
      if (stock === undefined) { problems.push(`${l.branchBookId}: closing stock of goods from HO not given; all its loading is treated as unrealised`); unrealisedLoading += goods.reduce((a, t) => a + (t.loadingPaise * t.receivedPaise) / t.valuePaise, 0n); continue; }
      const taxable = goods.reduce((a, t) => a + (t.tax ? t.tax.taxablePaise : t.valuePaise), 0n), load = goods.reduce((a, t) => a + t.loadingPaise, 0n);
      unrealisedLoading += taxable === 0n ? 0n : (stock * load) / taxable;
    }
    if (unrealisedLoading > loading) { problems.push(`unrealised loading ${unrealisedLoading} exceeds the stock reserve ${loading}; capped`); unrealisedLoading = loading; }
    const realisedLoading = loading - unrealisedLoading;
    if (loading) {
      eliminate(BRANCH_LOADING, -loading);
      if (unrealisedLoading) row("URP_BRANCH_STOCK", "Stock reserve: unrealised loading in branch stock and goods in transit", "asset").elimination -= unrealisedLoading;
      if (realisedLoading) row("LOADING_REALISED", "Loading on goods sent to branches, realised on their sales", "income").elimination -= realisedLoading;
    }
    let total = 0n, profit = 0n;
    for (const r of rows.values()) {
      r.combined = Object.values(r.byBook).reduce((a, x) => a + x, 0n) + r.elimination;
      total += r.combined;
      if (r.nature === "income" || r.nature === "expense") profit -= r.combined;
    }
    if (total !== 0n) problems.push(`combined trial balance does not balance: ${total} paise`);
    const out = [...rows.values()].filter((r) => r.combined !== 0n || Object.values(r.byBook).some((x) => x !== 0n)).sort((a, b) => a.accountId.localeCompare(b.accountId));
    return { hoBookId, periodEnd, books, rows: out, pairs, unrealisedLoading, realisedLoading, total, profit, outOfScope, problems };
  }

  // ================================================================ ext actions (run inside an ops commit)
  readonly extension: ExtensionHandler = async (tx, ctx, a) => {
    const meta = { principal: ctx.principal, commandId: ctx.planId };
    const keys = await this.d.store.keys(ctx.tenant);
    switch (a.kind) {
      case "linkBranch": {
        const p = a.payload as { legalEntityId: string; hoBookId: string; branchBookId: string; name: string };
        if (p.hoBookId !== ctx.book) throw new OpsError("wrong_book", "a branch is linked by a plan on its head-office book; nothing was applied");
        // The person whose authority commits this must be able to see the branch book too.
        await this.d.guard.authorize(ctx.tenant, ctx.approvedBy ?? ctx.principal, "read", { book: p.branchBookId }, tx);
        const [taken] = await tx`SELECT 1 FROM consolidation.branches WHERE tenant_id = ${ctx.tenant} AND (branch_book_id IN (${p.branchBookId}, ${p.hoBookId}) OR ho_book_id = ${p.branchBookId}) FOR UPDATE`;
        if (taken) throw new OpsError("stale", "the branch register changed since this was simulated; simulate again");
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchRegisterStream(ctx.tenant, p.legalEntityId), expected: "any",
          events: [{ type: "BranchLinked", data: { ...p, planId: ctx.planId } }] }, meta, tx);
        await tx`INSERT INTO consolidation.branches (tenant_id, branch_book_id, legal_entity_id, ho_book_id, name, plan_id)
          VALUES (${ctx.tenant}, ${p.branchBookId}, ${p.legalEntityId}, ${p.hoBookId}, ${keys.seal(p.name, branchNameCtx(p.branchBookId))}, ${ctx.planId})`;
        return `linked branch ${p.branchBookId} to head office ${p.hoBookId}`;
      }
      case "setGstin": {
        const p = a.payload as { legalEntityId: string; gstin: string };
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchRegisterStream(ctx.tenant, p.legalEntityId), expected: "any",
          events: [{ type: "BranchGstinSet", data: { legalEntityId: p.legalEntityId, bookId: ctx.book, gstin: p.gstin, planId: ctx.planId } }] }, meta, tx);
        await tx`INSERT INTO consolidation.book_gstins (tenant_id, book_id, legal_entity_id, gstin, plan_id) VALUES (${ctx.tenant}, ${ctx.book}, ${p.legalEntityId}, ${p.gstin}, ${ctx.planId})
          ON CONFLICT (tenant_id, book_id) DO UPDATE SET gstin = EXCLUDED.gstin, plan_id = EXCLUDED.plan_id`;
        return `registered GSTIN ${p.gstin} for ${ctx.book}`;
      }
      case "sendTransfer": {
        const p = a.payload as SendPayload;
        if (p.fromBookId !== ctx.book) throw new OpsError("wrong_book", "a transfer is sent by a plan on the sending book; nothing was applied");
        let invoiceNo: string | null = null;
        if (p.tax) {
          // Tax invoice numbers run per sending book and financial year, without gaps: assigned at commit, under a lock.
          const prefix = `BT/${ctx.book}/${fyOf(p.sentOn)}/`;
          await tx`SELECT pg_advisory_xact_lock(hashtext(${`branch-invoice|${ctx.tenant}|${ctx.book}`}))`;
          const [{ n }] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM consolidation.branch_transfers
            WHERE tenant_id = ${ctx.tenant} AND from_book_id = ${ctx.book} AND invoice_no LIKE ${prefix + "%"}` as unknown as [{ n: number }];
          invoiceNo = `${prefix}${String(n + 1).padStart(4, "0")}`;
        }
        const tax = p.tax ? { ...p.tax, invoiceNo: invoiceNo! } : null;
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchTransferStream(ctx.tenant, p.transferId), expected: "no_stream",
          events: [{ type: "BranchTransferSent", data: { transferId: p.transferId, legalEntityId: p.legalEntityId, fromBookId: p.fromBookId, toBookId: p.toBookId, kind: p.kind,
            sentOn: p.sentOn, valuePaise: p.valuePaise, costPaise: p.costPaise, loadingPaise: p.loadingPaise, senderJournalId: p.senderJournalId, tax, planId: ctx.planId } }] }, meta, tx);
        await tx`INSERT INTO consolidation.branch_transfers (tenant_id, transfer_id, legal_entity_id, from_book_id, to_book_id, kind, sent_on, value_paise, loading_paise,
            status, invoice_no, detail, sender_journal_id, plan_id)
          VALUES (${ctx.tenant}, ${p.transferId}, ${p.legalEntityId}, ${p.fromBookId}, ${p.toBookId}, ${p.kind}, ${p.sentOn}, ${p.valuePaise}, ${p.loadingPaise},
            'in_transit', ${invoiceNo}, ${keys.sealJson({ narration: p.narration, costPaise: p.costPaise, tax }, branchTransferCtx(p.transferId))}, ${p.senderJournalId}, ${ctx.planId})`;
        return `sent ${p.kind} transfer ${p.transferId} to ${p.toBookId}${invoiceNo ? ` (tax invoice ${invoiceNo})` : ""}; in transit until ${p.toBookId} confirms`;
      }
      case "receiveTransfer": {
        const p = a.payload as { transferId: string; receiptId: string; amountPaise: string; receivedBefore: string; receivedOn: string; receiverJournalId: string };
        const [r] = await tx<{ to_book_id: string; value_paise: string; received_paise: string; status: string }[]>`SELECT to_book_id, value_paise, received_paise, status
          FROM consolidation.branch_transfers WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId} FOR UPDATE`;
        if (!r || r.to_book_id !== ctx.book) throw new OpsError("wrong_book", `transfer ${p.transferId} is not addressed to ${ctx.book}; nothing was applied`);
        if (r.received_paise !== p.receivedBefore) throw new OpsError("stale", `transfer ${p.transferId} was confirmed since this was simulated; simulate again`);
        const received = BigInt(r.received_paise) + BigInt(p.amountPaise), value = BigInt(r.value_paise);
        if (received > value) throw new OpsError("over_receipt", `more than was sent; nothing was applied`);
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchTransferStream(ctx.tenant, p.transferId), expected: "any",
          events: [{ type: "BranchTransferReceived", data: { transferId: p.transferId, receiptId: p.receiptId, receivedOn: p.receivedOn, amountPaise: p.amountPaise,
            outstandingPaise: (value - received).toString(), receiverJournalId: p.receiverJournalId, planId: ctx.planId } }] }, meta, tx);
        await tx`UPDATE consolidation.branch_transfers SET received_paise = ${received.toString()}, status = ${received === value ? "received" : "in_transit"}
          WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId}`;
        return `received ${p.amountPaise} paise of transfer ${p.transferId}${received === value ? "" : `; ${value - received} paise still in transit`}`;
      }
      case "writeOffTransfer": {
        const p = a.payload as { transferId: string; amountPaise: string; receivedBefore: string; reason: string; journalId: string };
        const [r] = await tx<{ to_book_id: string; value_paise: string; received_paise: string }[]>`SELECT to_book_id, value_paise, received_paise
          FROM consolidation.branch_transfers WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId} FOR UPDATE`;
        if (!r || r.to_book_id !== ctx.book) throw new OpsError("wrong_book", `transfer ${p.transferId} is not addressed to ${ctx.book}; nothing was applied`);
        if (r.received_paise !== p.receivedBefore) throw new OpsError("stale", `transfer ${p.transferId} was confirmed since this was simulated; simulate again`);
        if (BigInt(r.received_paise) + BigInt(p.amountPaise) !== BigInt(r.value_paise)) throw new OpsError("stale", "the write-off must close exactly what is still in transit; simulate again");
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchTransferStream(ctx.tenant, p.transferId), expected: "any",
          events: [{ type: "BranchTransferWrittenOff", data: { transferId: p.transferId, amountPaise: p.amountPaise, reason: p.reason, journalId: p.journalId, planId: ctx.planId } }] }, meta, tx);
        await tx`UPDATE consolidation.branch_transfers SET received_paise = value_paise, written_off_paise = ${p.amountPaise}, status = 'written_off'
          WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId}`;
        return `wrote off ${p.amountPaise} paise of transfer ${p.transferId} that never arrived; closed`;
      }
      case "routeTransfer": {
        const p = a.payload as { transferId: string; amountPaise: string; journalId: string };
        const [r] = await tx<{ routed_plan_id: string | null }[]>`SELECT routed_plan_id FROM consolidation.branch_transfers WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId} FOR UPDATE`;
        if (!r) throw new OpsError("no_transfer", `no transfer ${p.transferId}; nothing was applied`);
        if (r.routed_plan_id) throw new OpsError("stale", `transfer ${p.transferId} was routed already; nothing was applied`);
        await this.d.store.append("consolidation", ctx.tenant, { streamId: branchTransferStream(ctx.tenant, p.transferId), expected: "any",
          events: [{ type: "BranchTransferRouted", data: { transferId: p.transferId, hoBookId: ctx.book, amountPaise: p.amountPaise, journalId: p.journalId, planId: ctx.planId } }] }, meta, tx);
        await tx`UPDATE consolidation.branch_transfers SET routed_plan_id = ${ctx.planId} WHERE tenant_id = ${ctx.tenant} AND transfer_id = ${p.transferId}`;
        return `routed transfer ${p.transferId} through ${ctx.book}'s Branch accounts`;
      }
      default: throw new OpsError("no_extension", `unknown branch action ${a.kind}; nothing was applied`);
    }
  };
}

export interface SendPayload {
  transferId: string; legalEntityId: string; fromBookId: string; toBookId: string; kind: Transfer["kind"]; sentOn: string; narration: string;
  valuePaise: string; costPaise: string | null; loadingPaise: string; senderJournalId: string;
  tax: { supplierGstin: string; recipientGstin: string; rateBp: number; taxablePaise: string; igstPaise: string; cgstPaise: string; sgstPaise: string } | null;
}
interface TransferRow {
  transfer_id: string; legal_entity_id: string; from_book_id: string; to_book_id: string; kind: Transfer["kind"]; sent_on: string;
  value_paise: string; received_paise: string; written_off_paise: string; routed_plan_id: string | null; loading_paise: string; status: Transfer["status"]; invoice_no: string | null; detail: string;
  sender_journal_id: string; plan_id: string;
}

/** The id of a transfer a plan would send: stable for the same input on the same book version. */
export const transferIdOf = (tenant: string, book: string, version: number, input: string) => stableId("branch-transfer", `${tenant}/${book}/${version}/${input}`);
/** Lines as `validateJournal` sees them once the plan's own new accounts exist. */
export const withAccounts = (s: BookState, accounts: Account[]): BookState => accounts.length ? { ...s, accounts: new Map([...s.accounts, ...accounts.map((a) => [a.accountId, a] as const)]) } : s;
export type { Line };
