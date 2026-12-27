/**
 * The monthly management pack (FIN-RPT-03): results against budget and the prior period, cash headroom, overdue
 * payables and receivables, working capital, debt and covenants, capital expenditure, forecast risks and corrective
 * actions with owners and dates.
 *
 * Every figure names its nature (actual, budget, committed, forecast or hypothetical), its source and a link to the
 * records behind it, so the CFO can trace it and never mistakes a forecast or a scenario for something that happened.
 */
import { principalRole } from "@kuber/contracts";
import { natural, scale, UNASSIGNED } from "@kuber/planning";
import { movementSchedule } from "@kuber/assets";
import type { Cell } from "./cell.ts";

export type Nature = "actual" | "budget" | "committed" | "forecast" | "hypothetical";
export interface Figure { label: string; amount: string | null; nature: Nature; source: string; href: string | null; note?: string }
const fig = (label: string, amount: bigint | string | null, nature: Nature, source: string, href: string | null, note?: string): Figure =>
  ({ label, amount: amount === null ? null : amount.toString(), nature, source, href, ...(note ? { note } : {}) });
const yearBefore = (iso: string) => { const y = Number(iso.slice(0, 4)) - 1, md = iso.slice(5); return md === "02-29" ? `${y}-02-28` : `${y}-${md}`; };
const ledgerHref = (from: string, to: string, accountId?: string) => `/ledger?from=${from}&to=${to}${accountId ? `&account=${encodeURIComponent(accountId)}` : ""}`;

/** n/d (or an integer) against a decimal threshold: -1, 0 or 1. */
function compare(exact: string, threshold: string) {
  const neg = threshold.trim().startsWith("-"), t = scale(threshold.replace(/^-/, "")) * (neg ? -1n : 1n);
  const [n, d = "1"] = exact.split("/");
  let num = BigInt(n!) * 1_000_000n, den = BigInt(d);
  if (den < 0n) { num = -num; den = -den; }
  const lhs = num, rhs = t * den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

export async function managementPack(cell: Cell, tenant: string, principal: string, book: string, from: string, to: string, use: "view" | "report" = "view") {
  await cell.identity.authorize(tenant, principal, "read", { book });
  const gl = await cell.gl.state(tenant, book);
  const pf = yearBefore(from), pt = yearBefore(to);
  const plan = await cell.planning.forPack(tenant, book, from, to);

  // 1. Results: actual, budget, prior period and latest forecast by account.
  const byAcc = new Map<string, { actual: bigint; prior: bigint }>();
  for (const [, j] of gl.journals) {
    if (j.voucherType === "closing") continue;
    const cur = j.txnDate >= from && j.txnDate <= to, pri = j.txnDate >= pf && j.txnDate <= pt;
    if (!cur && !pri) continue;
    for (const l of j.lines) {
      const a = gl.accounts.get(l.accountId);
      if (a?.nature !== "income" && a?.nature !== "expense") continue;
      const v = natural(a, BigInt(l.amount))!;
      const x = byAcc.get(l.accountId) ?? { actual: 0n, prior: 0n };
      if (cur) x.actual += v; else x.prior += v;
      byAcc.set(l.accountId, x);
    }
  }
  const sumBy = (m: Map<string, { key: { accountId: string }; amount: bigint }> | null) => {
    const out = new Map<string, bigint>();
    for (const x of m?.values() ?? []) out.set(x.key.accountId, (out.get(x.key.accountId) ?? 0n) + x.amount);
    return out;
  };
  const budget = sumBy(plan.budgetInPeriod), forecast = sumBy(plan.forecastInPeriod);
  const ids = new Set([...byAcc.keys(), ...[...budget.keys()].filter((id) => ["income", "expense"].includes(gl.accounts.get(id)?.nature ?? ""))]);
  const results = [...ids].map((id) => {
    const a = gl.accounts.get(id)!, x = byAcc.get(id) ?? { actual: 0n, prior: 0n }, b = budget.get(id) ?? null;
    return { accountId: id, name: a.name, nature: a.nature, actual: x.actual.toString(), budget: b?.toString() ?? null, variance: b === null ? null : (x.actual - b).toString(),
      adverse: b === null ? null : a.nature === "income" ? x.actual < b : x.actual > b, prior: x.prior.toString(), forecast: forecast.has(id) ? forecast.get(id)!.toString() : null,
      href: ledgerHref(from, to, id) };
  }).sort((p, q) => (p.nature === q.nature ? p.accountId.localeCompare(q.accountId) : p.nature === "income" ? -1 : 1));
  const tot = (nature: string, k: "actual" | "budget" | "prior") => results.filter((r) => r.nature === nature).reduce((t, r) => t + BigInt(r[k] ?? "0"), 0n);
  const profit = (k: "actual" | "budget" | "prior") => tot("income", k) - tot("expense", k);
  const resultFigures = [
    fig("Profit for the period", profit("actual"), "actual", "Posted ledger, closing entries excluded", ledgerHref(from, to)),
    fig("Budgeted profit", plan.budget ? profit("budget") : null, "budget", plan.budget ? `Approved budget ${plan.budget.name}` : "No approved budget", "/budgets"),
    fig("Prior-period profit", profit("prior"), "actual", `Posted ledger ${pf} to ${pt}`, ledgerHref(pf, pt)),
  ];

  // 2. Cash headroom and the forecast.
  const pos = await cell.cash.positionOf(tenant, book, to);
  const policy = { minimumCash: (await cell.cash.state(tenant, book)).policy.minimumCash.toString() };
  const fc = await cell.cash.forecast(tenant, book, principal, to);
  const headroom = BigInt(pos.totals.usableLiquidity) - BigInt(policy.minimumCash);
  const cash = {
    figures: [
      fig("Usable cash", pos.totals.usableCash, "actual", "Bank evidence less uncleared payments, restricted cash and approved batches", "/cash"),
      fig("Undrawn committed facilities", pos.totals.undrawnFacilities, "committed", "Committed facilities not yet drawn", "/cash"),
      fig("Minimum cash (policy)", policy.minimumCash, "budget", "Cash policy", "/cash"),
      fig("Headroom over minimum cash", headroom, "actual", "Usable liquidity less the minimum", "/cash"),
      fig("Lowest forecast week closing", fc.lowest.closing, "forecast", `13-week forecast, week ${fc.lowest.week} from ${fc.lowest.from}`, "/cash"),
    ],
    stale: pos.stale, complete: pos.complete,
    shortfall: fc.shortfall ? fig(`Forecast shortfall in week ${fc.shortfall.week} (from ${fc.shortfall.from})`, fc.shortfall.gap, "forecast", "13-week forecast against the minimum cash", "/cash") : null,
  };

  // 3. Overdue payables and receivables.
  const [ap, ar] = await Promise.all([cell.subledger.report(tenant, book, "payable", to), cell.subledger.report(tenant, book, "receivable", to)]);
  const top = (r: typeof ap) => r.items.filter((i) => i.daysOverdue > 0).sort((a, b) => (BigInt(b.inrOpen) > BigInt(a.inrOpen) ? 1 : -1)).slice(0, 5)
    .map((i) => ({ itemId: i.itemId, party: i.partyName, docNo: i.docNo, dueDate: i.dueDate, daysOverdue: i.daysOverdue, open: i.inrOpen, disputed: i.disputed }));
  const overdue = {
    figures: [
      fig("Overdue receivables", ar.ageing.totals.overdue, "actual", "Open customer items past their due date", "/receivables"),
      fig("Overdue payables", ap.ageing.totals.overdue, "actual", "Open supplier items past their due date", "/payables"),
      fig("Disputed receivables", ar.ageing.totals.disputed, "actual", "Open disputes", "/receivables"),
    ],
    receivables: top(ar), payables: top(ap), buckets: { receivable: ar.ageing.totals.buckets, payable: ap.ageing.totals.buckets },
  };

  // 4. Working capital and 5. covenants, from the metric catalogue (only certified metrics in a report).
  const covenants = [...plan.s.covenants.values()].filter((c) => c.active);
  const metricIds = [...new Set(["working_capital", "current_ratio", ...covenants.map((c) => c.metricId)])];
  let kpis: Awaited<ReturnType<typeof cell.reporting.fin.kpis>> | null = null, kpiError: string | null = null;
  try {
    kpis = await cell.reporting.fin.kpis(tenant, book, { from, to, compareFrom: null, compareTo: null, comparative: false, ids: metricIds }, { freshness: "any", viewer: { role: principalRole(principal), use } });
  } catch (e) { kpiError = e instanceof Error ? e.message : String(e); }
  const metric = (id: string) => {
    const row = kpis?.metrics.find((m) => m.id === id);
    if (!row) return { available: false, exact: null as string | null, value: null as string | null, reason: kpis?.withheld.find((w) => w.id === id)?.reason ?? kpiError ?? `${id} is not available` };
    const c = row.current;
    return { available: c.available, exact: c.exact, value: c.value, reason: c.available ? null : c.reasons.join("; ") };
  };
  const wc = metric("working_capital"), cr = metric("current_ratio");
  const workingCapital = { figures: [fig("Working capital", wc.available ? wc.exact : null, "actual", "Current assets less current liabilities (statement mapping)", `/statements?from=${from}&to=${to}`, wc.reason ?? undefined)],
    currentRatio: cr.available ? cr.value : null, currentRatioNote: cr.reason };
  const debtFacilities = pos.facilities.map((f) => ({ lender: f.lender, limit: f.limit, drawn: f.drawn, undrawn: f.undrawn, committed: f.committed, expiresOn: f.expiresOn }));
  const covenantRows = covenants.map((c) => {
    const m = metric(c.metricId);
    if (!m.available || !m.exact) return { ...c, value: null, status: "unavailable" as const, reason: m.reason };
    const cmp = compare(m.exact, c.threshold);
    const met = c.comparator === "gte" ? cmp >= 0 : cmp <= 0;
    return { ...c, value: m.value, status: met ? "met" as const : "breached" as const, reason: null };
  });

  // 6. Capital expenditure: actual additions, open commitments on capital accounts and the capex budget.
  const mv = movementSchedule(gl, from, to);
  const capexActual = BigInt(mv.cost.additions ?? "0") + BigInt(mv.cwip.additions ?? "0");
  const planView = await cell.planning.view(tenant, book, principal, to);
  const isCapital = (id: string) => gl.accounts.get(id)?.nature === "asset";
  const capexCommitted = planView.rows.filter((r) => isCapital(r.accountId)).reduce((t, r) => t + BigInt(r.committed), 0n);
  const capexBudget = [...(plan.budgetInPeriod?.values() ?? [])].filter((x) => isCapital(x.key.accountId)).reduce((t, x) => t + x.amount, 0n);
  const capex = [fig("Capital expenditure", capexActual, "actual", "Additions to property, plant and equipment and CWIP", "/assets"),
    fig("Open capital commitments", capexCommitted, "committed", "Approved spending requests on capital accounts not yet recognised", "/budgets"),
    fig("Capital budget for the period", plan.budget ? capexBudget : null, "budget", plan.budget ? `Approved budget ${plan.budget.name}` : "No approved budget", "/budgets")];

  // 7. Forecast risks.
  const risks: (Figure & { kind: string })[] = [];
  if (cash.shortfall) risks.push({ ...cash.shortfall, kind: "cash" });
  for (const r of planView.rows.filter((x) => x.overspent)) risks.push({ ...fig(`Over budget: ${gl.accounts.get(r.accountId)?.name ?? r.accountId}${r.segment ? ` / ${r.segment}` : ""}`, (-BigInt(r.available)).toString(), "committed", "Actual plus open commitments above the budget", "/budgets"), kind: "budget" });
  for (const e of planView.escalations) risks.push({ ...fig(`Emergency spend not ratified by ${e.ratifyBy}: ${e.description}`, e.amount, "committed", "Spending control", "/budgets"), kind: "ratification" });
  for (const c of covenantRows.filter((x) => x.status === "breached")) risks.push({ ...fig(`Covenant breached: ${c.name} (${c.lender})`, null, "actual", `${c.metricId} ${c.value} against ${c.comparator === "gte" ? "≥" : "≤"} ${c.threshold}`, "/budgets"), kind: "covenant" });
  if (pos.stale.length) risks.push({ ...fig(`Stale bank balance: ${pos.stale.join(", ")}`, null, "actual", "Cash position", "/cash"), kind: "cash" });
  const scenarios = plan.scenarios.map((sc) => {
    let inc = 0n, exp = 0n;
    for (const x of sc.byKey.values()) { const n = gl.accounts.get(x.key.accountId)?.nature; if (n === "income") inc += x.amount; if (n === "expense") exp += x.amount; }
    return fig(`Scenario: ${sc.name}`, inc - exp, "hypothetical", sc.assumptions ?? "Scenario assumptions", "/budgets", "profit for the period under this scenario; not a commitment or a forecast");
  });

  // 8. Corrective actions.
  const actions = [...plan.s.actions.values()].sort((a, b) => a.due.localeCompare(b.due)).map((a) => ({ ...a, overdue: a.status === "open" && a.due < to }));

  return {
    bookId: book, from, to, prior: { from: pf, to: pt }, ledgerSeq: gl.seq,
    budget: plan.budget ? { versionId: plan.budget.versionId, name: plan.budget.name, basis: plan.budget.basis } : null,
    forecast: plan.forecast ? { versionId: plan.forecast.versionId, name: plan.forecast.name, asOf: plan.forecast.asOf } : null,
    results: { figures: resultFigures, rows: results }, cash, overdue, workingCapital, debt: { facilities: debtFacilities, covenants: covenantRows }, capex, risks, scenarios, actions,
    unassigned: UNASSIGNED,
    natures: { actual: "posted in the ledger", budget: "approved plan or policy", committed: "approved and binding, not yet recognised", forecast: "expected, not yet happened", hypothetical: "a scenario: what if, not expected" },
  };
}
