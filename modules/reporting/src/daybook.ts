/**
 * Day book search (the transactions page): journals selected by a DaybookFilter, one page at a time with a
 * keyset cursor, newest first. Structured filters (dates, voucher type, account, party, dimension, currency,
 * status, amount, who recorded it) run in SQL on one row per journal (its first line). Narrations are sealed
 * at rest, so free text is matched here after opening them, batch by batch, scanning at most SCAN_LIMIT
 * journals per request; the page then says how far it searched and carries a cursor to continue.
 */
import { isToken, type TenantKeys } from "@kuber/crypto";
import type { DaybookFilter, DaybookSort, DaybookStatus } from "@kuber/contracts";
import type { EventStore } from "@kuber/eventstore";

export const DAYBOOK_MAX_PAGE = 200;
/** Most journals one free-text request opens and reads before returning a partial page with a cursor. */
export const SCAN_LIMIT = 2000;
const BATCH = 250;

export interface DaybookLine {
  accountId: string; amount: string; partyId: string | null; memo: string | null; dimensions: Record<string, string>;
  fx: { currency: string; amount: string; rate?: string; kind: string; [k: string]: unknown } | null;
  /** The line in the unit's reporting currency (multi-currency), when it reports in another currency. */
  reporting: { currency: string; amount: string; rate?: string; [k: string]: unknown } | null;
}
export interface DaybookJournal {
  journal_id: string; seq: number; txn_date: string; narration: string; provisional: boolean; reverses: string | null;
  principal: string; voucher_type: string; status: DaybookStatus; reversed_by: string | null;
  /** Sum of the journal's debits, paise. */
  total: string;
  /** Foreign currencies on its lines (empty: book currency only). */
  currencies: string[];
  lines: DaybookLine[];
}
export interface DaybookPage {
  items: DaybookJournal[];
  /** Cursor for the next page; null when nothing further matches. */
  next: string | null;
  /** Journals examined for free text (equal to items.length without it). */
  scanned: number;
  /** Over everything the structured filters select (without free text, which is only known as far as it was scanned). */
  summary: { count: number; total: string } | null;
  /** Voucher types and foreign currencies present in the period, for the filter chips. */
  facets: { voucherTypes: { type: string; count: number }[]; currencies: string[] };
}

type Cursor = [string | null, number];
const enc = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function dec(s: string | undefined): Cursor | null {
  if (!s) return null;
  let c: unknown;
  try { c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")); } catch { c = null; }
  if (!Array.isArray(c) || c.length !== 2 || !Number.isInteger(c[1]) || (c[0] !== null && typeof c[0] !== "string")) throw Object.assign(new Error("Invalid day book cursor"), { statusCode: 400 });
  return c as Cursor;
}

interface Head { journal_id: string; seq: number; txn_date: string; narration: string; provisional: boolean; reverses: string | null; principal: string;
  voucher_type: string; total: string; reversed_by: string | null }

const statusOf = (h: Pick<Head, "reverses" | "reversed_by" | "provisional">): DaybookStatus =>
  h.reverses ? "reversal" : h.reversed_by ? "reversed" : h.provisional ? "provisional" : "posted";

/** "12,500.50" style rupees of a paise total, with and without grouping, for free-text amount matches. */
function amountText(paise: string): string {
  const v = BigInt(paise), r = v / 100n, p = (v % 100n).toString().padStart(2, "0");
  const plain = r.toString(), indian = Number(r).toLocaleString("en-IN");
  return `${plain} ${plain}.${p} ${indian} ${indian}.${p}`;
}

export async function searchDaybook(store: EventStore, tenantId: string, bookId: string, f: DaybookFilter,
  page: { limit?: number; cursor?: string; bookCurrency?: string; partyNames?: ReadonlyMap<string, string>;
    /** false: the page only, without the count, total and facets, which aggregate the whole selection (a bounded read for the agent). */
    aggregates?: boolean } = {}): Promise<DaybookPage> {
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? 50) || 1, 1), DAYBOOK_MAX_PAGE);
  const sort: DaybookSort = f.sort ?? "date";
  const base = page.bookCurrency ?? "INR";
  const foreign = (f.currencies ?? []).filter((c) => c !== base), wantsBase = (f.currencies ?? []).includes(base);
  const q = f.q?.trim().toLowerCase();
  const terms = q ? q.split(/\s+/).map((t) => t.replace(/,/g, "")).filter(Boolean) : [];
  let cursor = dec(page.cursor);
  const keys = await store.keys(tenantId);

  return store.tenantTx(tenantId, async (tx) => {
    // ---- the structured filter, on the journal's first line (journal-level fields are equal on every line)
    const where = (withCursor: Cursor | null) => tx`
      h.tenant_id = ${tenantId} AND h.book_id = ${bookId} AND h.line_no = 1
      ${f.from ? tx`AND h.txn_date >= ${f.from}::date` : tx``}
      ${f.to ? tx`AND h.txn_date <= ${f.to}::date` : tx``}
      ${f.voucherTypes?.length ? tx`AND h.voucher_type = ANY(${f.voucherTypes}::text[])` : tx``}
      ${f.by === "agent" ? tx`AND h.principal LIKE 'agent:%'` : f.by === "human" ? tx`AND h.principal NOT LIKE 'agent:%'` : tx``}
      ${f.accounts?.length ? tx`AND EXISTS (SELECT 1 FROM reporting.lines l WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id AND l.account_id = ANY(${f.accounts}::text[]))` : tx``}
      ${f.parties?.length ? tx`AND EXISTS (SELECT 1 FROM reporting.lines l WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id AND l.party_id = ANY(${f.parties}::text[]))` : tx``}
      ${f.dimensions && Object.keys(f.dimensions).length ? tx`AND EXISTS (SELECT 1 FROM reporting.lines l WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id AND l.dimensions @> ${JSON.stringify(f.dimensions)}::text::jsonb)` : tx``}
      ${f.currencies?.length ? tx`AND (${foreign.length ? tx`EXISTS (SELECT 1 FROM reporting.lines l WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id AND l.fx->>'currency' = ANY(${foreign}::text[]))` : tx`false`}
          ${wantsBase ? tx`OR NOT EXISTS (SELECT 1 FROM reporting.lines l WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id AND l.fx IS NOT NULL)` : tx``})` : tx``}
      ${f.statuses?.length ? tx`AND (CASE WHEN h.reverses IS NOT NULL THEN 'reversal' WHEN rv.journal_id IS NOT NULL THEN 'reversed'
          WHEN h.provisional THEN 'provisional' ELSE 'posted' END) = ANY(${f.statuses}::text[])` : tx``}
      ${f.minAmount ? tx`AND t.total >= ${f.minAmount}::numeric` : tx``}
      ${f.maxAmount ? tx`AND t.total <= ${f.maxAmount}::numeric` : tx``}
      ${withCursor ? (sort === "posted" ? tx`AND h.seq < ${withCursor[1]}`
        : sort === "amount" ? tx`AND (t.total, h.seq) < (${withCursor[0]}::numeric, ${withCursor[1]}::int)`
        : tx`AND (h.txn_date, h.seq) < (${withCursor[0]}::date, ${withCursor[1]}::int)`) : tx``}`;
    const from = tx`reporting.lines h
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(l.amount) FILTER (WHERE l.amount > 0), 0) AS total FROM reporting.lines l
        WHERE l.tenant_id = h.tenant_id AND l.journal_id = h.journal_id) t
      LEFT JOIN LATERAL (SELECT r.journal_id FROM reporting.lines r WHERE r.tenant_id = h.tenant_id AND r.book_id = h.book_id
        AND r.line_no = 1 AND r.reverses = h.journal_id LIMIT 1) rv ON true`;
    const order = sort === "posted" ? tx`h.seq DESC` : sort === "amount" ? tx`t.total DESC, h.seq DESC` : tx`h.txn_date DESC, h.seq DESC`;
    const heads = (c: Cursor | null, n: number) => tx<Head[]>`
      SELECT h.journal_id, h.seq, h.txn_date::text AS txn_date, h.narration, h.provisional, h.reverses, h.principal, h.voucher_type,
             t.total::text AS total, rv.journal_id AS reversed_by
      FROM ${from} WHERE ${where(c)} ORDER BY ${order} LIMIT ${n}`;
    const cursorOf = (h: Head): Cursor => [sort === "posted" ? null : sort === "amount" ? h.total : h.txn_date, h.seq];

    const linesOf = async (ids: string[]) => {
      if (!ids.length) return new Map<string, DaybookLine[]>();
      const rows = await tx<{ journal_id: string; lines: DaybookLine[] }[]>`
        SELECT journal_id, json_agg(json_build_object('accountId', account_id, 'amount', amount::text, 'partyId', party_id,
          'memo', dimensions->>'memo', 'dimensions', dimensions, 'fx', fx, 'reporting', reporting) ORDER BY line_no) AS lines
        FROM reporting.lines WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND journal_id = ANY(${ids}::text[]) GROUP BY journal_id`;
      return new Map(rows.map((r) => [r.journal_id, r.lines]));
    };
    const open = (h: Head) => (isToken(h.narration) ? keys.openText(h.narration, `reporting.lines.narration|${h.journal_id}`) : h.narration);
    const build = (h: Head, lines: DaybookLine[]): DaybookJournal => {
      const { reversed_by, ...rest } = h;
      return { ...rest, narration: open(h), reversed_by, status: statusOf(h), lines: lines.map((l) => ({ ...l, dimensions: l.dimensions ?? {} })),
        currencies: [...new Set(lines.flatMap((l) => (l.fx?.currency ? [l.fx.currency] : [])))].sort() };
    };

    const items: DaybookJournal[] = [];
    let next: string | null = null, scanned = 0;
    if (!terms.length) {
      const hs = await heads(cursor, limit + 1);
      const shown = hs.slice(0, limit), ls = await linesOf(shown.map((h) => h.journal_id));
      for (const h of shown) items.push(build(h, ls.get(h.journal_id) ?? []));
      scanned = shown.length;
      if (hs.length > limit && shown.length) next = enc(cursorOf(shown.at(-1)!));
    } else {
      const names = new Map((await tx<{ account_id: string; name: string }[]>`
        SELECT account_id, name FROM reporting.accounts WHERE tenant_id = ${tenantId} AND book_id = ${bookId}`).map((a) => [a.account_id, a.name]));
      const matches = (j: DaybookJournal) => {
        const hay = [j.narration, j.journal_id, j.voucher_type.replace(/_/g, " "), j.status, amountText(j.total), ...j.currencies,
          ...j.lines.flatMap((l) => [l.accountId, names.get(l.accountId) ?? "", l.partyId ?? "", l.partyId ? page.partyNames?.get(l.partyId) ?? "" : "",
            l.memo ?? "", ...Object.values(l.dimensions ?? {}), l.fx ? `${l.fx.currency} ${amountText(BigInt(l.fx.amount) < 0n ? (-BigInt(l.fx.amount)).toString() : l.fx.amount)}` : ""])]
          .join(" \u0001 ").toLowerCase().replace(/,/g, "");
        return terms.every((t) => hay.includes(t));
      };
      scan: while (scanned < SCAN_LIMIT) {
        const n = Math.min(BATCH, SCAN_LIMIT - scanned), hs = await heads(cursor, n);
        const ls = await linesOf(hs.map((h) => h.journal_id));
        for (const h of hs) {
          scanned++; cursor = cursorOf(h);
          const j = build(h, ls.get(h.journal_id) ?? []);
          if (matches(j)) items.push(j);
          if (items.length === limit) { next = enc(cursorOf(h)); break scan; }
        }
        // a short batch is the end of the selection; a full one may have more behind it
        if (hs.length < n) { next = null; break; }
        next = cursor ? enc(cursor) : null;
      }
    }

    if (page.aggregates === false) return { items, next, scanned, summary: null, facets: { voucherTypes: [], currencies: [] } };
    const [sum] = terms.length ? [null] : await tx<{ count: number; total: string }[]>`
      SELECT count(*)::int AS count, COALESCE(SUM(t.total), 0)::text AS total FROM ${from} WHERE ${where(null)}`;
    const vts = await tx<{ type: string; count: number }[]>`
      SELECT voucher_type AS type, count(*)::int AS count FROM reporting.lines
      WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND line_no = 1
        ${f.from ? tx`AND txn_date >= ${f.from}::date` : tx``} ${f.to ? tx`AND txn_date <= ${f.to}::date` : tx``}
      GROUP BY 1 ORDER BY 2 DESC, 1`;
    const curs = await tx<{ currency: string }[]>`
      SELECT DISTINCT fx->>'currency' AS currency FROM reporting.lines
      WHERE tenant_id = ${tenantId} AND book_id = ${bookId} AND fx IS NOT NULL
        ${f.from ? tx`AND txn_date >= ${f.from}::date` : tx``} ${f.to ? tx`AND txn_date <= ${f.to}::date` : tx``}
      ORDER BY 1`;
    return { items, next, scanned, summary: sum ?? null, facets: { voucherTypes: vts, currencies: curs.map((c) => c.currency).filter(Boolean) } };
  });
}

/** Saved day book views: a named filter (its URL form), the member's own or shared with every member of the book. */
export interface DaybookView { viewId: string; name: string; query: string; shared: boolean; owner: string; createdAt: string }
