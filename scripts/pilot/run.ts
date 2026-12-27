/**
 * Pilot: run a production-shaped company through a quarter on a live Kuber stack and check every result
 * against the generator's independent reference ledger.
 *
 *   scripts/pilot/run.sh [--until setup|jul|aug|sep] [--tenant <id>]
 *
 * People (each with a real passkey; nobody approves their own work):
 *   Asha Rao (owner, superuser) · Vikram Iyer (controller) · Neha Kulkarni (treasurer) · Rohan Das (accountant, staff) · Farah Khan (auditor)
 * Per month: Rohan records invoices and bills, Vikram approves them; Rohan imports the bank statement, Vikram decides
 * the review queue (staff may not decide drafts); Rohan prepares the bank reconciliation, Neha certifies it; Rohan works the close checklist
 * and substantiations, Vikram approves them, and Asha (superuser) certifies the close. Farah, read-only, checks the trial balance, statements and evidence.
 *
 * Writes requirements/evidence/pilot-<commit>.json and .md. Exit 0 only when every check passed.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPANY, CUSTOMERS, DEPRECIATION, EXPORT, EXTRA_ACCOUNTS, GROUP, R, VENDORS, generate, type Month, type Paise } from "./generator.ts";
import { CoreError, Operator } from "./client.ts";

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const UNTIL = opt("until") ?? "sep";
const T = opt("tenant") ?? `${COMPANY.tenant}-${Date.now().toString(36)}`, B = COMPANY.book;
const ROOT = join(import.meta.dirname, "..", "..");
const git = (...a: string[]) => { try { return execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim(); } catch { return "unknown"; } };

// ------------------------------------------------------------------ the record of the run
interface Check { area: string; name: string; ok: boolean; detail: string }
const checks: Check[] = [], log: string[] = [];
const say = (s: string) => { log.push(s); console.log(s); };
const check = (area: string, name: string, ok: boolean, detail = "") => { checks.push({ area, name, ok, detail }); console.log(`  ${ok ? "PASS" : "FAIL"}  ${area} · ${name}${detail ? ` — ${detail}` : ""}`); return ok; };
const proposals: { month: string; narration: string; proposed: string; truth: string; confidence: number | null; source: string | null }[] = [];
const stats = { classified: 0, proposedRight: 0, suspense: 0, corrected: 0, autoPosted: 0, draftsDecided: 0 };
/** Invoice and bill numbers to the journal that posted them: a settling line names the journal (bill-wise). */
const journalOf = new Map<string, string>();
let scheduleId = "";
let octRec: { id: string; hash: string } | null = null;
/** The reference ledger to substantiate against, when it differs from the generator's month-end (after a correction). */
const referenceFor = new Map<string, Map<string, Paise>>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rupees = (p: Paise) => R(p);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const pilot = generate();
const asha = new Operator(T, "Asha Rao"), vikram = new Operator(T, "Vikram Iyer"), neha = new Operator(T, "Neha Kulkarni"), rohan = new Operator(T, "Rohan Das"), farah = new Operator(T, "Farah Khan");

/** Until nothing changes: the bus has delivered and the read models have caught up. */
async function quiet(label: string) {
  let last = "", same = 0;
  for (let i = 0; i < 120; i++) {
    const [drafts, journals, tb] = await Promise.all([rohan.get("/drafts?limit=200"), farah.get(`/books/${B}/journals?limit=1`), farah.get(`/books/${B}/reports/trial-balance`)]);
    const sig = JSON.stringify([drafts.length, journals[0]?.seq ?? 0, tb.basis?.lag ?? null]);
    if (sig === last && (tb.basis?.lag ?? 0) === 0) { if (++same >= 2) return; } else same = 0;
    last = sig; await sleep(500);
  }
  throw new Error(`${label}: the read models did not settle`);
}

/** Trial balance as Kuber reports it (debit positive), from the auditor's read. */
async function trialBalance(asOf: string) {
  const tb = await farah.get(`/books/${B}/reports/trial-balance?asOf=${asOf}`);
  const out = new Map<string, Paise>();
  for (const r of tb.rows as { accountId: string; amount: string; section: string }[]) out.set(r.accountId, (r.section === "Dr" ? 1n : -1n) * BigInt(r.amount));
  return { map: out, totals: tb.totals as Record<string, string>, basis: tb.basis };
}
function compareLedger(area: string, asOf: string, actual: Map<string, Paise>, expected: Map<string, Paise>) {
  const keys = new Set([...actual.keys(), ...[...expected].filter(([, v]) => v !== 0n).map(([k]) => k)]);
  const diffs: string[] = [];
  for (const k of [...keys].sort()) {
    const a = actual.get(k) ?? 0n, e = expected.get(k) ?? 0n;
    if (a !== e) diffs.push(`${k}: Kuber ${rupees(a)}, reference ${rupees(e)}`);
  }
  check(area, `trial balance at ${asOf} equals the reference ledger, account by account, to the paisa`, diffs.length === 0, diffs.length ? diffs.slice(0, 6).join("; ") : `${keys.size} accounts`);
}

// ------------------------------------------------------------------ setup
async function setup() {
  say(`\n== Setup: workspace ${T}`);
  await asha.register();
  check("identity", "the first passkey of an empty workspace makes its owner", /^superuser:/.test(asha.principal!), asha.principal!);
  for (const [op, role] of [[vikram, "controller"], [neha, "treasurer"], [rohan, "staff"], [farah, "auditor"]] as const) {
    const inv = await asha.post("/members/invitations", { role, displayName: op.displayName });
    await op.register(inv.token);
  }
  const members = await asha.get("/members");
  check("identity", "five people, each with a passkey and a distinct principal", members.filter((m: { status: string }) => m.status === "active").length === 5,
    members.map((m: { principal: string; role: string }) => `${m.principal} (${m.role})`).join(", "));

  await asha.post("/books", { bookId: B, entityId: COMPANY.entityId, entityType: "company" });
  const fw0 = await vikram.get(`/books/${B}/framework`);
  check("books", "a new company book starts without a framework and says so", fw0.framework === "unspecified" && fw0.mapped === false);
  await vikram.post(`/books/${B}/framework`, { framework: COMPANY.framework, reason: "Schedule III, Division I company" });
  check("books", "the controller sets the framework; statements can now be mapped", (await farah.get(`/books/${B}/framework`)).mapped === true);
  for (const a of EXTRA_ACCOUNTS) await asha.post(`/books/${B}/accounts`, { ...a, isControl: false, isCashLike: false, requiredDims: [] });
  for (const [id, name] of CUSTOMERS) await vikram.post("/parties", { partyId: id, entityId: COMPANY.entityId, kind: "customer", name });
  for (const [id, name] of VENDORS) await vikram.post("/parties", { partyId: id, entityId: COMPANY.entityId, kind: "vendor", name });
  check("master data", "six customers and four vendors registered in the party master", (await rohan.get("/parties")).length === CUSTOMERS.length + VENDORS.length);

  // Opening position on 30 June: the bank balance, the shares of the subsidiary and the term loan, against opening equity.
  // Amounts in the account's natural sign: an asset's debit balance, a liability's credit balance, both positive.
  for (const [acc, amt] of [["BANK", 184250000n], ["INVEST", GROUP.subsidiary.costPaise], ["LOANS", 150000000n]] as const) {
    await asha.post(`/books/${B}/opening-balances`, { accountId: acc, amount: R(amt), asOf: COMPANY.openingDate });
  }
  // The company has no credit card: the seed's CARD account is closed so the close does not wait on a card statement.
  await vikram.post(`/books/${B}/accounts/CARD/close`, { reason: "the company has no credit card" });
  // FIN-GL-02: depreciation as a recurring journal. Rohan prepares it, Vikram approves it once; it then posts itself.
  const sched = await rohan.post(`/books/${B}/schedules`, { name: "Depreciation on computers", kind: "recurring", start: "2026-07-01", end: "2026-09-30",
    lines: [{ accountId: "DEPN", debit: R(DEPRECIATION) }, { accountId: "ACCDEP", credit: R(DEPRECIATION) }] });
  const approve = await rohan.post(`/books/${B}/ops/schedule_approve`, { scheduleId: sched.scheduleId });
  await vikram.commit(approve.planId, approve.hash);
  const approved = await farah.get(`/schedules/${sched.scheduleId}`);
  check("ledger", "a recurring depreciation schedule, prepared by the accountant, is approved once by the controller", approved.status === "approved" && approved.approvedBy === vikram.principal,
    `${approved.status} by ${approved.approvedBy}; occurrences ${approved.occurrences.filter((o: { kind: string }) => o.kind === "post").map((o: { dueOn: string }) => o.dueOn).join(", ")}`);
  scheduleId = sched.scheduleId;
  const reg = await neha.post(`/books/${B}/bank/accounts`, COMPANY.bank);
  check("bank", "the treasurer registers the current account; the number is shown masked only", reg.masked === "XXXXXXXXXX3377", reg.masked);
  await quiet("setup");
}

// ------------------------------------------------------------------ one month
async function month(m: Month, index: number) {
  say(`\n== ${m.label} 2026: ${m.vouchers.length} vouchers, ${m.bankLines.length} statement lines`);

  // 1. Invoices, bills and journals: Rohan prepares, Vikram approves (maker-checker).
  for (const v of m.vouchers) {
    const input = { voucherType: v.voucherType, date: v.date, narration: v.narration, reference: v.reference,
      lines: v.lines.map((l) => ({ account: l.account, ...(l.debit ? { debit: R(l.debit) } : {}), ...(l.credit ? { credit: R(l.credit) } : {}), ...(l.party ? { party: l.party } : {}),
        ...(l.bill ? { bill: journalOf.get(l.bill) ?? l.bill } : {}) })) };
    const plan = await rohan.post(`/books/${B}/ops/journal`, input);
    if (plan.blocked) { check("vouchers", `${v.key} can be posted`, false, plan.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string; detail?: string }) => `${c.label}${c.detail ? `: ${c.detail}` : ""}`).join("; ")); continue; }
    await vikram.commit(plan.planId, plan.hash);
    if ((v.voucherType === "sales" || v.voucherType === "purchase") && v.reference) journalOf.set(v.reference, plan.journals[0].journalId);
  }
  await quiet(`${m.label} vouchers`);
  // The month's recurring journals post when the controller runs the schedules at the month end; a second run posts nothing.
  const run1 = await vikram.post(`/books/${B}/schedules/run`, { asOf: m.to });
  const run2 = await vikram.post(`/books/${B}/schedules/run`, { asOf: m.to });
  check("ledger", `${m.label}: the recurring depreciation posts once at the month end, and a second run posts nothing`, run1.posted.length === 1 && run2.posted.length === 0,
    `first run ${run1.posted.length}, second run ${run2.posted.length}${run1.exceptions?.length ? `; exceptions ${JSON.stringify(run1.exceptions).slice(0, 200)}` : ""}`);
  await quiet(`${m.label} schedules`);

  // 2. The bank statement.
  const imp = await rohan.call("POST", `/books/${B}/bank/statements`, { bankAccountId: COMPANY.bank.bankAccountId, csv: m.statementCsv,
    declared: { opening: R(m.opening), closing: R(m.closing) }, periodFrom: m.from, periodTo: m.to }, { allow: [202] });
  check("bank", `${m.label} statement verified: identity from its header, balances continuous, declared opening and closing agree`, imp.status === 201 && imp.body.status === "verified",
    `status ${imp.body.status}; ${imp.body.rows} rows, ${imp.body.accepted} accepted${imp.body.problems?.length ? `; ${imp.body.problems.join("; ")}` : ""}`);
  if (index === 0) {
    const again = await rohan.call("POST", `/books/${B}/bank/statements`, { bankAccountId: COMPANY.bank.bankAccountId, csv: m.statementCsv, periodFrom: m.from, periodTo: m.to }, { allow: [202] });
    check("bank", "the same July statement uploaded twice is recognised and adds nothing", again.body.duplicate === true, JSON.stringify({ status: again.status, duplicate: again.body.duplicate }));
  }
  await quiet(`${m.label} statement`);

  // 3. Review queue: Vikram (controller) decides each draft with the account a careful accountant would choose (the generator's ground truth).
  const unmatched: string[] = [];
  for (let round = 0; round < 3; round++) {
    const drafts = await vikram.get("/drafts?limit=200");
    if (!drafts.length) break;
    for (const d of drafts) {
      const p = d.proposal as { narration: string; accountId: string; txnDate: string };
      const line = m.bankLines.find((l) => l.narration === p.narration && l.date === p.txnDate) ?? pilot.months.flatMap((x) => x.bankLines).find((l) => l.narration === p.narration);
      if (!line) { unmatched.push(p.narration); continue; }
      stats.classified++;
      const unknown = line.date === pilot.unknownLine.date && line.amount === -pilot.unknownLine.amount;
      const target = unknown ? "SUSPENSE" : line.truth.account;
      if (p.accountId === target) stats.proposedRight++;
      proposals.push({ month: m.label, narration: p.narration, proposed: p.accountId, truth: target, confidence: (d.decision as { confidence?: number })?.confidence ?? null, source: (d.proposal as { source?: string }).source ?? (d.decision as { reasons?: string[] })?.reasons?.join("; ") ?? null });
      if (p.accountId === "SUSPENSE") stats.suspense++;
      const body = p.accountId === target ? {} : { accountId: target, correction: { codes: ["wrong_account"], text: `${line.truth.note}: ${target}` } };
      if (p.accountId !== target) stats.corrected++;
      const r = await vikram.call("POST", `/drafts/${d.draft_id}/approve`, body, { allow: [403, 409, 422] });
      if (r.status === 403 && (r.body as { error?: string }).error === "step_up_required") {
        // Above the approval limit: the decision is a signed command; Vikram (controller) signs it.
        const o = await vikram.post("/signing/options", { action: "draft.approve", draftId: d.draft_id, ...(body.accountId ? { accountId: body.accountId } : {}) });
        await vikram.post(`/drafts/${d.draft_id}/approve`, { ...body, assertion: vikram.key.get(o.options) });
      } else if (r.status >= 400) {
        check("review", `draft "${p.narration}" can be decided`, false, `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
        continue;
      }
      stats.draftsDecided++;
    }
    await quiet(`${m.label} review`);
  }
  if (unmatched.length) check("review", "every draft corresponds to a statement line", false, unmatched.slice(0, 4).join(" | "));

  // 5. Books against the reference ledger.
  const tb = await trialBalance(m.to);
  check("ledger", `${m.label}: debits equal credits`, tb.totals["Total debits"] === tb.totals["Total credits"], `${tb.totals["Total debits"]} / ${tb.totals["Total credits"]}`);
  compareLedger("ledger", m.to, tb.map, pilot.expected[index]!);

  const bankRec = await reconcile(m, m.label === "Sep" ? pilot.outstandingAtQuarterEnd.reduce((x, o) => x + o.amount, 0n) : 0n);

  // 7. Close: Vikram creates the checklist (Rohan owns the tasks), Rohan evidences them, Vikram certifies.
  await closeMonth(m, tb.map, bankRec);
}

/** Rohan prepares the bank reconciliation at the month end, Neha certifies it with her passkey; returns the reference the close cites. */
async function reconcile(m: Month, expectOutstanding: Paise): Promise<{ id: string; hash: string } | null> {
  const rec = await farah.get(`/books/${B}/bank/reconciliations/${COMPANY.bank.bankAccountId}?periodEnd=${m.to}`);
  check("bank", `${m.label}: bank ${R(m.closing)} less outstanding ${R(expectOutstanding)} equals books; difference exactly zero`,
    rec.differenceZero === true && BigInt(rec.bankBalance ?? "-1") === m.closing, `bank ${rec.bankBalance}, books ${rec.bookBalance}, difference ${rec.difference}, outstanding ${rec.outstandingCount}${rec.problems?.length ? `; ${rec.problems.join("; ")}` : ""}`);
  if (!rec.certifiable) { check("bank", `${m.label}: reconciliation certifiable`, false, (rec.problems ?? []).join("; ")); return null; }
  const plan = await rohan.post(`/books/${B}/bank/reconciliations`, { bankAccountId: COMPANY.bank.bankAccountId, periodEnd: m.to });
  const o = await neha.post("/signing/options", { action: "plan.commit", planId: plan.planId, hash: plan.hash });
  await neha.post(`/books/${B}/bank/certify`, { planId: plan.planId, hash: plan.hash, assertion: neha.key.get(o.options) });
  const certs = await farah.get(`/books/${B}/bank/reconciliations?account=${COMPANY.bank.bankAccountId}`);
  const c = certs.find((x: { periodEnd: string; status: string }) => x.periodEnd === m.to && x.status === "certified");
  check("bank", `${m.label}: reconciliation certified by the treasurer's passkey, prepared by someone else`, !!c && c.certifiedBy === neha.principal && c.preparedBy === rohan.principal, c ? `${c.preparedBy} → ${c.certifiedBy}, version ${c.version}` : "no certification");
  await quiet(`${m.label} reconciliation`);
  return c ? { id: c.reconciliationId, hash: c.contentHash } : null;
}

async function closeMonth(m: Month, tb: Map<string, Paise>, bankRec: { id: string; hash: string } | null) {
  const made = await vikram.call("POST", `/books/${B}/close/checklists`, { periodEnd: m.to, defaultOwner: rohan.principal }, { allow: [409] });
  if (made.status === 409 && !/exists/.test(JSON.stringify(made.body))) throw new CoreError(409, made.body, `checklist: ${JSON.stringify(made.body)}`);
  let status = await farah.get(`/books/${B}/close/${m.to}`);
  const applicable = status.checklist.tasks.filter((t: { applicable: boolean }) => t.applicable);
  say(`  close ${m.to}: ${applicable.length} applicable task(s): ${applicable.map((t: { taskId: string }) => t.taskId).join(", ")}`);
  // Supporting documents, produced from the books as an accountant would (ageing, payroll, GST computation).
  const docs: Record<string, string> = {
    ar: `AR control ${R(tb.get("DEBTORS") ?? 0n)} agreed to customer balances at ${m.to}`,
    ap: `AP control ${R(-(tb.get("CREDITORS") ?? 0n))} agreed to supplier balances at ${m.to}`,
    payroll: `Payroll ${m.label} 2026: bank transfer agreed to the salary register (14 employees)`,
    tax: `GST output ${R(-(tb.get("GSTOUT") ?? 0n))}, input ${R(tb.get("GSTIN") ?? 0n)}, TDS receivable ${R(tb.get("TDSREC") ?? 0n)} agreed to returns at ${m.to}`,
    accruals: `No accruals or prepayments outstanding at ${m.to}: reviewed`,
  };
  for (let pass = 0; pass < 4; pass++) {
    status = await farah.get(`/books/${B}/close/${m.to}`);
    const open = status.checklist.tasks.filter((t: { applicable: boolean; state: string }) => t.applicable && t.state === "open");
    if (!open.length) break;
    for (const t of open) {
      if ((t.dependsOn ?? []).some((dep: string) => status.checklist.tasks.find((x: { taskId: string; state: string; applicable: boolean }) => x.taskId === dep && x.applicable && x.state !== "done"))) continue;
      let evidence: { kind: string; id: string; hash: string }[];
      if (t.evidenceKinds.includes("bank_reconciliation")) {
        if (!bankRec) { check("close", `${m.label}: bank task has a certified reconciliation to cite`, false); continue; }
        evidence = [{ kind: "bank_reconciliation", ...bankRec }];
      } else if (t.evidenceKinds.includes("suspense_roll_forward")) {
        const kind = "suspense_roll_forward";
        const e = await rohan.get(`/books/${B}/close/evidence/${kind}?periodEnd=${m.to}`);
        if (!e.balanced) check("suspense", `${m.label}: suspense roll-forward balances`, false, JSON.stringify(e.rollForward));
        evidence = [{ kind, id: e.ref.id, hash: e.ref.hash }];
      } else if (t.evidenceKinds.includes("fx_revaluation")) {
        const kind = "fx_revaluation";
        const e = await rohan.get(`/books/${B}/close/evidence/${kind}?periodEnd=${m.to}`);
        if (!e.revalued) check("fx", `${m.label}: foreign-currency balances are at the closing rate`, false, JSON.stringify(e.rows));
        evidence = [{ kind, id: e.ref.id, hash: e.ref.hash }];
      } else {
        const text = docs[t.taskId] ?? `${t.taskId} reviewed at ${m.to}`;
        const doc = await rohan.post(`/books/${B}/close/documents`, { name: `${t.taskId}-${m.to}.txt`, contentBase64: Buffer.from(text).toString("base64"), periodEnd: m.to });
        evidence = [{ kind: "document", id: doc.documentId ?? doc.id, hash: doc.sha256 ?? doc.hash ?? sha256(text) }];
      }
      const r = await rohan.call("POST", `/books/${B}/close/${m.to}/tasks/${t.taskId}/complete`, { evidence }, { allow: [400, 409, 422] });
      if (r.status >= 400) { check("close", `${m.label}: task ${t.taskId} completes`, false, JSON.stringify(r.body).slice(0, 300)); continue; }
      const plan = r.body.plan ?? r.body;
      if (plan.planId) await vikram.commit(plan.planId, plan.hash);
    }
    await quiet(`${m.label} close tasks`);
  }
  // Substantiate every balance-sheet account the close asks for: Rohan prepares, Vikram approves.
  const accounts: { account_id: string; nature: string; is_control?: boolean }[] = await farah.get(`/books/${B}/accounts`);
  const reference = referenceFor.get(m.to) ?? pilot.expected[pilot.months.indexOf(m)]!;
  status = await farah.get(`/books/${B}/close/${m.to}`);
  const wanted = (status.blockers as string[]).map((b) => /^substantiation of (\S+) is (missing|stale)/.exec(b)?.[1]).filter((x): x is string => !!x);
  for (const acc of wanted) {
    const a = accounts.find((x) => x.account_id === acc);
    const natural = (a?.nature === "asset" || a?.nature === "expense" ? 1n : -1n) * (reference.get(acc) ?? 0n);
    let body: Record<string, unknown> = {};
    if (acc === "BANK") body = { evidence: bankRec ? [{ kind: "bank_reconciliation", ...bankRec }] : [] };
    else if (!a?.is_control) {
      // The independent source: the lender's loan statement, the GST portal's ledger, the opening balance sheet.
      const text = `${acc} per independent source at ${m.to}: ${R(natural)}`;
      const doc = await rohan.post(`/books/${B}/close/documents`, { name: `${acc}-${m.to}-source.txt`, contentBase64: Buffer.from(text).toString("base64"), periodEnd: m.to });
      body = { sourceBalance: R(natural), evidence: [{ kind: "document", id: doc.documentId ?? doc.id, hash: doc.sha256 ?? doc.hash }] };
    }
    const plan = await rohan.post(`/books/${B}/close/${m.to}/substantiations/${acc}`, body);
    if (plan.blocked) { check("close", `${m.label}: ${acc} substantiated`, false, plan.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string; detail?: string }) => `${c.label}${c.detail ? `: ${c.detail}` : ""}`).join("; ").slice(0, 300)); continue; }
    await vikram.commit(plan.planId, plan.hash);
  }
  if (wanted.length) say(`  substantiated: ${wanted.join(", ")}`);
  await quiet(`${m.label} substantiation`);
  status = await farah.get(`/books/${B}/close/${m.to}`);
  const notDone = status.checklist.tasks.filter((t: { applicable: boolean; state: string }) => t.applicable && t.state !== "done");
  check("close", `${m.label}: every applicable close task done with evidence`, notDone.length === 0, notDone.map((t: { taskId: string; state: string }) => `${t.taskId} ${t.state}`).join(", "));
  if (status.blockers?.length) say(`  blockers: ${JSON.stringify(status.blockers).slice(0, 600)}`);
  const plan = await rohan.call("POST", `/books/${B}/close/${m.to}/certify`, {}, { allow: [409, 422] });
  if (plan.status >= 400 || plan.body.blocked) { check("close", `${m.label}: close can be certified`, false, JSON.stringify(plan.body.checks?.filter((c: { ok: boolean }) => !c.ok) ?? plan.body).slice(0, 500)); return; }
  await asha.commit(plan.body.planId, plan.body.hash);              // certify_close is a superuser's approval (FIN-CLS)
  await quiet(`${m.label} close`);
  const after = await farah.get(`/books/${B}/close/${m.to}`);
  check("close", `${m.label}: close certified with the owner's passkey (a superuser), prepared by someone else`, !!after.certified && after.certified.certifiedBy === asha.principal, after.certified ? `version ${after.certified.version} by ${after.certified.certifiedBy}` : "not certified");
}

// ------------------------------------------------------------------ the quarter end
async function quarterEnd() {
  say("\n== Quarter end: statements, controls and evidence (Farah, auditor)");
  const bundle = await farah.get(`/books/${B}/statements?from=2026-07-01&to=2026-09-30`);
  const bs = bundle.statements.balanceSheet, pl = bundle.statements.profitAndLoss;
  check("statements", "balance sheet and P&L are produced (preliminary: the layout is illustrative until a CA approves it)", bs.columns[0].status !== "unavailable" && pl.columns[0].status !== "unavailable", `${bs.columns[0].status} / ${pl.columns[0].status}`);
  const failed = [...bs.checks, ...pl.checks].filter((c: { ok: boolean }) => !c.ok);
  check("statements", "the statements' own checks pass (balance sheet balances, P&L ties to reserves)", failed.length === 0, failed.map((c: { label: string }) => c.label).join("; "));
  const e = pilot.expected[2]!;
  // Every expense account of the chart, not a list kept by hand.
  const income = -(e.get("FEES") ?? 0n), expense = EXTRA_ACCOUNTS.filter((a) => a.nature === "expense").reduce((a, k) => a + (e.get(k.accountId) ?? 0n), 0n);
  const pnl = await farah.get(`/books/${B}/reports/profit-and-loss?from=2026-07-01&to=2026-09-30`);
  const surplus = Object.entries(pnl.totals as Record<string, string>).find(([k]) => /surplus|profit/i.test(k))?.[1];
  check("statements", `quarter result equals the reference: income ${R(income)} less expenses ${R(expense)} = ${R(income - expense)}`, surplus !== undefined && BigInt(surplus) === income - expense, `Kuber ${surplus === undefined ? "none" : R(BigInt(surplus))}`);

  const v = await farah.get(`/books/${B}/verify`);
  check("integrity", "the hash chain of the book verifies intact", v.intact === true && v.firstBrokenJournal === null, JSON.stringify(v).slice(0, 200));
  const journals: { journal_id: string }[] = [];
  for (let before: number | undefined; ;) { const page = await farah.get(`/books/${B}/journals?limit=200${before ? `&before=${before}` : ""}`); journals.push(...page); if (page.length < 200) break; before = page.at(-1).seq; }
  let missing = 0;
  for (const j of journals) { const ev = await farah.get(`/evidence?q=${encodeURIComponent(j.journal_id)}`); if (!ev.length) missing++; }
  check("evidence", "every posted journal has an evidence record, found by its journal id", missing === 0, `${journals.length} journals, ${missing} without`);
  const cls = await farah.get(`/books/${B}/close/closes`);
  check("close", "three monthly closes certified for the quarter", cls.filter((c: { status: string }) => c.status === "certified").length === 3, cls.map((c: { periodEnd: string; status: string }) => `${c.periodEnd} ${c.status}`).join(", "));
  // After the quarter: the August debit is explained and resolved today; the closed quarter keeps its position.
  const items = await rohan.get(`/books/${B}/suspense/items?status=open`);
  const item = items.find((x: { amount: string }) => BigInt(x.amount) === pilot.unknownLine.amount);
  if (check("suspense", "the unknown August debit is still an open suspense item, with its age", !!item, item ? `${item.ageDays} days old` : "not found")) {
    const plan = await rohan.post(`/books/${B}/ops/resolve_suspense`, { itemId: item.itemId, toAccount: pilot.unknownLine.resolveTo, note: "staff airport transfers (CabZone)" });
    await vikram.commit(plan.planId, plan.hash);
    await quiet("suspense resolution");
    const today = new Date().toISOString().slice(0, 10);
    const now = await trialBalance(today), sep = await trialBalance("2026-09-30");
    check("suspense", "resolved today: suspense clears into travel now, and the certified September position is unchanged",
      (now.map.get("SUSPENSE") ?? 0n) === 0n && now.map.get(pilot.unknownLine.resolveTo) === pilot.unknownLine.amount && sep.map.get("SUSPENSE") === pilot.unknownLine.amount,
      `today SUSPENSE ${R(now.map.get("SUSPENSE") ?? 0n)}, TRAVEL ${R(now.map.get("TRAVEL") ?? 0n)}; 30 Sep SUSPENSE ${R(sep.map.get("SUSPENSE") ?? 0n)}`);
  }
  const late = await rohan.call("POST", `/books/${B}/ops/journal`, { voucherType: "journal", date: "2026-08-15", narration: "Back-dated adjustment into a closed month",
    lines: [{ account: "TRAVEL", debit: "100" }, { account: "BANKCHG", credit: "100" }] }, { allow: [400, 409, 422] });
  check("close", "a back-dated entry into a certified month is refused", late.status >= 400 || late.body.blocked === true, late.body.blocked ? late.body.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string }) => c.label).join("; ") : `status ${late.status}`);
}

// ------------------------------------------------------------------ after the quarter
async function afterQuarter() {
  say("\n== October: a changed vendor bank account, the September cheque clears, September reopened and recertified");
  const o = pilot.october;

  // FIN-MDM-03: the landlord's bank details change. Payments to them are held until the change is verified and released by others.
  await vikram.post("/parties/vend-prestige/bank-changes", { bank: { accountNumber: "912020036615523", ifsc: "UTIB0000123", holderName: "Prestige Workspaces LLP" },
    source: "letter from the landlord dated 1 October 2026" });
  const held = await rohan.get("/parties/vend-prestige");
  check("master data", "a changed vendor bank account puts payments to that vendor on hold", !!held.openChange && held.openChange.status === "pending", JSON.stringify(held.openChange ?? null).slice(0, 160));

  // FIN-OPS-03: the owner halts autonomy for the book before the October statement: nothing posts on its own.
  await asha.post("/autonomy/halt", { reason: "vendor bank detail change under review; hold autonomous postings", book: B });
  const sw = await farah.get("/autonomy");
  check("controls", "the owner halts autonomy for the book (kill switch), and the state says who and why", sw.switches.some((x: { book: string | null; halted: boolean; setBy: string }) => x.book === B && x.halted && x.setBy === asha.principal),
    JSON.stringify(sw.switches).slice(0, 200));

  // The October statement: the cheque clears; the rent payment to the landlord waits on the hold.
  const imp = await rohan.call("POST", `/books/${B}/bank/statements`, { bankAccountId: COMPANY.bank.bankAccountId, csv: o.statementCsv,
    declared: { opening: R(o.opening), closing: R(o.closing) }, periodFrom: o.from, periodTo: o.to }, { allow: [202] });
  check("bank", "October statement verified", imp.status === 201 && imp.body.status === "verified", `status ${imp.body.status}${imp.body.problems?.length ? `; ${imp.body.problems.join("; ")}` : ""}`);
  await quiet("October statement");
  const drafts = await vikram.get("/drafts?limit=200");
  check("bank", "the September cheque clears its book entry from the statement: no draft, no second payment",
    !drafts.some((d: { proposal: { narration: string } }) => d.proposal.narration.includes("CHQ PAID")), drafts.map((d: { proposal: { narration: string } }) => d.proposal.narration).join(" | "));
  const aws = drafts.find((d: { proposal: { narration: string } }) => d.proposal.narration.includes("AWS"));
  check("controls", "with autonomy halted, a small known charge that would post on its own waits for a person, saying why",
    !!aws && JSON.stringify(aws.decision).includes("autonomy halted"), aws ? JSON.stringify(aws.decision.reasons ?? aws.decision).slice(0, 200) : "the AWS charge was not held as a draft");
  const rent = drafts.find((d: { proposal: { narration: string } }) => d.proposal.narration.includes("PRESTIGE"));
  if (check("review", "the rent payment to the landlord is proposed to creditors for that vendor", rent?.proposal.accountId === "CREDITORS", rent ? rent.proposal.accountId : "no draft")) {
    const refused = await vikram.call("POST", `/drafts/${rent.draft_id}/approve`, {}, { allow: [403, 409, 422] });
    check("master data", "approving a payment to a vendor with an unverified bank change is refused", refused.status >= 400 && /held|hold/i.test(JSON.stringify(refused.body)), `${refused.status} ${JSON.stringify(refused.body).slice(0, 200)}`);
    // Three people: Vikram recorded the change, Neha verifies it by call-back, Asha releases it.
    await neha.post(`/parties/vend-prestige/bank-changes/${held.openChange.changeId}/verify`, { method: "call_back", reference: "called the landlord's office on the number on file, 2 October" });
    await asha.call("POST", `/parties/vend-prestige/bank-changes/${held.openChange.changeId}/release`, {}, { stepUp: true });
    const ok = await vikram.call("POST", `/drafts/${rent.draft_id}/approve`, {}, { allow: [403, 409, 422] });
    check("master data", "after verification (treasurer) and release (owner) the payment is approved", ok.status < 400, `${ok.status} ${ok.status >= 400 ? JSON.stringify(ok.body).slice(0, 200) : ""}`);
  }
  for (const d of (await vikram.get("/drafts?limit=200")) as { draft_id: string; proposal: { narration: string; accountId: string } }[]) {
    const line = o.bankLines.find((l) => l.narration === d.proposal.narration);
    await vikram.post(`/drafts/${d.draft_id}/approve`, line && line.truth.account !== d.proposal.accountId ? { accountId: line.truth.account, correction: { codes: ["wrong_account"], text: line.truth.note } } : {});
  }
  await quiet("October review");
  await asha.post("/autonomy/resume", { reason: "bank detail change verified and released", book: B });
  check("controls", "autonomy resumes when the owner says so", !(await farah.get("/autonomy")).switches.some((x: { book: string | null; halted: boolean }) => x.book === B && x.halted));
  const tbOct = await trialBalance(o.to);
  compareLedger("ledger", o.to, tbOct.map, pilot.expected[3]!);
  octRec = await reconcile(o, 0n);

  // FIN-CLS-04: September is reopened (the audit fee for the quarter was missed), corrected and certified again.
  const reopen = await rohan.post(`/books/${B}/close/2026-09-30/reopen`, { reason: "Statutory audit fee for Q2 was not accrued; accrue and recertify" });
  await asha.commit(reopen.planId, reopen.hash);
  await quiet("reopen");
  const after = await farah.get(`/books/${B}/close/2026-09-30`);
  check("close", "reopening September withdraws its certification", !after.certified, after.certified ? `still certified v${after.certified.version}` : "not certified");
  const accrual = await rohan.post(`/books/${B}/ops/journal`, { voucherType: "journal", date: "2026-09-30", narration: "Statutory audit fee for Q2 2026-27 (accrual)", reference: "AUD-Q2",
    lines: [{ account: "AUDITFEE", debit: "45000" }, { account: "ACCRUED", credit: "45000" }] });
  if (check("close", "a correction dated in the reopened month can be posted", !accrual.blocked, accrual.blocked ? accrual.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string }) => c.label).join("; ") : "")) await vikram.commit(accrual.planId, accrual.hash);
  await quiet("accrual");
  const sepRef = new Map(pilot.expected[2]!); sepRef.set("AUDITFEE", 4500000n); sepRef.set("ACCRUED", -4500000n);
  referenceFor.set("2026-09-30", sepRef);
  const tbSep = await trialBalance("2026-09-30");
  compareLedger("ledger", "2026-09-30 (after the correction)", tbSep.map, sepRef);
  const sep = pilot.months[2]!;
  const rec = await reconcile(sep, pilot.outstandingAtQuarterEnd.reduce((x, q) => x + q.amount, 0n));
  await closeMonth(sep, tbSep.map, rec);
  const closes = await farah.get(`/books/${B}/close/closes`);
  const sepCloses = closes.filter((c: { periodEnd: string }) => c.periodEnd === "2026-09-30");
  check("close", "September is certified again as version 2; version 1 stays on record as withdrawn",
    sepCloses.some((c: { version: number; status: string }) => c.version === 2 && c.status === "certified") && sepCloses.some((c: { version: number; status: string }) => c.version === 1 && c.status !== "certified"),
    sepCloses.map((c: { version: number; status: string }) => `v${c.version} ${c.status}`).join(", "));
}

// ------------------------------------------------------------------ controls
async function controls() {
  say("\n== Controls: authority limits, a related-party conflict, an access review, an incident");
  const voucher = (no: string, vend: string, name: string, rupees: string) => ({ voucherType: "purchase", date: "2026-10-12", narration: `Design work by ${name}`, reference: no,
    lines: [{ account: "CONTRACT", debit: rupees }, { account: "CREDITORS", credit: rupees, party: vend }] });
  const refusedFor = async (op: Operator, plan: { planId: string; hash: string }) => {
    const r = await op.call("POST", `/plans/${plan.planId}/commit`, { hash: plan.hash }, { allow: [403, 409, 422] });
    if (r.status === 403 && (r.body as { error?: string }).error === "step_up_required") {           // a signed command: sign it, then see whether authority allows it
      const o = await op.post("/signing/options", { action: "plan.commit", planId: plan.planId, hash: plan.hash });
      return op.call("POST", `/plans/${plan.planId}/commit`, { hash: plan.hash, assertion: op.key.get(o.options) }, { allow: [403, 409, 422] });
    }
    return r;
  };

  // FIN-MDM-04: the owner switches the authority matrix on (POL-002 bands: a controller approves up to ₹2,00,000).
  await asha.call("PUT", "/authority", { enabled: true }, { stepUp: true });
  const big = await rohan.post(`/books/${B}/ops/journal`, voucher("MEE-OCT-1", "vend-meera", "Meera Nair Design Studio", "350000"));
  const r1 = await refusedFor(vikram, big);
  check("controls", "with the authority matrix on, a ₹3,50,000 bill is above the controller's band and is refused for him", r1.status >= 400, `${r1.status} ${JSON.stringify(r1.body).slice(0, 220)}`);
  await asha.commit(big.planId, big.hash);
  check("controls", "the owner, without a band limit, approves it", (await farah.get(`/plans/${big.planId}`)).status === "committed");
  const small = await rohan.post(`/books/${B}/ops/journal`, voucher("PIX-OCT-1", "vend-pixelforge", "Pixelforge Render Labs", "50000"));
  const r2 = await refusedFor(vikram, small);
  check("controls", "a ₹50,000 bill is inside the controller's band and he approves it", r2.status < 400, `${r2.status} ${r2.status >= 400 ? JSON.stringify(r2.body).slice(0, 200) : ""}`);

  // Related party: Vikram declares that Kabir Sethi is his relative; he may not approve anything for that vendor.
  await asha.post("/conflicts", { principal: vikram.principal, partyId: "vend-kabir", note: "Kabir Sethi is the controller's brother-in-law" });
  const rel = await rohan.post(`/books/${B}/ops/journal`, voucher("KAB-OCT-1", "vend-kabir", "Kabir Sethi Illustration", "40000"));
  const r3 = await refusedFor(vikram, rel);
  check("controls", "a bill for a vendor related to the controller cannot be approved by him", r3.status >= 400, `${r3.status} ${JSON.stringify(r3.body).slice(0, 220)}`);
  await asha.commit(rel.planId, rel.hash);

  // FIN-MDM-05: a temporary member joins and leaves; the access review lists it and is completed with dispositions.
  const kiran = new Operator(T, "Kiran Joshi");
  const inv = await asha.post("/members/invitations", { role: "staff", displayName: kiran.displayName, ttlHours: 24 });
  await kiran.register(inv.token);
  await kiran.get("/parties");
  await asha.post(`/members/${encodeURIComponent(kiran.principal!)}/revoke`, { reason: "temporary cover ended" });
  const after = await kiran.call("GET", "/parties", undefined, { allow: [401, 403] });
  check("controls", "a revoked member is refused at once", after.status === 401 || after.status === 403, `${after.status}`);
  type Item = { itemId: string; kind: string; subject: string | null; disposition: { reviewer: string } | null };
  const itemsOf = (r: { removed: Item[]; dormant: Item[]; roleChanges: Item[]; changes: Item[] }) => [...r.removed, ...r.dormant, ...r.roleChanges, ...r.changes];
  // The company's second director (a private company has at least two) joins; the owner's grants to the controller are reviewed by them.
  const sanjay = new Operator(T, "Sanjay Mehta");
  await sanjay.register((await asha.post("/members/invitations", { role: "superuser", displayName: sanjay.displayName, ttlHours: 24 })).token);
  const review = itemsOf(await asha.get("/access-review"));
  const removed = review.find((x: { kind: string; subject: string | null }) => x.kind === "removed" && x.subject === kiran.principal);
  check("controls", "the access review lists the removed member", !!removed, review.map((x) => `${x.kind} ${x.subject}`).join("; ").slice(0, 200));
  const own = review.find((x) => x.subject === asha.principal || (x as Item & { actor: string | null }).actor === asha.principal)!;
  const self = await asha.call("POST", "/access-review/dispositions", { itemId: own.itemId, decision: "appropriate", note: "self" }, { allow: [403] });
  check("controls", "the owner may not review a change she made", self.status === 403, `${self.status} ${JSON.stringify(self.body).slice(0, 160)}`);
  // Nobody reviews their own access or a change they made: each item goes to the owner or the controller, whoever is independent of it.
  type Raw = Item & { actor: string | null };
  const conflicted: string[] = [];
  for (const item of (review as Raw[]).filter((x) => !x.disposition)) {
    const reviewer = [asha, vikram, sanjay].find((p) => p.principal !== item.subject && p.principal !== item.actor);
    if (!reviewer) { conflicted.push(`${item.kind} ${item.subject} by ${item.actor}`); continue; }
    await reviewer.post("/access-review/dispositions", { itemId: item.itemId, decision: "appropriate", note: `reviewed on ${new Date().toISOString().slice(0, 10)}: matches the onboarding record` });
  }
  const report = await asha.get("/access-review"), done = itemsOf(report);
  check("controls", "every access review item has a disposition by a named reviewer", report.unreviewed === 0 && done.length > 0
    && (done as Raw[]).every((x) => !!x.disposition && x.disposition.reviewer !== x.subject && x.disposition.reviewer !== x.actor),
    `${done.length} items, ${report.unreviewed} unreviewed${conflicted.length ? `; no independent reviewer for: ${conflicted.join("; ")}` : ""}`);

  // FIN-OPS-02: an incident (the October AWS charge looked duplicated), contained and closed against the certified reconciliation.
  const inc = await vikram.post("/incidents", { title: "Suspected duplicate AWS charge, October", description: "Two AWS card charges seen in the card alert feed; one in the bank statement.",
    books: [B], periods: ["2026-10"], possibleLossPaise: "1199800", duplication: true });
  await vikram.post(`/incidents/${inc.incidentId ?? inc.id}/update`, { containment: "Card issuer confirmed a single settled charge; the second was an authorisation that lapsed." });
  const selfClose = await vikram.call("POST", `/incidents/${inc.incidentId ?? inc.id}/close`, { reconciliationRef: octRec?.id ?? "none" }, { allow: [403] });
  check("controls", "the incident's owner may not approve closing it", selfClose.status === 403, `${selfClose.status} ${JSON.stringify(selfClose.body).slice(0, 160)}`);
  // The owner of the company closes it.
  const closed = await asha.call("POST", `/incidents/${inc.incidentId ?? inc.id}/close`, { reconciliationRef: octRec?.id ?? "none", note: "October reconciliation certified with difference zero" }, { allow: [400, 409, 422] });
  const open = await farah.get("/incidents?status=open");
  check("controls", "an incident is opened, contained and closed against a certified reconciliation", closed.status < 400
    && !JSON.stringify(open).includes(inc.incidentId ?? inc.id), `${closed.status} ${closed.status >= 400 ? JSON.stringify(closed.body).slice(0, 220) : ""}`);
  await quiet("controls");
}

// ------------------------------------------------------------------ portals
/** A party's balance on a control account from the generator alone (vouchers plus the bank lines' ground truth), debit positive. */
function partyReference(account: string, party: string, extra: Paise = 0n): Paise {
  let t = extra;
  for (const m of [...pilot.months, pilot.october]) {
    for (const v of m.vouchers) for (const l of v.lines) if (l.account === account && l.party === party) t += (l.debit ?? 0n) - (l.credit ?? 0n);
    for (const b of m.bankLines) if (b.truth.account === account && b.truth.party === party) t -= b.amount;      // money in credits the party, money out debits it
  }
  return t;
}

async function portals() {
  say("\n== Portals: a customer, a supplier, an investor and a guest see only what is theirs");
  type Line = { accountId: string; amount: string; bill?: string };
  const [custId, custName] = CUSTOMERS[0];
  const cust = new Operator(T, `Accounts desk, ${custName}`);
  await cust.register((await asha.post("/members/invitations", { role: "customer", partyId: custId, displayName: cust.displayName, ttlHours: 24 })).token);
  const c = await cust.get("/portal/customer");
  const custRef = partyReference("DEBTORS", custId);
  check("portals", `the customer's statement balance agrees to the reference (${custName}, ${rupees(custRef)})`, BigInt(c.statement.balance) === custRef,
    `portal ${rupees(BigInt(c.statement.balance))}, reference ${rupees(custRef)}`);
  check("portals", "the customer's statement shows only trade receivable lines (the TDS it withheld is not shown as owed)",
    c.statement.lines.every((l: Line) => l.accountId === "DEBTORS") && c.statement.lines.some((l: Line) => !!l.bill),
    [...new Set(c.statement.lines.map((l: Line) => l.accountId))].join(", "));
  const openSum = c.openItems.reduce((a: Paise, i: { open: string }) => a + BigInt(i.open), 0n);
  check("portals", "the customer's open invoices add up to its balance", openSum === custRef, `open items ${rupees(openSum)}`);
  check("portals", "nothing of another customer appears", !CUSTOMERS.slice(1).some(([id, name]) => JSON.stringify(c).includes(id) || JSON.stringify(c).includes(name)));
  const ledger = await cust.call("GET", `/books/${B}/reports/trial-balance`, undefined, { allow: [403] });
  check("portals", "the customer cannot read the ledger", ledger.status === 403, `${ledger.status}`);
  await cust.post("/portal/customer/queries", { subject: "Copy of the September invoice", message: "Please resend the September invoice with the PO number.", reference: "PO-ORB-2207" });
  const other = new Operator(T, `Accounts desk, ${CUSTOMERS[1][1]}`);
  await other.register((await asha.post("/members/invitations", { role: "customer", partyId: CUSTOMERS[1][0], displayName: other.displayName, ttlHours: 24 })).token);
  check("portals", "a customer's query is its own: another customer does not see it",
    (await cust.get("/portal/customer/queries")).length === 1 && (await other.get("/portal/customer/queries")).length === 0);

  const [suppId, suppName] = VENDORS[3];
  const supp = new Operator(T, `Billing, ${suppName}`);
  await supp.register((await asha.post("/members/invitations", { role: "supplier", partyId: suppId, displayName: supp.displayName, ttlHours: 24 })).token);
  const sp = await supp.get("/portal/supplier");
  const suppRef = -partyReference("CREDITORS", suppId, -5_000_000n);                 // plus the ₹50,000 bill of the controls phase
  check("portals", `the supplier's statement balance agrees to the reference (${suppName}, ${rupees(suppRef)})`, BigInt(sp.statement.balance) === suppRef,
    `portal ${rupees(BigInt(sp.statement.balance))}, reference ${rupees(suppRef)}`);
  const req = await supp.call("POST", "/portal/supplier/bank-change", { bank: { accountNumber: "39281100472", ifsc: "ICIC0001842", holderName: suppName } }, { allow: [] });
  const held = await supp.get("/portal/supplier");
  check("portals", "the supplier asks for new bank details: payments to it are held at once and it sees the request pending", req.status === 202 && held.paymentsHeld === true && !!held.bankChange,
    JSON.stringify(held.bankChange));
  const own = await supp.call("POST", `/parties/${suppId}/bank-changes/${held.bankChange.changeId}/verify`, { method: "call_back", reference: "self" }, { allow: [403] });
  check("portals", "the supplier cannot verify its own request", own.status === 403, `${own.status}`);
  await neha.post(`/parties/${suppId}/bank-changes/${held.bankChange.changeId}/verify`, { method: "call_back", reference: "called Pixelforge's finance head on the number on file" });
  await asha.call("POST", `/parties/${suppId}/bank-changes/${held.bankChange.changeId}/release`, {}, { stepUp: true });
  check("portals", "verified by the treasurer and released by the owner, the hold lifts", (await supp.get("/portal/supplier")).paymentsHeld === false);

  const closes: { closeId: string; periodEnd: string; version: number; status: string }[] = await farah.get(`/books/${B}/close/closes`);
  const sepClose = closes.filter((x) => x.periodEnd === "2026-09-30" && x.status === "certified").sort((a, b) => b.version - a.version)[0]!;
  const rec = await farah.get(`/books/${B}/close/closes/${sepClose.closeId}`);
  const snaps: { kind: string; snapshotId: string }[] = rec.body?.reportSnapshots ?? rec.reportSnapshots ?? [];
  const bs = snaps.find((x) => x.kind === "balance-sheet"), pl = snaps.find((x) => x.kind === "profit-and-loss");
  const inv = new Operator(T, "Seed investor, Monsoon Ventures");
  await inv.register((await asha.post("/members/invitations", { role: "investor", displayName: inv.displayName, ttlHours: 24 })).token);
  const before = await inv.get("/portal/investor/snapshots");
  const hidden = bs ? await inv.call("GET", `/portal/investor/snapshots/${bs.snapshotId}`, undefined, { allow: [404] }) : { status: 0 };
  check("portals", "an investor sees no snapshot until one is published", before.length === 0 && hidden.status === 404, `${before.length} listed, ${hidden.status}`);
  if (bs) await asha.post(`/snapshots/${bs.snapshotId}/publish`, { published: true });
  const after = await inv.get("/portal/investor/snapshots");
  const got = bs ? await inv.get(`/portal/investor/snapshots/${bs.snapshotId}`) : null;
  check("portals", "the owner publishes September's certified balance sheet: the investor sees exactly that", after.length === 1 && after[0].snapshotId === bs?.snapshotId && !!got,
    `${snaps.length} snapshots in the close; ${after.length} published`);
  const notPub = pl ? await inv.call("GET", `/portal/investor/snapshots/${pl.snapshotId}`, undefined, { allow: [404] }) : { status: 0 };
  check("portals", "an unpublished snapshot is as if it did not exist for the investor", notPub.status === 404, `${notPub.status}`);

  const guest = new Operator(T, "Article assistant, statutory auditor");
  await guest.register((await asha.post("/members/invitations", { role: "guest", displayName: guest.displayName, ttlHours: 24 })).token);
  const share = await asha.post("/shares", { grantee: guest.principal, itemType: "report", itemId: `${B}/profit-and-loss`, expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() });
  const shareId = share.shareId ?? share.id;
  const seen = await guest.call("GET", `/shares/${shareId}`, undefined, { allow: [403, 404] });
  const grab = await guest.call("GET", `/books/${B}/reports/balance-sheet`, undefined, { allow: [403] });
  check("portals", "a guest reads the one report shared with it, and nothing else", seen.status === 200 && !!(seen.body as { report?: unknown }).report && grab.status === 403, `${seen.status} / ${grab.status}`);
  await asha.post(`/shares/${shareId}/revoke`, {});
  const gone = await guest.call("GET", `/shares/${shareId}`, undefined, { allow: [403, 404, 410] });
  check("portals", "once the share is revoked the guest cannot read it", gone.status >= 400, `${gone.status}`);
  await quiet("portals");
}

// ------------------------------------------------------------------ group: a branch and a subsidiary
type PlanOut = { planId: string; hash: string; blocked: boolean; checks: { label: string; ok: boolean; detail?: string }[]; data?: any; journals?: { lines: { accountId: string; amount: string }[] }[]; summary?: string };
const failed = (p: PlanOut) => p.checks.filter((c) => !c.ok).map((c) => `${c.label}${c.detail ? `: ${c.detail}` : ""}`).join("; ");
/** A plan that must not be blocked: the run stops with the failing checks named. */
const need = (p: PlanOut, what: string) => { if (p.blocked) throw new Error(`${what} is blocked: ${failed(p)}`); return p; };
const linesOf = (p: PlanOut) => (p.journals ?? []).flatMap((j) => j.lines.map((l) => `${l.accountId} ${l.amount}`)).join(", ");

async function group() {
  say("\n== Group: a branch studio in Pune and a subsidiary company");
  const { branch: BRN, subsidiary: SUB } = GROUP;
  const today = new Date().toISOString().slice(0, 10);
  const puneAcct = new Operator(T, "Pune studio accountant");
  await puneAcct.register((await asha.post("/members/invitations", { role: "staff", displayName: puneAcct.displayName, books: [BRN.book], ttlHours: 24 })).token);
  const ishaan = new Operator(T, "Ishaan Bose, controller of Saffron Grid Labs");
  await ishaan.register((await asha.post("/members/invitations", { role: "controller", displayName: ishaan.displayName, books: [SUB.book], ttlHours: 24 })).token);

  // ---- HO and branch (one legal entity): FIN-GRP-01 within an entity, design 6.5.
  await asha.post("/books", { bookId: BRN.book, entityId: COMPANY.entityId, entityType: "company", framework: COMPANY.framework });
  for (const a of EXTRA_ACCOUNTS) await asha.post(`/books/${BRN.book}/accounts`, { ...a, isControl: false, isCashLike: false, requiredDims: [] });
  const link = await vikram.post(`/books/${B}/ops/branch_link`, { branchBook: BRN.book, name: BRN.name });
  check("group", "the controller links the Pune book as a branch of the same company; the owner commits", !link.blocked, failed(link));
  await asha.commit(link.planId, link.hash);
  for (const [book, gstin, maker, checker] of [[B, BRN.hoGstin, vikram, asha], [BRN.book, BRN.branchGstin, puneAcct, vikram]] as const) {
    const g = await maker.post(`/books/${book}/ops/branch_gstin`, { gstin });
    await checker.commit(g.planId, g.hash);
  }
  const float = await rohan.post(`/books/${B}/ops/branch_transfer`, { toBook: BRN.book, kind: "cash", amount: "200000", account: "BANK", date: today, narration: "Set-up float for the Pune studio" });
  await vikram.commit(float.planId, float.hash);
  const floatId = float.data.transferId;
  const waiting = await puneAcct.post(`/books/${BRN.book}/ops/branch_transfers`, {});
  check("group", "the branch sees the head office's remittance awaiting its confirmation", /1 awaiting/.test(waiting.title ?? ""), waiting.title);
  const got = await puneAcct.post(`/books/${BRN.book}/ops/branch_receive`, { transferId: floatId, amount: "199750", account: "BANK", date: today });
  await vikram.commit(got.planId, got.hash);
  const rec1 = (await vikram.post(`/books/${B}/ops/branch_reconciliation`, {})).data.pairs[0];
  check("group", "₹2,00,000 sent against ₹1,99,750 received: ₹250 stays in transit, visible, and nothing is unexplained (no plug)",
    rec1.unexplained === "0" && rec1.inTransit.length === 1 && rec1.inTransit[0].inTransitPaise === "25000", JSON.stringify(rec1).slice(0, 220));
  const self = await rohan.call("POST", `/books/${B}/ops/branch_receive`, { transferId: floatId, account: "BANK" }, { allow: [400, 403, 422] });
  check("group", "the head office cannot confirm its own transfer", self.status >= 400 || (self.body as PlanOut).blocked, self.status >= 400 ? `${self.status}` : failed(self.body as PlanOut).slice(0, 160));
  const wo = await puneAcct.post(`/books/${BRN.book}/ops/branch_writeoff`, { transferId: floatId, account: "BANKCHG", reason: "inward remittance charge deducted by the receiving bank", date: today });
  await vikram.commit(wo.planId, wo.hash);
  // A recharge across states: IGST at the head office (Karnataka) and the input credit at the branch (Maharashtra).
  const chg = await rohan.post(`/books/${B}/ops/branch_transfer`, { toBook: BRN.book, kind: "charge", amount: "12000", account: "SOFTWARE", gstRate: 18, date: today, narration: "Pune's share of design software, October" });
  check("group", "a recharge from Karnataka to Maharashtra carries IGST of ₹2,160 on a numbered tax invoice", !chg.blocked && /GSTOUT -216000/.test(linesOf(chg)), `${linesOf(chg)} ${failed(chg)}`);
  await vikram.commit(chg.planId, chg.hash);
  const rc = await puneAcct.post(`/books/${BRN.book}/ops/branch_receive`, { transferId: chg.data.transferId, account: "SOFTWARE", date: today });
  check("group", "the branch takes the input credit when it confirms", /GSTIN 216000/.test(linesOf(rc)), linesOf(rc));
  await vikram.commit(rc.planId, rc.hash);
  await quiet("branch");
  const rec2 = (await vikram.post(`/books/${B}/ops/branch_reconciliation`, {})).data.pairs[0];
  check("group", "head office and branch reconcile: nothing in transit, nothing unexplained", rec2.unexplained === "0" && rec2.inTransit.length === 0, JSON.stringify(rec2).slice(0, 200));
  const comb = await vikram.post(`/books/${B}/ops/branch_combination`, { periodEnd: "2026-10-31" });
  const row = (id: string) => comb.data.rows.find((r: { accountId: string }) => r.accountId === id)?.combined;
  check("group", "the combined trial balance of the company balances and its reciprocal branch accounts eliminate to nil",
    comb.data.total === "0" && row(`BR_${BRN.book.toUpperCase()}`) === "0" && (row("HO_ACCOUNT") ?? "0") === "0" && (row("TRANSIT_CASH") ?? "0") === "0",
    `total ${comb.data.total}; ${comb.data.rows.filter((r: { accountId: string }) => /^BR_|^HO_ACCOUNT$|TRANSIT/.test(r.accountId)).map((r: { accountId: string; combined: string }) => `${r.accountId} ${r.combined}`).join(", ")}`);

  // ---- Subsidiary (another legal entity): FIN-GRP-01 between entities, FIN-GRP-02 reconciliation and bilateral disputes.
  await asha.post("/books", { bookId: SUB.book, entityId: SUB.entityId, entityType: "company", framework: COMPANY.framework });
  for (const a of EXTRA_ACCOUNTS) await asha.post(`/books/${SUB.book}/accounts`, { ...a, isControl: false, isCashLike: false, requiredDims: [] });
  for (const [acc, amt] of [["BANK", SUB.costPaise], ["CAPITAL", SUB.costPaise]] as const) await asha.post(`/books/${SUB.book}/opening-balances`, { accountId: acc, amount: R(amt), asOf: COMPANY.openingDate });
  await vikram.post("/parties", { partyId: GROUP.subsidiaryParty, entityId: COMPANY.entityId, kind: "customer", name: SUB.name });
  await vikram.post("/parties", { partyId: GROUP.parentParty, entityId: SUB.entityId, kind: "vendor", name: COMPANY.name });
  await asha.post("/groups", { groupId: GROUP.groupId, name: GROUP.name, bookId: GROUP.consolBook, parentEntityId: COMPANY.entityId });
  const G = `/groups/${GROUP.groupId}`;
  const reg = async (path: string, body: unknown) => { const p: PlanOut = await vikram.post(`${G}/${path}`, body); if (p.blocked) throw new Error(`${path}: ${failed(p)}`); await asha.commit(p.planId, p.hash); };
  await reg("structure", { entities: [
    { entityId: COMPANY.entityId, name: COMPANY.name, bookId: B, linkedTenant: null, functionalCurrency: "INR" },
    { entityId: SUB.entityId, name: SUB.name, bookId: SUB.book, linkedTenant: null, functionalCurrency: "INR" }] });
  await reg("ownership", { parentEntityId: COMPANY.entityId, childEntityId: SUB.entityId, effectiveFrom: SUB.acquired, ownershipBp: 10000, votingBp: 10000, control: "control", method: "full",
    acquisition: { date: SUB.acquired, costPaise: SUB.costPaise.toString(), investmentAccount: "INVEST", equity: [{ accountId: "CAPITAL", amountPaise: SUB.costPaise.toString() }] } });
  await reg("ic-links", { entityId: COMPANY.entityId, partyId: GROUP.subsidiaryParty, counterpartyEntityId: SUB.entityId });
  await reg("ic-links", { entityId: SUB.entityId, partyId: GROUP.parentParty, counterpartyEntityId: COMPANY.entityId });
  const gs = await farah.get(G);
  const own = await vikram.post(`${G}/ownership`, { parentEntityId: COMPANY.entityId, childEntityId: SUB.entityId, effectiveFrom: "2026-11-01", ownershipBp: 10000, votingBp: 10000, control: "control", method: "full",
    acquisition: { date: SUB.acquired, costPaise: SUB.costPaise.toString(), investmentAccount: "INVEST", equity: [{ accountId: "CAPITAL", amountPaise: SUB.costPaise.toString() }] } });
  const selfReg = await vikram.call("POST", `/plans/${own.planId}/commit`, { hash: own.hash }, { allow: [403, 409, 422] });
  check("group", "the group register holds two companies, Labs 100% held, with its intercompany parties linked; the controller cannot commit his own register change",
    JSON.stringify(gs).includes(SUB.entityId) && selfReg.status >= 400, `${selfReg.status} ${JSON.stringify(selfReg.body).slice(0, 140)}`);
  await vikram.post(`/plans/${own.planId}/discard`, { codes: ["not_needed"], text: "test of maker-checker on the register" }).catch(() => undefined);

  // Each company records the documents in its own book, with the shared reference; nobody posts in the other's book.
  for (const d of GROUP.ic) {
    const mine = await rohan.post(`/books/${B}/ops/journal`, { voucherType: d.parentAccount === "FEES" ? "sales" : "journal" /* a rent recharge recovers an expense: not a sale */, date: d.date, narration: `${d.what} (${d.ref})`, reference: d.ref,
      lines: [{ account: "DEBTORS", debit: R(d.net + d.gst), party: GROUP.subsidiaryParty, dimensions: { ic_ref: d.ref } }, { account: d.parentAccount, credit: R(d.net) }, ...(d.gst ? [{ account: "GSTOUT", credit: R(d.gst) }] : [])] });
    need(mine, `${d.ref} in the parent's book`);
    await vikram.commit(mine.planId, mine.hash);
    const labsGst = d.gst ? d.gst * d.labsNet / d.net : 0n;
    const theirs = await ishaan.post(`/books/${SUB.book}/ops/journal`, { voucherType: "purchase", date: d.date, narration: `${d.what} (${d.ref})`, reference: d.ref,
      lines: [{ account: d.labsAccount, debit: R(d.labsNet) }, ...(labsGst ? [{ account: "GSTIN", debit: R(labsGst) }] : []), { account: "CREDITORS", credit: R(d.labsNet + labsGst), party: GROUP.parentParty, dimensions: { ic_ref: d.ref } }] });
    need(theirs, `${d.ref} in Labs' book`);
    await asha.commit(theirs.planId, theirs.hash);                                   // Labs' preparer is its controller; the group owner approves
  }
  const cross = await ishaan.call("POST", `/books/${B}/ops/journal`, { voucherType: "journal", date: today, narration: "Labs posting in the parent's book", lines: [{ account: "RENT", debit: "1" }, { account: "BANK", credit: "1" }] }, { allow: [403] });
  check("group", "the subsidiary's controller cannot post in the parent's book", cross.status === 403, `${cross.status}`);
  await quiet("intercompany");
  const items = async () => ((await vikram.get(`${G}/ic-matches?periodEnd=2026-10-31`)) as PlanOut).data.items as { key: string; status: string; classification: string; difference: string; explanation: string }[];
  const it1 = await items();
  const k = (ref: string) => `${COMPANY.entityId}>${SUB.entityId}|${ref}|INR`;
  const inv1 = it1.find((i) => i.key === k("SG-IC-001")), rent = it1.find((i) => i.key === k("SG-IC-002"));
  check("group", "the brand system invoice is matched across both books by its reference", inv1?.status === "matched", JSON.stringify(inv1 ?? it1.map((i) => i.key)).slice(0, 200));
  check("group", "the rent recharge recorded at ₹36,000 against ₹40,000 is an amount mismatch of ₹4,000, open and explained (no plug)",
    !!rent && rent.status !== "matched" && rent.classification === "amount" && rent.difference === "400000", JSON.stringify(rent).slice(0, 260));

  const dispute = await vikram.post(`${G}/disputes`, { itemKey: k("SG-IC-002"), periodEnd: "2026-10-31", reason: "Labs recorded 45% of the floor rent; the side letter of 1 April says 50%" });
  const did = dispute.disputeId;
  await vikram.post(`${G}/disputes/${did}/positions`, { entityId: COMPANY.entityId, agreedPaise: "4000000", note: "50% of ₹80,000 per the side letter dated 1 April 2026" });
  const both = await vikram.call("POST", `${G}/disputes/${did}/positions`, { entityId: SUB.entityId, agreedPaise: "4000000", note: "agree" }, { allow: [400, 403, 409, 422] });
  check("group", "one person cannot record both companies' positions", both.status >= 400, `${both.status} ${JSON.stringify(both.body).slice(0, 160)}`);
  const first = await ishaan.post(`${G}/disputes/${did}/positions`, { entityId: SUB.entityId, agreedPaise: "3600000", note: "we apply the 45% split used last year" });
  const settled = await ishaan.post(`${G}/disputes/${did}/positions`, { entityId: SUB.entityId, agreedPaise: "4000000", note: "side letter seen: 50% from April; we agree ₹40,000" });
  check("group", "the dispute stays open while the controllers disagree and resolves when both record ₹40,000", first.status === "open" && settled.status === "resolved", `${first.status} -> ${settled.status}`);
  const adj = await vikram.post(`${G}/disputes/${did}/adjustments`, { accounts: { [COMPANY.entityId]: "RENT", [SUB.entityId]: "RENT" }, date: today });
  const labsPlan = adj.plans.find((p: { bookId: string }) => p.bookId === SUB.book), parentPlan = adj.plans.find((p: { bookId: string }) => p.bookId === B);
  check("group", "the correction is proposed only in Labs' book (₹4,000 more rent payable); the parent's book needs nothing",
    labsPlan?.status === "proposed" && (!parentPlan || parentPlan.status === "preview") && /RENT 400000/.test(linesOf(labsPlan)), `${linesOf(labsPlan ?? {})} | parent ${parentPlan?.status}`);
  await asha.commit(labsPlan.planId, labsPlan.hash);
  await quiet("intercompany adjustment");
  const after = (await items()).find((i) => i.key === k("SG-IC-002"));
  check("group", "after Labs' own correction the rent recharge matches", after?.status === "matched" && after.difference === "0", JSON.stringify(after).slice(0, 200));
}

// ------------------------------------------------------------------ foreign currency
async function foreignCurrency() {
  say("\n== Foreign currency: an export invoice in dollars, revalued, part-paid");
  const X = EXPORT, bal = async (account: string) => (await trialBalance("2026-10-31")).map.get(account) ?? 0n;
  await vikram.post("/parties", { partyId: X.party, entityId: COMPANY.entityId, kind: "customer", name: X.name });
  const inv = need(await rohan.post(`/books/${B}/ops/journal`, { voucherType: "sales", date: X.invoiceDate, narration: "Brand identity and design system, export of services under LUT", reference: X.invoice,
    lines: [{ account: "DEBTORS", party: X.party, side: "debit", fx: { currency: "USD", amount: X.usd, rate: X.rate } }, { account: "FEES", credit: R(X.expected.invoicePaise) }] }), "the export invoice");
  check("currency", `a USD ${X.usd} invoice at ${X.rate} is ₹${R(X.expected.invoicePaise)} in the books, to the paisa`, inv.journals![0]!.lines.find((l) => l.accountId === "DEBTORS")?.amount === X.expected.invoicePaise.toString(), linesOf(inv));
  await asha.commit(inv.planId, inv.hash);                         // above the controller's ₹2,00,000 band (the authority matrix is on)
  const invoiceId = (inv.journals as unknown as { journalId: string }[])[0]!.journalId;

  const rv = need(await vikram.post(`/books/${B}/ops/fx_revalue`, { asOf: X.revalueOn, rates: { USD: X.revalueRate }, source: `RBI reference rate, ${X.revalueOn} (interim board pack)` }), "the revaluation");
  const own = await vikram.call("POST", `/plans/${rv.planId}/commit`, { hash: rv.hash }, { allow: [403] });
  check("currency", "the controller who prepared the revaluation cannot approve it", own.status === 403, `${own.status}`);
  await asha.commit(rv.planId, rv.hash);
  await quiet("revaluation");
  check("currency", `revalued at ${X.revalueRate}: an unrealised gain of ₹${R(X.expected.unrealisedPaise)}`, (await bal("FXUNREAL")) === -X.expected.unrealisedPaise, `FXUNREAL ${await bal("FXUNREAL")}`);

  const over = await rohan.post(`/books/${B}/ops/journal`, { voucherType: "receipt", date: "2026-10-14", narration: "Too much", lines: [{ account: "BANK", debit: "700000" }, { account: "DEBTORS", party: X.party, side: "credit", fx: { currency: "USD", amount: "9000.00" }, bill: invoiceId }] });
  check("currency", "a receipt of more dollars than are open on the invoice is refused, in dollars", over.blocked && /USD 8,000.00 open/.test(failed(over)), failed(over).slice(0, 200));
  const rupeeOnly = await rohan.post(`/books/${B}/ops/journal`, { voucherType: "receipt", date: "2026-10-14", narration: "Rupees against a dollar invoice", lines: [{ account: "BANK", debit: "1000" }, { account: "DEBTORS", party: X.party, credit: "1000", bill: invoiceId }] });
  check("currency", "a rupee-only receipt against a dollar invoice is refused: a dollar bill is settled in dollars", rupeeOnly.blocked && /USD bill/.test(failed(rupeeOnly)), failed(rupeeOnly).slice(0, 200));
  const rec = need(await rohan.post(`/books/${B}/ops/journal`, { voucherType: "receipt", date: "2026-10-14", narration: "Halcyon Labs part payment, FIRC HDFC/IRM/88213", reference: "FIRC-88213",
    lines: [{ account: "BANK", debit: X.receiptInr }, { account: "DEBTORS", party: X.party, side: "credit", fx: { currency: "USD", amount: X.receiptUsd }, bill: invoiceId }] }), "the receipt");
  const ls = rec.journals![0]!.lines;
  check("currency", `USD ${X.receiptUsd} received as ₹${X.receiptInr}: the invoice is relieved at its carrying value ₹${R(X.expected.carryingSettledPaise)} and ₹${R(X.expected.realisedPaise)} is a realised gain`,
    ls.find((l) => l.accountId === "DEBTORS")?.amount === (-X.expected.carryingSettledPaise).toString() && ls.find((l) => l.accountId === "FXREAL")?.amount === (-X.expected.realisedPaise).toString(), linesOf(rec));
  await asha.commit(rec.planId, rec.hash);
  await quiet("foreign currency");
  const pos = await farah.post(`/books/${B}/ops/fx_positions`, {});
  const p = (pos.data.positions as { partyId: string; fx: string; paise: string }[]).find((x) => x.partyId === X.party);
  check("currency", `left open: USD 3,000.00 carried at ₹${R(X.expected.openPaise)}`, p?.fx === X.expected.openUsdMinor.toString() && p?.paise === X.expected.openPaise.toString(), JSON.stringify(p));
  const halcyon = new Operator(T, "Accounts payable, Halcyon Labs");
  await halcyon.register((await asha.post("/members/invitations", { role: "customer", partyId: X.party, displayName: halcyon.displayName, ttlHours: 24 })).token);
  const c = await halcyon.get("/portal/customer");
  check("currency", "the US customer's portal shows USD 3,000.00 open on the invoice, in dollars, with no revaluation line",
    c.statement.foreignBalances?.USD === X.expected.openUsdMinor.toString() && c.openItems.length === 1 && c.openItems[0].currency === "USD" && c.openItems[0].open === X.expected.openUsdMinor.toString()
      && c.statement.lines.length === 2, JSON.stringify(c.statement.foreignBalances) + " " + JSON.stringify(c.openItems).slice(0, 200));
}

// ------------------------------------------------------------------ main
const commit = git("rev-parse", "--short", "HEAD");
let fatal: string | null = null;
try {
  await setup();
  for (const [i, m] of pilot.months.entries()) {
    if (UNTIL === "setup") break;
    await month(m, i);
    if (UNTIL === m.label.toLowerCase()) break;
  }
  if (UNTIL === "sep" || UNTIL === "oct") await quarterEnd();
  if (UNTIL === "oct") { await afterQuarter(); await controls(); await portals(); await group(); await foreignCurrency(); }
} catch (e) {
  fatal = e instanceof CoreError ? e.message : e instanceof Error ? `${e.message}\n${e.stack?.split("\n").slice(1, 4).join("\n")}` : String(e);
  console.error(`\nSTOPPED: ${fatal}`);
}
const passed = checks.filter((c) => c.ok).length;
const accuracy = stats.classified ? stats.proposedRight / stats.classified : null;
const report = { kind: "kuber-pilot", version: 1, commit, dirty: git("status", "--porcelain", "--untracked-files=no") !== "", ranAt: new Date().toISOString(),
  tenant: T, company: COMPANY.name, until: UNTIL, passed, failed: checks.length - passed, fatal, classification: { ...stats, accuracy, proposals }, checks, log };
mkdirSync(join(ROOT, "requirements", "evidence"), { recursive: true });
const stem = join(ROOT, "requirements", "evidence", `pilot-${commit}`);
writeFileSync(`${stem}.json`, JSON.stringify(report, null, 2) + "\n");
writeFileSync(`${stem}.md`, [
  `# Pilot run: ${COMPANY.name}, July to September 2026`, "",
  `Commit \`${commit}\`${report.dirty ? " (uncommitted changes)" : ""}, ${report.ranAt}, workspace \`${T}\`, against the live Docker stack over signed HTTPS with real passkeys.`, "",
  `**${passed} of ${checks.length} checks passed.**${fatal ? ` Stopped early: ${fatal.split("\n")[0]}` : ""}`, "",
  `Classification on the quarter's statement lines: ${stats.proposedRight} of ${stats.classified} proposed in the right account${accuracy === null ? "" : ` (${(accuracy * 100).toFixed(1)}%)`}, ${stats.suspense} to suspense, ${stats.corrected} corrected by the reviewer.`, "",
  "| Area | Check | Result | Detail |", "| --- | --- | --- | --- |",
  ...checks.map((c) => `| ${c.area} | ${c.name.replace(/\|/g, "/")} | ${c.ok ? "pass" : "**FAIL**"} | ${c.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`), "",
].join("\n"));
console.log(`\n${passed}/${checks.length} checks passed${fatal ? " (stopped early)" : ""}; wrote ${stem}.md`);
process.exitCode = fatal || passed !== checks.length ? 1 : 0;
