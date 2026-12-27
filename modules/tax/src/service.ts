/**
 * Tax (FIN-TAX-01..04): the rule register, review cases, GSTR-2B imports and input-credit eligibility, TDS challans,
 * and returns from preparation to acknowledgement. Rules are tenant-wide (`<tenant>/tax-rules`); everything else is per
 * book (`<tenant>/tax/<book>`). Every call is authorised by the identity module first.
 */
import type { TransactionSql } from "postgres";
import { canonical, sha256, stableId, type Envelope, type EventData } from "@kuber/contracts";
import type { EventStore, ModuleGuard } from "@kuber/eventstore";
import type { BookState, GeneralLedger, PartyMaster } from "@kuber/gl";
import { STARTER_RULES, ruleOn, type RuleData, type TaxRule } from "./rules.ts";
import { ITC_DIM, ITC_REVERSED, TDS_PAYABLE, gstSchedule, isGstInput, isGstOutput, live, movement, periodRange, reconcile2b, tdsDueDate, tdsLedger,
  type Gstr2bLineIn } from "./registers.ts";

export class TaxError extends Error {
  constructor(public code: string, message: string, public status = 409) { super(message); }
}
export const rulesStream = (tenant: string) => `${tenant}/tax-rules`;
export const taxStream = (tenant: string, book: string) => `${tenant}/tax/${book}`;

export type Form = EventData<"TaxReturnPrepared">["form"];
export interface ReturnVersion {
  version: number; supersedes: number | null; contentHash: string; totals: Record<string, string>; preparedBy: string; preparedAt: string;
  status: "prepared" | "approved" | "returned" | "submitted" | "filed" | "rejected" | "superseded";
  reviewedBy?: string; reviewNote?: string | null; submittedBy?: string; channel?: string; ackNo?: string; ackDate?: string; documentHash?: string | null; rejection?: string;
}
export interface TaxReturn { returnId: string; form: Form; period: string; versions: ReturnVersion[] }
export interface TaxCase { caseId: string; kind: EventData<"TaxCaseRaised">["kind"]; ref: string; detail: string; status: "open" | "resolved"; resolution?: string; raisedBy: string }
export interface TaxBookState {
  version: number; cases: Map<string, TaxCase>; imports: EventData<"Gstr2bImported">[]; decisions: Map<string, { eligible: boolean; reason: string; by: string }>;
  challans: (EventData<"TdsChallanRecorded"> & { by: string })[]; returns: Map<string, TaxReturn>;
}
const emptyBook = (): TaxBookState => ({ version: 0, cases: new Map(), imports: [], decisions: new Map(), challans: [], returns: new Map() });

function evolveBook(s: TaxBookState, e: Envelope): TaxBookState {
  const n = { ...s, version: e.streamVersion };
  const ret = (id: string, v: number, f: (x: ReturnVersion) => ReturnVersion) => {
    const r = s.returns.get(id); if (!r) return;
    n.returns = new Map(s.returns).set(id, { ...r, versions: r.versions.map((x) => (x.version === v ? f(x) : x)) });
  };
  switch (e.type) {
    case "TaxCaseRaised": { const d = e.data as EventData<"TaxCaseRaised">; n.cases = new Map(s.cases).set(d.caseId, { caseId: d.caseId, kind: d.kind, ref: d.ref, detail: d.detail, status: "open", raisedBy: e.meta.principal }); break; }
    case "TaxCaseResolved": { const d = e.data as EventData<"TaxCaseResolved">, c = s.cases.get(d.caseId); if (c) n.cases = new Map(s.cases).set(d.caseId, { ...c, status: "resolved", resolution: d.resolution }); break; }
    case "Gstr2bImported": n.imports = [...s.imports.filter((x) => x.period !== (e.data as EventData<"Gstr2bImported">).period), e.data as EventData<"Gstr2bImported">]; break;
    case "ItcEligibilityDecided": { const d = e.data as EventData<"ItcEligibilityDecided">; n.decisions = new Map(s.decisions).set(d.journalId, { eligible: d.eligible, reason: d.reason, by: e.meta.principal }); break; }
    case "TdsChallanRecorded": n.challans = [...s.challans, { ...(e.data as EventData<"TdsChallanRecorded">), by: e.meta.principal }]; break;
    case "TaxReturnPrepared": {
      const d = e.data as EventData<"TaxReturnPrepared">, r = s.returns.get(d.returnId) ?? { returnId: d.returnId, form: d.form, period: d.period, versions: [] };
      const versions = r.versions.map((x) => (x.version === d.supersedes && !["filed", "rejected"].includes(x.status) ? { ...x, status: "superseded" as const } : x));
      n.returns = new Map(s.returns).set(d.returnId, { ...r, versions: [...versions, { version: d.version, supersedes: d.supersedes, contentHash: d.contentHash, totals: d.totals,
        preparedBy: e.meta.principal, preparedAt: e.recordedAt, status: "prepared" }] });
      break;
    }
    case "TaxReturnReviewed": { const d = e.data as EventData<"TaxReturnReviewed">; ret(d.returnId, d.version, (x) => ({ ...x, status: d.decision === "approved" ? "approved" : "returned", reviewedBy: e.meta.principal, reviewNote: d.note })); break; }
    case "TaxReturnSubmitted": { const d = e.data as EventData<"TaxReturnSubmitted">; ret(d.returnId, d.version, (x) => ({ ...x, status: "submitted", submittedBy: e.meta.principal, channel: d.channel })); break; }
    case "TaxReturnAcknowledged": { const d = e.data as EventData<"TaxReturnAcknowledged">; ret(d.returnId, d.version, (x) => ({ ...x, status: "filed", ackNo: d.ackNo, ackDate: d.ackDate, documentHash: d.documentHash })); break; }
    case "TaxReturnRejected": { const d = e.data as EventData<"TaxReturnRejected">; ret(d.returnId, d.version, (x) => ({ ...x, status: "rejected", rejection: d.reason })); break; }
  }
  return n;
}

function evolveRules(s: { version: number; rules: Map<string, TaxRule> }, e: Envelope) {
  const n = { version: e.streamVersion, rules: s.rules };
  const key = (id: string, v: number) => `${id}@${v}`;
  if (e.type === "TaxRuleProposed") {
    const d = e.data as RuleData;
    n.rules = new Map(s.rules).set(key(d.ruleId, d.version), { ...d, status: "proposed", preparedBy: e.meta.principal, approvedBy: null, approvedAt: null });
  } else if (e.type === "TaxRuleApproved") {
    const d = e.data as EventData<"TaxRuleApproved">, r = s.rules.get(key(d.ruleId, d.version));
    if (r) n.rules = new Map(s.rules).set(key(d.ruleId, d.version), { ...r, status: "approved", approvedBy: e.meta.principal, approvedAt: e.recordedAt });
  }
  return n;
}

export interface TaxDeps { store: EventStore; gl: GeneralLedger; parties: PartyMaster; guard: ModuleGuard; clock: () => string; samePerson?: (tenant: string, a: string, b: string) => Promise<boolean> }

export class TaxService {
  constructor(private d: TaxDeps) {}
  private same(tenant: string, a: string, b: string) { return this.d.samePerson ? this.d.samePerson(tenant, a, b) : Promise.resolve(a === b); }

  // ---------------------------------------------------------------- rules (FIN-TAX-01)
  async ruleState(tenant: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, rulesStream(tenant), 0, tx)).reduce(evolveRules, { version: 0, rules: new Map<string, TaxRule>() });
  }
  async rules(tenant: string) { return [...(await this.ruleState(tenant)).rules.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.code.localeCompare(b.code) || a.effectiveFrom.localeCompare(b.effectiveFrom)); }
  async ruleOn(tenant: string, kind: "gst" | "tds", code: string, date: string) { return ruleOn((await this.ruleState(tenant)).rules.values(), kind, code, date); }

  private async runRules(tenant: string, principal: string, action: string, decide: (s: { version: number; rules: Map<string, TaxRule> }) => Promise<{ type: string; data: unknown }[]>) {
    return this.d.store.tenantTx(tenant, async (tx) => {
      await this.d.guard.permit(tenant, principal, action, { allBooks: true }, tx);
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${rulesStream(tenant)}, 0))`;
      const s = await this.ruleState(tenant, tx);
      const events = await decide(s);
      if (!events.length) return s;
      const written = await this.d.store.append("tax", tenant, { streamId: rulesStream(tenant), expected: s.version, events: events as never }, { principal }, tx);
      return written.reduce(evolveRules, s);
    });
  }

  /** Propose a rule version. A new version of a code ends the earlier open-ended one the day before it starts, once approved. */
  async proposeRule(tenant: string, principal: string, r: Omit<RuleData, "ruleId" | "version"> & { ruleId?: string }) {
    if (r.effectiveTo && r.effectiveTo < r.effectiveFrom) throw new TaxError("bad_period", "a rule ends on or after it starts", 400);
    let out: TaxRule | undefined;
    await this.runRules(tenant, principal, "tax.prepare", async (s) => {
      const ruleId = r.ruleId ?? stableId("tax-rule", `${tenant}/${r.kind}/${r.code}`);
      const version = Math.max(0, ...[...s.rules.values()].filter((x) => x.ruleId === ruleId).map((x) => x.version)) + 1;
      const overlap = [...s.rules.values()].find((x) => x.ruleId === ruleId && x.status === "approved" && x.effectiveFrom === r.effectiveFrom);
      if (overlap) throw new TaxError("overlap", `${r.kind} ${r.code} already has an approved version from ${r.effectiveFrom} (v${overlap.version}); give the new one its own start date`);
      const { ruleId: _x, ...rest } = r;
      out = { ...rest, ruleId, version, status: "proposed", preparedBy: principal, approvedBy: null, approvedAt: null };
      return [{ type: "TaxRuleProposed", data: { ...rest, ruleId, version } }];
    });
    return out!;
  }

  /** The starter catalogue, proposed (each still needs a reviewer to check it against its source). */
  async proposeStarters(tenant: string, principal: string) {
    const have = await this.rules(tenant);
    const out: TaxRule[] = [];
    for (const r of STARTER_RULES) if (!have.some((x) => x.kind === r.kind && x.code === r.code && x.effectiveFrom === r.effectiveFrom)) out.push(await this.proposeRule(tenant, principal, r));
    return out;
  }

  /** A reviewer other than the preparer approves a version against its cited source. */
  async approveRule(tenant: string, principal: string, ruleId: string, version: number) {
    const s = await this.runRules(tenant, principal, "tax.approve", async (st) => {
      const r = st.rules.get(`${ruleId}@${version}`);
      if (!r) throw new TaxError("no_rule", `no rule ${ruleId} v${version}`, 404);
      if (r.status === "approved") return [];
      if (await this.same(tenant, r.preparedBy, principal)) throw new TaxError("same_person", `${r.preparedBy} entered this rule; another person reviews it against its source`, 403);
      return [{ type: "TaxRuleApproved", data: { ruleId, version } }];
    });
    return s.rules.get(`${ruleId}@${version}`)!;
  }

  // ---------------------------------------------------------------- book records
  async bookState(tenant: string, book: string, tx?: TransactionSql) {
    return (await this.d.store.readStream(tenant, taxStream(tenant, book), 0, tx)).reduce(evolveBook, emptyBook());
  }
  private async run(tenant: string, book: string, principal: string, action: string, decide: (s: TaxBookState, tx: TransactionSql) => Promise<{ type: string; data: unknown }[]>, tx?: TransactionSql) {
    const go = async (t: TransactionSql) => {
      await this.d.guard.permit(tenant, principal, action, { book }, t);
      const stream = taxStream(tenant, book);
      await t`SELECT pg_advisory_xact_lock(hashtextextended(${stream}, 0))`;
      const s = await this.bookState(tenant, book, t);
      const events = await decide(s, t);
      if (!events.length) return s;
      const written = await this.d.store.append("tax", tenant, { streamId: stream, expected: s.version, events: events as never }, { principal }, t);
      return written.reduce(evolveBook, s);
    };
    return tx ? go(tx) : this.d.store.tenantTx(tenant, go);
  }

  /** A review case, once per kind and reference (raising it again is a no-op while it is open). */
  async raiseCase(tenant: string, book: string, principal: string, c: { kind: TaxCase["kind"]; ref: string; detail: string }) {
    const caseId = stableId("tax-case", `${tenant}/${book}/${c.kind}/${c.ref}`);
    const s = await this.run(tenant, book, principal, "read", async (st) => (st.cases.get(caseId)?.status === "open" ? [] : [{ type: "TaxCaseRaised", data: { caseId, bookId: book, ...c } }]));
    return s.cases.get(caseId)!;
  }
  async resolveCase(tenant: string, book: string, principal: string, caseId: string, resolution: string) {
    const s = await this.run(tenant, book, principal, "tax.prepare", async (st) => {
      const c = st.cases.get(caseId);
      if (!c) throw new TaxError("no_case", `no tax case ${caseId}`, 404);
      return c.status === "resolved" ? [] : [{ type: "TaxCaseResolved", data: { caseId, bookId: book, resolution } }];
    });
    return s.cases.get(caseId)!;
  }

  /**
   * FIN-TAX-01: the approved rule for a treatment on a date, or null after raising a review case (no automatic
   * treatment without an applicable rule). `principal` is who asked; the case is recorded under them.
   */
  async applicable(tenant: string, book: string, principal: string, kind: "gst" | "tds", code: string, date: string, ref: string) {
    const r = await this.ruleOn(tenant, kind, code, date);
    if (r) return { rule: r, case: null };
    const c = await this.raiseCase(tenant, book, principal, { kind: "no_rule", ref: `${kind}:${code}:${ref}`,
      detail: `no approved ${kind.toUpperCase()} rule ${code} is in force on ${date}: nothing was computed; add or approve the rule, then prepare it again` });
    return { rule: null, case: c };
  }

  /** FIN-TAX-02: import a period's GSTR-2B (lines as the portal gives them). Re-importing a period replaces it. */
  async import2b(tenant: string, book: string, principal: string, period: string, lines: EventData<"Gstr2bImported">["lines"]) {
    const contentHash = sha256(canonical({ period, lines }));
    const importId = stableId("gstr2b", `${tenant}/${book}/${contentHash}`);
    await this.run(tenant, book, principal, "tax.prepare", async (s) => (s.imports.some((x) => x.importId === importId) ? [] : [{ type: "Gstr2bImported", data: { importId, bookId: book, period, contentHash, lines } }]));
    return { importId, period, lines: lines.length, contentHash };
  }

  async decideEligibility(tenant: string, book: string, principal: string, journalId: string, eligible: boolean, reason: string) {
    const gl = await this.d.gl.state(tenant, book);
    const j = gl.journals.get(journalId);
    if (!j || !j.lines.some((l) => isGstInput(gl.accounts.get(l.accountId)))) throw new TaxError("no_invoice", `${journalId} is not a purchase with GST input credit in book ${book}`, 404);
    await this.run(tenant, book, principal, "tax.prepare", async () => [{ type: "ItcEligibilityDecided", data: { bookId: book, journalId, eligible, reason } }]);
    return { journalId, eligible, reason };
  }

  private async gstinLookup(tenant: string, gl: BookState) {
    const ids = new Set<string>();
    for (const [, j] of live(gl)) for (const l of j.lines) if (l.partyId) ids.add(l.partyId);
    const m = new Map<string, string | null>();
    for (const id of ids) m.set(id, (await this.d.parties.get(tenant, id))?.taxStatus?.gstin ?? null);
    return (id: string) => m.get(id) ?? null;
  }

  /** FIN-TAX-02: the input-credit reconciliation of a month, bridged to the GL. */
  async reconciliation(tenant: string, book: string, period: string, gl?: BookState, s?: TaxBookState) {
    const g = gl ?? await this.d.gl.state(tenant, book);
    const st = s ?? await this.bookState(tenant, book);
    const range = periodRange(period), gstin = await this.gstinLookup(tenant, g);
    const books = gstSchedule(g, "input", range, gstin);
    const year = { from: `${Number(period.slice(0, 4)) - 1}-01-01`, to: `${Number(period.slice(0, 4)) + 1}-12-31` };
    const elsewhere = gstSchedule(g, "input", year, gstin).filter((b) => b.date < range.from || b.date > range.to);
    const imported: Gstr2bLineIn[] = st.imports.flatMap((i) => i.lines.map((l) => ({ ...l, period: i.period })));
    const r = reconcile2b(books, period, imported, st.decisions, elsewhere);
    // Bridge: every debit to GST input in the month is an invoice in the schedule, a reversal or re-availment, or listed here.
    const glMove = movement(g, isGstInput, range);
    const reversals = itcAdjustments(g, range);
    const bridge = { glMovement: glMove.toString(), invoices: r.totals.books!, reversed: reversals.reversed.toString(), reclaimed: reversals.reclaimed.toString(),
      utilised: reversals.utilised.toString(), unexplained: (glMove - BigInt(r.totals.books!) + reversals.reversed - reversals.reclaimed + reversals.utilised).toString() };
    return { period, imported: st.imports.some((i) => i.period === period), ...r, bridge };
  }

  /** The figures of a return computed from the books now (FIN-TAX-04 prepares from these). */
  async compute(tenant: string, book: string, form: Form, period: string) {
    const gl = await this.d.gl.state(tenant, book);
    const st = await this.bookState(tenant, book);
    const range = periodRange(period);
    if (form === "26Q") {
      const { deductions, deposits } = tdsLedger(gl);
      const ded = deductions.filter((x) => x.date >= range.from && x.date <= range.to);
      const months = new Set(ded.map((x) => x.period));
      const dep = deposits.filter((x) => x.period >= range.from.slice(0, 7) && x.period <= range.to.slice(0, 7));
      const pans = new Map<string, string | null>();
      for (const p of new Set(ded.map((x) => x.partyId))) pans.set(p, (await this.d.parties.get(tenant, p))?.taxStatus?.pan ?? null);
      const lines = ded.map((x) => ({ partyId: x.partyId, pan: pans.get(x.partyId) ?? null, section: x.section, date: x.date, base: x.base, tds: x.tds, journalId: x.journalId }));
      const tds = ded.reduce((a, x) => a + BigInt(x.tds), 0n), deposited = dep.reduce((a, x) => a + BigInt(x.amount), 0n);
      const challans = st.challans.filter((c) => months.has(c.period) || (c.period >= range.from.slice(0, 7) && c.period <= range.to.slice(0, 7)));
      return { form, period, lines, challans, totals: { deductees: String(new Set(ded.map((x) => x.partyId)).size), base: ded.reduce((a, x) => a + BigInt(x.base), 0n).toString(),
        tds: tds.toString(), deposited: deposited.toString(), shortDeposit: (tds - deposited).toString(), withoutPan: String(lines.filter((l) => !l.pan).length) } };
    }
    const gstin = await this.gstinLookup(tenant, gl);
    const out = gstSchedule(gl, "output", range, gstin);
    if (form === "GSTR-1") {
      const taxable = out.reduce((a, x) => a + BigInt(x.taxable), 0n), tax = out.reduce((a, x) => a + BigInt(x.tax), 0n);
      return { form, period, lines: out, totals: { invoices: String(out.length), b2b: String(out.filter((x) => x.gstin).length), taxable: taxable.toString(), tax: tax.toString(),
        glOutput: (-movement(gl, isGstOutput, range)).toString() } };
    }
    const rec = await this.reconciliation(tenant, book, period, gl, st);
    const outputTax = out.reduce((a, x) => a + BigInt(x.tax), 0n), adj = itcAdjustments(gl, range);
    const itc = BigInt(rec.totals.claimable!) - adj.reversed + adj.reclaimed;
    return { form, period, lines: rec.rows, totals: { outwardTaxable: out.reduce((a, x) => a + BigInt(x.taxable), 0n).toString(), outputTax: outputTax.toString(),
      itcInBooks: rec.totals.books!, itcClaimable: rec.totals.claimable!, itcHeld: (BigInt(rec.totals.books!) - BigInt(rec.totals.claimable!) - BigInt(rec.totals.ineligible!)).toString(),
      itcIneligible: rec.totals.ineligible!, itcReversed: adj.reversed.toString(), itcReclaimed: adj.reclaimed.toString(), netItc: itc.toString(),
      netPayable: (outputTax - itc).toString(), glOutput: (-movement(gl, isGstOutput, range)).toString(), glInput: movement(gl, isGstInput, range).toString() } };
  }

  // ---------------------------------------------------------------- returns (FIN-TAX-04)
  /** Prepare (or amend) a return from the books. It is never "filed" until an acknowledgement is recorded. */
  async prepareReturn(tenant: string, book: string, principal: string, form: Form, period: string) {
    periodRange(period);
    if (form === "26Q" && !/^\d{4}-Q[1-4]$/.test(period)) throw new TaxError("bad_period", "26Q is quarterly: YYYY-Q1..Q4 (Q1 = April to June)", 400);
    if (form !== "26Q" && !/^\d{4}-\d{2}$/.test(period)) throw new TaxError("bad_period", `${form} is monthly: YYYY-MM`, 400);
    const c = await this.compute(tenant, book, form, period);
    const contentHash = sha256(canonical(c));
    const returnId = stableId("tax-return", `${tenant}/${book}/${form}/${period}`);
    const s = await this.run(tenant, book, principal, "tax.prepare", async (st) => {
      const r = st.returns.get(returnId), last = r?.versions.at(-1);
      if (last && last.contentHash === contentHash && !["returned", "rejected", "superseded"].includes(last.status)) return [];
      if (last?.status === "submitted") throw new TaxError("awaiting_acknowledgement", `version ${last.version} is submitted: record its acknowledgement or rejection first`);
      const version = (last?.version ?? 0) + 1;
      return [{ type: "TaxReturnPrepared", data: { returnId, bookId: book, form, period, version, supersedes: last ? last.version : null, contentHash, totals: c.totals } }];
    });
    return { ...this.returnView(s.returns.get(returnId)!), content: c };
  }

  private async onReturn(tenant: string, book: string, principal: string, action: string, returnId: string, f: (r: TaxReturn, v: ReturnVersion) => Promise<{ type: string; data: unknown }[]>) {
    const s = await this.run(tenant, book, principal, action, async (st) => {
      const r = st.returns.get(returnId);
      if (!r) throw new TaxError("no_return", `no return ${returnId}`, 404);
      return f(r, r.versions.at(-1)!);
    });
    return this.returnView(s.returns.get(returnId)!);
  }
  /** Review: someone other than the preparer approves it or returns it with a note. */
  review(tenant: string, book: string, principal: string, returnId: string, decision: "approved" | "returned", note: string | null) {
    return this.onReturn(tenant, book, principal, "tax.approve", returnId, async (_r, v) => {
      if (v.status !== "prepared") throw new TaxError("not_open", `version ${v.version} is ${v.status}`);
      if (await this.same(tenant, v.preparedBy, principal)) throw new TaxError("same_person", `${v.preparedBy} prepared this return; another person reviews it`, 403);
      if (decision === "returned" && !note) throw new TaxError("reason_required", "say what to change", 400);
      return [{ type: "TaxReturnReviewed", data: { returnId, version: v.version, decision, note } }];
    });
  }
  /** Submission is recorded; the return stays unfiled until the portal's acknowledgement. Books must still agree with it. */
  submit(tenant: string, book: string, principal: string, returnId: string, channel: string) {
    return this.onReturn(tenant, book, principal, "tax.approve", returnId, async (r, v) => {
      if (v.status !== "approved") throw new TaxError("not_approved", `version ${v.version} is ${v.status}: only an approved return is submitted`);
      const now = sha256(canonical(await this.compute(tenant, book, r.form, r.period)));
      if (now !== v.contentHash) throw new TaxError("books_changed", "the books changed since this return was prepared: prepare it again (a new version) and have it reviewed");
      return [{ type: "TaxReturnSubmitted", data: { returnId, version: v.version, channel } }];
    });
  }
  acknowledge(tenant: string, book: string, principal: string, returnId: string, a: { ackNo: string; ackDate: string; documentHash?: string | null }) {
    return this.onReturn(tenant, book, principal, "tax.prepare", returnId, async (_r, v) => {
      if (v.status === "filed" && v.ackNo === a.ackNo) return [];
      if (v.status !== "submitted") throw new TaxError("not_submitted", `version ${v.version} is ${v.status}: an acknowledgement follows a submission`);
      return [{ type: "TaxReturnAcknowledged", data: { returnId, version: v.version, ackNo: a.ackNo, ackDate: a.ackDate, documentHash: a.documentHash ?? null } }];
    });
  }
  /** The portal refused it: the return stays unfiled and a case is raised. */
  async reject(tenant: string, book: string, principal: string, returnId: string, reason: string) {
    const view = await this.onReturn(tenant, book, principal, "tax.prepare", returnId, async (_r, v) => {
      if (v.status !== "submitted") throw new TaxError("not_submitted", `version ${v.version} is ${v.status}`);
      return [{ type: "TaxReturnRejected", data: { returnId, version: v.version, reason } }];
    });
    await this.raiseCase(tenant, book, principal, { kind: "return_rejected", ref: `${returnId}@${view.latest.version}`, detail: `${view.form} ${view.period} v${view.latest.version} rejected: ${reason}` });
    return view;
  }

  returnView(r: TaxReturn) {
    const latest = r.versions.at(-1)!;
    const filed = [...r.versions].reverse().find((v) => v.status === "filed") ?? null;
    const prior = latest.supersedes ? r.versions.find((v) => v.version === latest.supersedes) ?? null : null;
    // FIN-TAX-04: an amendment shows what changed against the version before it, key by key.
    const delta = prior ? Object.fromEntries([...new Set([...Object.keys(prior.totals), ...Object.keys(latest.totals)])]
      .map((k) => [k, (BigInt(latest.totals[k] ?? "0") - BigInt(prior.totals[k] ?? "0")).toString()])) : null;
    return { ...r, latest, filed: filed !== null, filedVersion: filed, status: latest.status, delta };
  }
  async returns(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    return [...(await this.bookState(tenant, book)).returns.values()].map((r) => this.returnView(r));
  }

  // ---------------------------------------------------------------- TDS (FIN-TAX-03)
  /** Ext step of a committed deposit: the challan, under the stream lock. */
  async recordChallan(tx: TransactionSql, ctx: { tenant: string; book: string; principal: string; planId: string }, p: Omit<EventData<"TdsChallanRecorded">, "bookId" | "planId">) {
    await this.run(ctx.tenant, ctx.book, ctx.principal, "read", async (s) => {
      const same = s.challans.find((c) => c.bsr === p.bsr && c.challanNo === p.challanNo && c.depositedOn === p.depositedOn);
      if (same && same.journalId === p.journalId) return [];   // the same deposit replayed
      if (same)
        throw new TaxError("duplicate_challan", `challan ${p.bsr}/${p.challanNo} of ${p.depositedOn} is already recorded`);
      return [{ type: "TdsChallanRecorded", data: { ...p, bookId: ctx.book, planId: ctx.planId } }];
    }, tx);
    return `recorded challan ${p.bsr}/${p.challanNo}`;
  }

  /** The TDS register: deductions and deposits by month and section, with what is outstanding and late. */
  async tdsRegister(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const gl = await this.d.gl.state(tenant, book);
    const { deductions, deposits } = tdsLedger(gl);
    const today = this.d.clock();
    const months = new Map<string, { period: string; section: string; deducted: bigint; deposited: bigint }>();
    for (const x of deductions) { const k = `${x.period}|${x.section}`; const m = months.get(k) ?? { period: x.period, section: x.section, deducted: 0n, deposited: 0n }; m.deducted += BigInt(x.tds); months.set(k, m); }
    for (const x of deposits) { const k = `${x.period}|${x.section}`; const m = months.get(k) ?? { period: x.period, section: x.section, deducted: 0n, deposited: 0n }; m.deposited += BigInt(x.amount); months.set(k, m); }
    const rows = [...months.values()].sort((a, b) => a.period.localeCompare(b.period) || a.section.localeCompare(b.section)).map((m) => {
      const due = tdsDueDate(m.period), outstanding = m.deducted - m.deposited;
      return { period: m.period, section: m.section, deducted: m.deducted.toString(), deposited: m.deposited.toString(), outstanding: outstanding.toString(), dueDate: due, late: outstanding > 0n && today > due };
    });
    return { rows, deductions, deposits, challans: (await this.bookState(tenant, book)).challans };
  }

  /** A party's PAN and GSTIN in force on a date. */
  async partyTax(tenant: string, partyId: string, date: string) {
    const p = await this.d.parties.get(tenant, partyId, date);
    return { name: p?.name ?? partyId, pan: p?.taxStatus?.pan ?? null, gstin: p?.taxStatus?.gstin ?? null, section: p?.taxStatus?.tdsSection ?? null };
  }

  async view(tenant: string, book: string, principal: string) {
    await this.d.guard.permit(tenant, principal, "read", { book });
    const s = await this.bookState(tenant, book);
    return { cases: [...s.cases.values()], imports: s.imports.map((i) => ({ importId: i.importId, period: i.period, lines: i.lines.length, contentHash: i.contentHash })),
      decisions: [...s.decisions].map(([journalId, d]) => ({ journalId, ...d })), returns: [...s.returns.values()].map((r) => this.returnView(r)) };
  }
}

/** Credit reversed (a debit to ITCREV against GST input) and re-availed in a date range (FIN-TAX-02). */
export function itcAdjustments(s: BookState, range: { from: string; to: string }) {
  let reversed = 0n, reclaimed = 0n, utilised = 0n;
  for (const [, j] of live(s)) {
    if (j.txnDate < range.from || j.txnDate > range.to) continue;
    for (const l of j.lines) if (l.accountId === ITC_REVERSED && l.dimensions?.[ITC_DIM]) { const a = BigInt(l.amount); if (a > 0n) reversed += a; else reclaimed += -a; }
    // Credit set off against output tax (the monthly utilisation entry): a credit to GST input in a journal that debits GST output.
    if (j.lines.some((l) => isGstOutput(s.accounts.get(l.accountId)) && BigInt(l.amount) > 0n))
      for (const l of j.lines) if (isGstInput(s.accounts.get(l.accountId)) && BigInt(l.amount) < 0n && !l.dimensions?.[ITC_DIM]) utilised += -BigInt(l.amount);
  }
  return { reversed, reclaimed, utilised };
}
export { TDS_PAYABLE };
