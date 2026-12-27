/**
 * Output formats (laksh, 19 Nov 2026: "generate an Excel statement, export the P&L … code it once; if the ask is
 * recurring you should not code every time; always modular and reusable").
 *
 * A request for a file is not a new feature. Every report the finance tools return is a card of sections, and the
 * web has one Excel writer (apps/web/src/lib/xlsx.ts) that turns any card into a workbook. So an export request is:
 * run the report tool as usual, mark the reply with the format, and the card downloads it with that one writer.
 * Nothing is generated or coded per request, and a new format is added here and in the writer, once.
 */
export type OutputFormat = "xlsx" | "pdf" | "chart";

const XLSX = /\b(excel|xlsx|xls|spread\s?sheet|workbook)\b/i;
const PDF = /\bpdf\b/i;
/** A chart to look at, never the chart of accounts. */
const CHART = /\b(graph|graphs|plot|bar chart|pie chart|line chart|charts?(?!\s+of\s+accounts?))\b/i;
const EXPORT = /\b(export|download|save|generate|give|send|make|create|prepare)\b/i;

/** The output the person asked for, if any: "P&L in Excel", "download it as PDF", "chart of expenses by year". */
export function requestedOutput(text: string): OutputFormat | null {
  if (XLSX.test(text)) return "xlsx";
  // "Attached PDF invoice" names an input, so a PDF is an output only when something is asked to be made as one.
  if (PDF.test(text) && (/\b(as|in|to)\s+(a\s+)?pdf\b/i.test(text) || (EXPORT.test(text) && !/\b(attached|scanned|uploaded|this|the)\s+pdf\b/i.test(text)))) return "pdf";
  if (CHART.test(text)) return "chart";
  if (/\bexport\b/i.test(text) && !/\bexport(s|ed)?\s+(sales|invoice|revenue|of goods|duty|incentive)/i.test(text) && EXPORT.test(text)) return "xlsx";
  return null;
}

/** The data note for the model: the output already exists, so it answers with the report and does not build one. */
export const outputNote = (f: OutputFormat) =>
  `\n\nOutput requested (data): ${f}. Q-Kuber draws the chart and exports Excel and PDF from every report card itself. Run the report tool for what was asked; the card is ${f === "chart" ? "shown as a chart" : "downloaded"} automatically. Never draw a chart with text characters, do not repeat the card's rows, do not write code for the export and do not say it cannot be done. When no report tool gives the figures, put them in one Markdown table, which Q-Kuber can chart and export.`;
