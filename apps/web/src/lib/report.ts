/**
 * What the report viewer, the chat answer and the PDF writer share: how a cell reads, which cells are numbers,
 * what to draw as a chart, and the small part of Markdown an answer may use. No HTML is ever built from an
 * answer: the parser returns plain data and Svelte renders it, so model or book text cannot inject markup.
 */
import { inr } from "./format.js";
import type { SheetTable } from "./xlsx.js";

export type ReportTable = SheetTable & { kind?: "kv" | "table" };

const PAISE = /^-?\d+$/;

/** A cell as the person reads it. Money arrives as paise; everything else is shown as given. */
export const cellText = (v: unknown, col: number, money?: number[]): string =>
  money?.includes(col) && typeof v === "string" && PAISE.test(v) ? inr(v) : String(v ?? "");

export type Unit = "" | "L" | "Cr";
/** A money cell shown in lakhs or crores (two decimals, rounded for reading only; downloads keep paise). */
export function scaledText(v: unknown, col: number, money: number[] | undefined, unit: Unit): string {
  if (!unit || !money?.includes(col) || typeof v !== "string" || !PAISE.test(v)) return cellText(v, col, money);
  const rupees = Number(v) / 100 / (unit === "L" ? 1e5 : 1e7);
  return `${rupees < 0 ? "−" : ""}₹${Math.abs(rupees).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${unit}`;
}

/** A cell as a number for charts and alignment: rupees for money, the figure for "12.5%" or "₹1,23,456", else null. */
export function cellNumber(v: unknown, col: number, money?: number[]): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (money?.includes(col) && PAISE.test(s)) return Number(s) / 100;
  const t = s.replace(/[₹,\s%+]|Rs\.?|INR/g, "").replace(/^−/, "-").replace(/^\((.*)\)$/, "-$1");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

const columnNames = (t: ReportTable): string[] =>
  t.columns ?? Array.from({ length: Math.max(0, ...t.rows.map((r) => r.length)) }, (_, i) => (i === 0 ? "Item" : "Value"));

const percentColumn = (t: ReportTable, i: number) =>
  /%|yoy|cagr/i.test(columnNames(t)[i] ?? "") || t.rows.some((r) => String(r[i] ?? "").trim().endsWith("%"));

/** Columns that hold figures (never the first, which names the row). */
export function numericColumns(t: ReportTable): number[] {
  return columnNames(t).map((_, i) => i).filter((i) => i > 0 && t.rows.some((r) => cellNumber(r[i], i, t.money) !== null)
    && t.rows.every((r) => !String(r[i] ?? "").trim() || cellNumber(r[i], i, t.money) !== null || /^n\/a|^-$|^—$/i.test(String(r[i]))));
}

export type Series = { name: string; values: (number | null)[] };
export type Chart = { labels: string[]; series: Series[]; options: string[] };

const PERIOD = /\bFY ?\d|\b(19|20)\d\d\b|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b|\bQ[1-4]\b|\bH[12]\b/;
const HEADLINE = /^(total\b|net (profit|surplus|loss|income)|surplus\b|profit\b|loss\b)/i;

/** Are the figure columns periods (years, months, quarters)? Then time runs along the chart and each row is a series. */
export function periodsAcross(t: ReportTable): boolean {
  const cols = numericColumns(t).filter((i) => !percentColumn(t, i));
  return cols.length >= 2 && cols.every((i) => PERIOD.test(columnNames(t)[i]!));
}

/** `picked`: names of the rows to draw when periods run across; by default the headline rows. */
export function chartOf(t: ReportTable, across: boolean, picked?: string[]): Chart | null {
  const cols = numericColumns(t).filter((i) => !percentColumn(t, i));
  if (!cols.length || !t.rows.length) return null;
  const names = columnNames(t);
  const rows = t.rows.filter((r) => cols.some((i) => cellNumber(r[i], i, t.money) !== null));
  if (!rows.length) return null;
  if (across) {
    const options = rows.map((r) => String(r[0] ?? ""));
    const headline = options.filter((n) => HEADLINE.test(n));
    const chosen = picked?.length ? picked : (headline.length ? headline : options).slice(0, 3);
    return { labels: cols.map((i) => names[i]!), options,
      series: rows.filter((r) => chosen.includes(String(r[0] ?? ""))).slice(0, 6)
        .map((r) => ({ name: String(r[0] ?? ""), values: cols.map((i) => cellNumber(r[i], i, t.money)) })) };
  }
  const body = rows.filter((r) => !/^total\b/i.test(String(r[0] ?? "")));
  const shown = (body.length ? body : rows).slice(0, 40);
  return { labels: shown.map((r) => String(r[0] ?? "")), options: [],
    series: cols.slice(0, 4).map((i) => ({ name: names[i]!, values: shown.map((r) => cellNumber(r[i], i, t.money)) })) };
}

export type Block =
  | { type: "p"; text: string }
  | { type: "h"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "code"; text: string }
  | { type: "table"; table: ReportTable };

const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
const RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const plain = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");

/** Headings, lists, tables, fenced code and paragraphs; anything else stays as written. */
export function parseAnswer(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let para: string[] = [], heading = "";
  const flush = () => { if (para.length) out.push({ type: "p", text: para.join("\n") }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const head = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    const item = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i]!);
      out.push({ type: "code", text: code.join("\n") });
    } else if (line.includes("|") && RULE.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-")) {
      flush();
      const columns = cells(line).map(plain), rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i++) rows.push(cells(lines[i]!).map(plain));
      i--;
      out.push({ type: "table", table: { title: heading || "Table", kind: "table", columns, rows } });
    } else if (head) {
      flush(); heading = plain(head[1]!.trim()); out.push({ type: "h", text: heading });
    } else if (item) {
      flush();
      const ordered = !!item[1], last = out.at(-1);
      if (last?.type === "list" && last.ordered === ordered) last.items.push(item[2]!);
      else out.push({ type: "list", ordered, items: [item[2]!] });
    } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return out;
}

/** `**bold**` and `code` inside a line, as pieces to render. */
export function inline(text: string): { text: string; mark: "" | "b" | "code" }[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((s) =>
    s.startsWith("**") && s.endsWith("**") && s.length > 4 ? { text: s.slice(2, -2), mark: "b" as const }
      : s.startsWith("`") && s.endsWith("`") && s.length > 2 ? { text: s.slice(1, -1), mark: "code" as const }
        : { text: s, mark: "" as const });
}

export const fileName = (title: string) => title.replace(/[\\/:*?"<>|·]+/g, " ").replace(/\s+/g, " ").trim() || "Q-Kuber report";
