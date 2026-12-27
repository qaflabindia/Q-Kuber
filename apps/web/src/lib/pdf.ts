/**
 * A report as a PDF, written in the browser with no library: A4 landscape, the column headings repeated on every
 * page, wide tables continued on further pages with the first column repeated, and page numbers. The built-in
 * Helvetica font has no rupee sign, so money prints as figures in rupees; text outside Latin-1 prints as "?".
 */
import { cellNumber, cellText, type ReportTable } from "./report.js";

const W = 842, H = 595, M = 32, SIZE = 8, LINE = 13;
const latin = (s: string) => s.replace(/₹/g, "").replace(/−/g, "-").replace(/[–—]/g, "-").replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  .replace(/…/g, "...").replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
const escape = (s: string) => s.replace(/[\\()]/g, "\\$&");
// Helvetica's average advance is close enough for layout; digits are exactly 0.556 em.
const width = (s: string, size = SIZE) => [...s].reduce((n, c) => n + (/[0-9]/.test(c) ? 0.556 : /[.,:;'|! il]/.test(c) ? 0.28 : /[A-Z]/.test(c) ? 0.68 : 0.52), 0) * size;
const fit = (s: string, max: number) => { if (width(s) <= max) return s; let t = s; while (t && width(`${t}..`) > max) t = t.slice(0, -1); return `${t}..`; };

/** Who the report is for and when it was run (17 Dec 2026). The logo is decoded RGB, with white behind any transparency. */
export interface PdfMeta { organisation?: string; runAt?: string; logo?: { w: number; h: number; rgb: Uint8Array } }
/** "17 Dec 2026, 11:30:42 GMT+5:30": the run time as the person's own clock shows it, zone included. */
export function runStamp(d: Date = new Date()): string {
  const date = d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZoneName: "short" });
  return `${date}, ${time}`;
}

export function pdfBytes(title: string, tables: ReportTable[], meta: PdfMeta = {}): Uint8Array {
  const org = meta.organisation?.trim() ? latin(meta.organisation.trim()) : "", stamp = latin(`Run on ${meta.runAt ?? runStamp()}`), logo = meta.logo;
  const pages: string[] = [];
  let ops: string[] = [], y = 0;
  const text = (x: number, at: number, s: string, size = SIZE, bold = false) => ops.push(`BT /F${bold ? 2 : 1} ${size} Tf ${x.toFixed(1)} ${at.toFixed(1)} Td (${escape(s)}) Tj ET`);
  const rule = (at: number) => ops.push(`0.6 G 0.4 w ${M} ${at.toFixed(1)} m ${W - M} ${at.toFixed(1)} l S 0 G`);
  // Every page says who and when; the first also carries the logo and the entity name in full size.
  const page = () => {
    if (ops.length) pages.push(ops.join("\n"));
    const first = pages.length === 0; ops = []; y = H - M;
    text(W - M - width(stamp, 7), y - 2, stamp, 7);
    if (first && logo) {
      let h = 40, w = h * logo.w / logo.h; if (w > 160) { w = 160; h = w * logo.h / logo.w; }
      ops.push(`q ${w.toFixed(1)} 0 0 ${h.toFixed(1)} ${M} ${(y - h).toFixed(1)} cm /Im1 Do Q`); y -= h + 8;
    }
    if (org) { text(M, y - (first ? 10 : 4), org, first ? 14 : 9, true); y -= first ? 22 : 14; }
    text(M, y - 4, latin(title), first || !org ? 12 : 10, true); y -= 24;
  };
  page();

  for (const t of tables) {
    if (!t.rows.length) continue;
    const n = Math.max(t.columns?.length ?? 0, ...t.rows.map((r) => r.length));
    const body = t.rows.map((r) => Array.from({ length: n }, (_, i) => latin(cellText(r[i], i, t.money))));
    const right = Array.from({ length: n }, (_, i) => i > 0 && t.rows.some((r) => cellNumber(r[i], i, t.money) !== null));
    const widths = Array.from({ length: n }, (_, i) => Math.min(i === 0 ? 230 : 160,
      Math.max(48, width(latin(t.columns?.[i] ?? "")) + 12, ...body.map((r) => width(r[i]!) + 12))));
    // Column groups that fit the page; each repeats the first column.
    const groups: number[][] = [];
    let group = [0], used = widths[0]!;
    for (let i = 1; i < n; i++) {
      if (group.length > 1 && used + widths[i]! > W - 2 * M) { groups.push(group); group = [0]; used = widths[0]!; }
      group.push(i); used += widths[i]!;
    }
    groups.push(group);

    groups.forEach((cols, g) => {
      const heading = () => {
        text(M, y, latin(t.title) + (groups.length > 1 ? ` (columns ${g + 1} of ${groups.length})` : ""), 10, true); y -= 16;
        if (t.columns) {
          let x = M;
          for (const i of cols) { const s = fit(latin(t.columns[i] ?? ""), widths[i]! - 6); text(right[i] ? x + widths[i]! - 4 - width(s) : x, y, s, SIZE, true); x += widths[i]!; }
          rule(y - 4); y -= LINE + 3;
        }
      };
      if (y < M + 70) page();
      heading();
      for (const row of body) {
        if (y < M + 20) { page(); heading(); }
        const bold = /^(total|net )/i.test(row[0]!);
        let x = M;
        for (const i of cols) { const s = fit(row[i]!, widths[i]! - 6); text(right[i] ? x + widths[i]! - 4 - width(s) : x, y, s, SIZE, bold); x += widths[i]!; }
        y -= LINE;
      }
      y -= 14;
    });
  }
  pages.push(ops.join("\n"));

  // Objects: 1 catalog, 2 page tree, 3 and 4 fonts, then a page and its content stream for each page.
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  pages.forEach((content, i) => {
    const footer = `BT /F1 7 Tf ${W - M - 60} 18 Td (Page ${i + 1} of ${pages.length}) Tj ET\nBT /F1 7 Tf ${M} 18 Td (Amounts in INR unless stated. Q-Kuber) Tj ET`;
    const stream = `${content}\n${footer}`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >>${logo ? ` /XObject << /Im1 ${5 + pages.length * 2} 0 R >>` : ""} >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  if (logo) {
    let data = ""; for (let i = 0; i < logo.rgb.length; i += 8192) data += String.fromCharCode(...logo.rgb.subarray(i, i + 8192));
    objects.push(`<< /Type /XObject /Subtype /Image /Width ${logo.w} /Height ${logo.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${logo.rgb.length} >>\nstream\n${data}\nendstream`);
  }
  let doc = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => { const at = doc.length; doc += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = doc.length;
  doc += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  doc += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Uint8Array.from(doc, (c) => c.charCodeAt(0) & 0xff);
}
