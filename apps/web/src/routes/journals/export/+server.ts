/**
 * The filtered day book as CSV: one row per journal line, every journal the filter selects in the window
 * (paged from the core, at most EXPORT_LIMIT journals), with the original-currency detail where a line has it.
 */
import { error } from "@sveltejs/kit";
import { api, type DaybookJournal } from "$lib/server/api";
import { coreQuery, foreignMajor, readDaybookUrl, STATUS_LABEL } from "$lib/daybook";
import type { RequestHandler } from "./$types";

const EXPORT_LIMIT = 20_000;
const cell = (v: string | number | null | undefined) => { const t = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t; };
const rupees = (p: string) => { const v = BigInt(p), a = v < 0n ? -v : v; return `${v < 0n ? "-" : ""}${a / 100n}.${(a % 100n).toString().padStart(2, "0")}`; };

export const GET: RequestHandler = async ({ locals, url }) => {
  const s = locals.session, acc = locals.accounting;
  if (!s?.book || !acc) throw error(401, "Sign in first.");
  const state = readDaybookUrl(url.searchParams, { from: acc.from, to: acc.to, today: acc.today, spec: acc.fiscalCalendar ?? acc.fiscalYearStartMonth });
  const a = api(s);
  const [accounts, parties] = await Promise.all([a.accounts(s.book).catch(() => []), a.parties().catch(() => [])]);
  const names = new Map(accounts.map((x) => [x.account_id, x.name])), pnames = new Map((parties ?? []).map((p) => [p.partyId, p.name]));
  const rows = [["Date", "Voucher type", "Journal", "Ledger position", "Status", "Narration", "Account code", "Account", "Party", "Memo", "Dimensions",
    "Debit (INR)", "Credit (INR)", "Currency", "Foreign amount", "Rate", "Reporting currency", "Reporting amount", "Reporting rate", "Recorded by"]];
  let cursor: string | null = null, n = 0;
  do {
    const page = await a.searchJournals(s.book, coreQuery({ ...state, cursor: null }, 200, cursor));
    for (const j of page.items as DaybookJournal[]) {
      n++;
      for (const l of j.lines) {
        const amt = BigInt(l.amount), dims = Object.entries(l.dimensions ?? {}).filter(([k]) => k !== "memo").map(([k, v]) => `${k}=${v}`).join("; ");
        rows.push([j.txn_date, j.voucher_type, j.journal_id, String(j.seq), STATUS_LABEL[j.status] ?? j.status, j.narration, l.accountId, names.get(l.accountId) ?? "",
          l.partyId ? pnames.get(l.partyId) ?? l.partyId : "", l.memo ?? "", dims, amt > 0n ? rupees(l.amount) : "", amt < 0n ? rupees((-amt).toString()) : "",
          l.fx?.currency ?? "", l.fx ? foreignMajor(l.fx.amount, l.fx.currency) : "", l.fx?.rate ?? "", l.reporting?.currency ?? "", l.reporting ? foreignMajor(l.reporting.amount, l.reporting.currency) : "", l.reporting?.rate ?? "", j.principal]);
      }
    }
    cursor = page.next;
  } while (cursor && n < EXPORT_LIMIT);
  const body = rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
  const name = `daybook-${state.window.from}-to-${state.window.to}.csv`;
  return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`,
    ...(cursor ? { "x-kuber-truncated": `first ${EXPORT_LIMIT} journals` } : {}) } });
};
