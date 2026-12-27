import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { formatForeign, type ReportBrand, PUBLICATION_FORMATS } from "@kuber/contracts";
import { FinReportError, type KpiReport, type RunManifest, type StatementBundle } from "@kuber/reporting";

export type PublicationFormat = typeof PUBLICATION_FORMATS[number];
export interface PublicationSection { title: string; notes: string[]; columns: string[]; rows: string[][] }
export interface Publication { title: string; subtitle: string; notes: string[]; sections: PublicationSection[] }
type Identity = { brand: ReportBrand; organisation: string; version: number };
const period = (c: { from: string; to: string }) => c.from + " – " + c.to;
const status = (c: { label: string; status: string; reasons: string[] }) =>
  [c.label + " · " + c.status, ...c.reasons].join(" · ");

export function statementPublication(b: StatementBundle, run?: RunManifest): Publication {
  return { title: run?.title || "Financial statements", subtitle: b.bookId + " · " + period(b.periods[0]!),
    notes: [b.book.framework + " · " + b.book.basis, "Presentation currency · " + b.currency,
      b.mapping?.label ?? "No statement mapping", b.mapping?.reviewNote,
      ...(run ? [`Report run ${run.runId} · version ${run.version} · ${run.status}`, "Ledger sequence " + run.sources.ledgerSeq, "Frozen output SHA-256 " + run.outputHash] : [])].filter((x): x is string => !!x),
    sections: Object.values(b.statements).map(s => ({
      title: s.title, notes: [...s.columns.map(status), ...s.exceptions, ...s.checks.filter(c => !c.ok).map(c => c.label + " · " + (c.detail || "Check failed"))],
      columns: ["Line", ...s.columns.map(c => period(c))],
      rows: s.rows.map(r => [[r.section ?? r.group, r.label, r.text].filter(Boolean).join(" · "), ...s.columns.map((_, i) => r.amounts[i] == null ? "—" : formatForeign(BigInt(r.amounts[i]!), b.currency))]),
    })) };
}

export function kpiPublication(r: KpiReport): Publication {
  return { title: "Key performance indicators", subtitle: r.bookId + " · " + period(r.periods[0]!),
    notes: [...r.periodStatus.map(status), ...r.withheld.map(m => m.name + " withheld · " + m.reason)],
    sections: r.metrics.map(m => ({title: m.name, notes: [`Version ${m.version} · ${m.owner} · ${m.definitionStatus}`],
      columns: ["Period", "Value (" + m.unit + ")", "Status and notes"], rows: m.columns.map(c =>
        [period(c), c.value ?? "—", [c.status, ...c.reasons, ...c.notes].join(" · ")]) })) };
}

const media = { html: "text/html; charset=utf-8", md: "text/markdown; charset=utf-8", pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
let active = 0;
export async function publish(report: Publication, identity: Identity, format: PublicationFormat, stem: string) {
  if (active >= 4) throw new FinReportError("writer_busy", "The report writer is busy. Retry shortly.", 503);
  active++;
  try {
    const script = fileURLToPath(new URL("./report-writer.py", import.meta.url));
    const input = JSON.stringify({ ...report, ...identity });
    const content = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(process.env.KUBER_REPORT_PYTHON || "python3", [script, format],
        { encoding: "buffer", timeout: 45000, maxBuffer: 24 * 1024 * 1024 }, (err, output) => {
          if (err) reject(new FinReportError("writer_failed", "Report rendering failed. Check the core report-writer dependencies and logo.", 503));
          else resolve(output);
        });
      child.stdin?.on("error", () => { /* Process exit is handled by the callback. */ });
      child.stdin?.end(input);
    });
    return { content, filename: stem.replace(/[^\w.-]/g, "_").slice(0,140) + "." + format,
      mediaType: media[format], sha256: createHash("sha256").update(content).digest("hex") };
  } finally { active--; }
}
