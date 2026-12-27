/**
 * Shared load and actions of the /payables and /receivables pages (FIN-AP-01..04, AP-06, FIN-REV-04..06). Views and
 * annotations go to the subledger routes; payments, receipts, write-offs and allowances are operations whose plans
 * the page shows in a PlanCard for a person to approve.
 */
import { fail, type RequestEvent } from "@sveltejs/kit";
import { isIsoDate } from "@kuber/contracts";
import { api, ApiError, subledgerApi, type SubledgerSide } from "./api";

const ISO = /^\d{4}-\d{2}-\d{2}$/;
/** Rupees typed by a person ("1,180.50") as whole paise, or null. */
export function paise(v: FormDataEntryValue | null, signed = false): string | null {
  const t = String(v ?? "").replace(/[,₹\s]/g, "");
  const m = (signed ? /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/ : /^()(\d{1,12})(?:\.(\d{1,2}))?$/).exec(t);
  if (!m) return null;
  const p = BigInt(m[2]!) * 100n + BigInt((m[3] ?? "").padEnd(2, "0") || "0");
  return (m[1] ? -p : p).toString();
}
const problem = (e: unknown, fallback: string) => fail(e instanceof ApiError && e.status === 403 ? 403 : e instanceof ApiError && e.status === 400 ? 400 : 409,
  { code: e instanceof ApiError ? e.code : "error", message: e instanceof Error ? e.message : fallback });

export async function loadSubledger(side: SubledgerSide, { locals, url }: Pick<RequestEvent, "locals" | "url">) {
  const s = locals.session!, account = locals.accounting!, core = api(s), a = subledgerApi(s, s.book!);
  const asOf = url.searchParams.get("asOf");
  const party = url.searchParams.get("party") ?? "";
  const on = asOf && isIsoDate(asOf) ? asOf : account.to;
  const askedFrom = url.searchParams.get("ledgerFrom");
  const ledgerFrom = askedFrom && isIsoDate(askedFrom) ? askedFrom : account.from <= on ? account.from : on;
  const offset = url.searchParams.get("ledgerOffset") ?? "0";
  const [view, all, batches, accounts, registered, ledger] = await Promise.all([
    a.view(side, { asOf: on, ...(party ? { party } : {}) }).catch(() => null),
    party ? a.view(side, { asOf: on }).catch(() => null) : Promise.resolve(null),
    side === "payable" ? a.batches().catch(() => []) : Promise.resolve([]),
    core.accounts(s.book!).catch(() => []),
    core.parties().catch(() => []),
    party ? a.partyLedger(side, { party, from: ledgerFrom, to: on, offset }).catch(() => null) : Promise.resolve(null),
  ]);
  const banks = accounts.filter((x) => x.nature === "asset" && x.is_cash_like).map((x) => ({ id: x.account_id, name: x.name }));
  const names = new Map(Object.entries((all ?? view)?.parties ?? {}));
  const kind = side === "payable" ? "vendor" : "customer";
  for (const p of registered) if (p.kind === kind || p.kind === "both") names.set(p.partyId, p.name);
  if (party && !names.has(party)) names.set(party, ledger?.partyName ?? party);
  const parties = [...names].map(([id, name]) => ({ id, name: name ?? id })).sort((x, y) => x.name.localeCompare(y.name));
  return { side, asOf: on, party, view, parties, batches, banks, ledger, ledgerFrom, today: account.today, me: s.principal };
}

/** Actions both pages share: disputes, notes and reminders, duplicate reviews, party statements and their cases. */
export function subledgerActions(side: SubledgerSide) {
  return {
    dispute: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      const amount = String(f.get("amount") ?? "").trim() ? paise(f.get("amount")) : undefined;
      if (amount === null) return fail(400, { code: "bad_amount", message: "Enter the disputed amount in rupees, or leave it empty to dispute all that is open." });
      try { await subledgerApi(s, s.book!).dispute(side, { itemId: String(f.get("itemId") ?? ""), reason: String(f.get("reason") ?? ""), ...(amount ? { amount } : {}) }); return { done: "Disputed. The amount stays in ageing, marked disputed." }; }
      catch (e) { return problem(e, "Could not record the dispute."); }
    },
    resolveDispute: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      try { await subledgerApi(s, s.book!).resolveDispute(String(f.get("caseId") ?? ""), String(f.get("resolution") ?? "")); return { done: "Dispute resolved." }; }
      catch (e) { return problem(e, "Could not resolve the dispute."); }
    },
    note: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      const kind = String(f.get("kind") ?? "action");
      const amount = String(f.get("amount") ?? "").trim() ? paise(f.get("amount")) : null;
      try {
        await subledgerApi(s, s.book!).note(side, { partyId: String(f.get("partyId") ?? ""), itemId: String(f.get("itemId") ?? "") || null, kind, note: String(f.get("note") ?? ""),
          amount, promisedFor: String(f.get("promisedFor") ?? "") || null });
        return { done: kind === "reminder" ? "Reminder recorded." : "Noted." };
      } catch (e) { return problem(e, "Could not record the note."); }
    },
    distinct: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      try { await subledgerApi(s, s.book!).distinct(side, { a: String(f.get("a") ?? ""), b: String(f.get("b") ?? ""), reason: String(f.get("reason") ?? "") }); return { done: "Marked as two different documents." }; }
      catch (e) { return problem(e, "Could not record the review."); }
    },
    /** A party's statement pasted as lines "document, date, amount, kind" (amount in rupees, + = owed). */
    statement: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      const partyId = String(f.get("partyId") ?? ""), asOf = String(f.get("asOf") ?? ""), balance = paise(f.get("balance"), true);
      if (!partyId || !ISO.test(asOf) || balance === null) return fail(400, { code: "bad_request", message: "Choose the party, the statement date and its closing balance." });
      const lines: { docNo: string | null; date: string; amount: string; kind: string }[] = [];
      for (const [n, raw] of String(f.get("lines") ?? "").split(/\r?\n/).entries()) {
        if (!raw.trim()) continue;
        const [doc, date, amt, kind] = raw.split(",").map((x) => x.trim());
        const amount = paise(amt ?? null, true);
        if (!date || !ISO.test(date) || amount === null) return fail(400, { code: "bad_line", message: `Line ${n + 1}: write it as document, YYYY-MM-DD, amount, kind (invoice, credit, payment or other).` });
        lines.push({ docNo: doc || null, date, amount, kind: ["invoice", "credit", "payment", "other"].includes(kind ?? "") ? kind! : "invoice" });
      }
      try { const r = await subledgerApi(s, s.book!).statement(side, { partyId, asOf, statementBalance: balance, lines }); return { done: `Reconciled: ${r.matched} document(s) agree; ${r.differences} difference(s) raised as cases.` }; }
      catch (e) { return problem(e, "Could not reconcile the statement."); }
    },
    resolveCase: async ({ request, locals }: RequestEvent) => {
      const s = locals.session!, f = await request.formData();
      try { await subledgerApi(s, s.book!).resolveCase(String(f.get("caseId") ?? ""), String(f.get("resolution") ?? "")); return { done: "Case closed." }; }
      catch (e) { return problem(e, "Could not close the case."); }
    },
  };
}

/** Prepare an operation's plan for the PlanCard (committed through the shared commit action). */
export async function prepare(locals: App.Locals, op: string, input: unknown) {
  const s = locals.session!;
  try { return { plan: await api(s).plan(s.book!, op, input) }; }
  catch (e) { return problem(e, "Could not prepare it."); }
}
export { problem };
