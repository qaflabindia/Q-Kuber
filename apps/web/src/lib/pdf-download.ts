import { pdfBytes, runStamp, type PdfMeta } from "./pdf";
import { fileName, type ReportTable } from "./report";

/** The logo as plain RGB on white, sized for a page header (at most 480 x 160 px), or null when it cannot be read. */
async function decodeLogo(png: string): Promise<PdfMeta["logo"] | null> {
  try {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const scale = Math.min(1, 480 / bitmap.width, 160 / bitmap.height);
    const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
    const g = canvas.getContext("2d"); if (!g) return null;
    g.fillStyle = "white"; g.fillRect(0, 0, w, h); g.drawImage(bitmap, 0, 0, w, h);
    const rgba = g.getImageData(0, 0, w, h).data, rgb = new Uint8Array(w * h * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4) { rgb[j++] = rgba[i]!; rgb[j++] = rgba[i + 1]!; rgb[j++] = rgba[i + 2]!; }
    return { w, h, rgb };
  } catch { return null; }
}

/** The organisation's name and logo for the page header. Any failure gives a PDF without them, never no PDF. */
async function brand(): Promise<Pick<PdfMeta, "organisation" | "logo">> {
  try {
    const r = await fetch("/report-brand", { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return {};
    const b = await r.json() as { name?: string; logoPng?: string | null };
    const logo = b.logoPng ? await decodeLogo(b.logoPng) : null;
    return { ...(b.name ? { organisation: b.name } : {}), ...(logo ? { logo } : {}) };
  } catch { return {}; }
}

/** Save the report as `<title>.pdf` in the browser, with the organisation's name and logo and the time it was run. */
export async function downloadPdf(title: string, tables: ReportTable[]): Promise<void> {
  const runAt = runStamp();                       // the moment the person asked, not when the logo finished loading
  const meta: PdfMeta = { runAt, ...await brand() };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([pdfBytes(title, tables, meta) as BlobPart], { type: "application/pdf" }));
  a.download = `${fileName(title)}.pdf`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
