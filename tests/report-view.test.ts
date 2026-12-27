import { describe, expect, it } from "vitest";
import { cellNumber, cellText, chartOf, numericColumns, parseAnswer, periodsAcross, type ReportTable } from "../apps/web/src/lib/report.ts";
import { pdfBytes, runStamp } from "../apps/web/src/lib/pdf.ts";
import { personalTool } from "../apps/core/src/community.ts";
import { requestedOutput } from "../apps/core/src/copilot/output-format.ts";

const trend: ReportTable = { title: "Profit and loss by fiscal year", columns: ["Line", "FY 2024-25", "FY 2025-26", "FY 2025-26 YoY %"], money: [1, 2],
  rows: [["Sales", "10000000", "15000000", "50.00%"], ["Total income", "10000000", "15000000", "50.00%"], ["Surplus", "-500", "200", "n/a"]] };

describe("answers and reports are drawn, not dumped", () => {
  it("reads a Markdown table, list and heading out of an answer, keeping the rest as text", () => {
    const b = parseAnswer("## Expenses\n\nTwo lines:\n\n| Head | FY25 |\n|---|---:|\n| Rent | ₹1,00,000 |\n| **Fuel** | -₹50 |\n\n- one\n- two\n<script>x</script>");
    expect(b.map((x) => x.type)).toEqual(["h", "p", "table", "list", "p"]);
    expect(b[2]).toMatchObject({ table: { title: "Expenses", columns: ["Head", "FY25"], rows: [["Rent", "₹1,00,000"], ["Fuel", "-₹50"]] } });
    expect(b[4]).toEqual({ type: "p", text: "<script>x</script>" });
  });
  it("finds the figure columns and draws years across with the headline rows", () => {
    expect(numericColumns(trend)).toEqual([1, 2, 3]);
    expect(periodsAcross(trend)).toBe(true);
    expect(cellText("15000000", 2, trend.money)).toBe("₹1,50,000.00");
    expect(cellNumber("-₹50", 1)).toBe(-50);
    const c = chartOf(trend, true)!;
    expect(c.labels).toEqual(["FY 2024-25", "FY 2025-26"]);
    expect(c.series.map((s) => s.name)).toContain("Total income");
    expect(c.series.find((s) => s.name === "Total income")!.values).toEqual([100000, 150000]);
  });
  it("writes a PDF whose page count and offsets agree, continuing long and wide tables", () => {
    const wide: ReportTable = { title: "Wide", columns: ["Line", ...Array.from({ length: 20 }, (_, i) => `FY ${2000 + i}`)],
      rows: Array.from({ length: 120 }, (_, r) => [`Line ${r} (a)`, ...Array.from({ length: 20 }, () => "₹1,00,00,000.00")]) };
    const doc = Buffer.from(pdfBytes("P&L · test", [wide])).toString("latin1");
    const pages = Number(/\/Type \/Pages \/Count (\d+)/.exec(doc)![1]);
    expect(pages).toBeGreaterThan(3);
    expect(doc).toContain(`(Page ${pages} of ${pages})`);
    expect(doc).toContain("Line 119 \\(a\\)");
    const xref = Number(/startxref\n(\d+)/.exec(doc)![1]);
    expect(doc.slice(xref, xref + 4)).toBe("xref");
    const first = Number(/0000000000 65535 f \n(\d{10})/.exec(doc)![1]);
    expect(doc.slice(first, first + 7)).toBe("1 0 obj");
  });
  it("stamps every page with the run date and time, and names the organisation (17 Dec 2026)", () => {
    const wide: ReportTable = { title: "Wide", columns: ["Line", ...Array.from({ length: 20 }, (_, i) => `FY ${2000 + i}`)],
      rows: Array.from({ length: 120 }, (_, r) => [`Line ${r}`, ...Array.from({ length: 20 }, () => "₹1,00,00,000.00")]) };
    const doc = Buffer.from(pdfBytes("Cash position · 2026-12-17", [wide], { organisation: "Aster (Demo) Pvt Ltd", runAt: "17 Dec 2026, 11:30:42 GMT+5:30" })).toString("latin1");
    const pages = Number(/\/Type \/Pages \/Count (\d+)/.exec(doc)![1]);
    expect(pages).toBeGreaterThan(3);
    expect(doc.split("(Run on 17 Dec 2026, 11:30:42 GMT+5:30)").length - 1).toBe(pages);     // once on every page
    expect(doc.split("(Aster \\(Demo\\) Pvt Ltd)").length - 1).toBe(pages);
    expect(doc).not.toContain("/XObject");                                                    // no logo given, none drawn
  });
  it("with no meta it still carries a run stamp for now and no organisation line", () => {
    const doc = Buffer.from(pdfBytes("T", [{ title: "A", columns: ["x", "y"], rows: [["a", "1"]] }])).toString("latin1");
    expect(doc).toMatch(/\(Run on \d{2} \w{3} \d{4}, \d{2}:\d{2}:\d{2}/);
    expect(runStamp(new Date(2026, 11, 17, 11, 30, 42))).toMatch(/^17 Dec 2026, 11:30:42/);
  });
  it("draws a logo once, on the first page, and the file's offsets still agree", () => {
    const logo = { w: 4, h: 2, rgb: Uint8Array.from({ length: 4 * 2 * 3 }, (_, i) => i * 7 % 256) };
    const wide: ReportTable = { title: "Wide", columns: ["Line", ...Array.from({ length: 20 }, (_, i) => `FY ${2000 + i}`)],
      rows: Array.from({ length: 120 }, (_, r) => [`Line ${r}`, ...Array.from({ length: 20 }, () => "₹1,00,00,000.00")]) };
    const bytes = pdfBytes("T", [wide], { organisation: "Aster", runAt: "now", logo });
    const doc = Buffer.from(bytes).toString("latin1");
    const pages = Number(/\/Type \/Pages \/Count (\d+)/.exec(doc)![1]);
    expect(doc.split("/Im1 Do").length - 1).toBe(1);
    expect(doc).toContain(`/XObject << /Im1 ${5 + pages * 2} 0 R >>`);
    const image = /(\d+) 0 obj\n<< \/Type \/XObject \/Subtype \/Image \/Width 4 \/Height 2 \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/Length 24 >>/.exec(doc)!;
    expect(Number(image[1])).toBe(5 + pages * 2);
    const at = doc.indexOf("stream\n", image.index) + 7;
    expect([...Buffer.from(doc.slice(at, at + 24), "latin1")]).toEqual([...logo.rgb]);       // the pixels are stored as given
    const xref = Number(/startxref\n(\d+)/.exec(doc)![1]);
    expect(doc.slice(xref, xref + 4)).toBe("xref");
    expect(/xref\n0 (\d+)/.exec(doc)![1]).toBe(String(5 + pages * 2 + 1));                    // one entry for the image object
    const offsets = [...doc.slice(xref).matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]));
    offsets.forEach((o, i) => expect(doc.slice(o, o + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
  });
  it("hears a PDF or chart request but not an attached PDF or the chart of accounts", () => {
    expect(requestedOutput("P&L for 5 years as PDF")).toBe("pdf");
    expect(requestedOutput("show a chart of expenses")).toBe("chart");
    expect(requestedOutput("show the chart of accounts")).toBeNull();
    expect(requestedOutput("record the attached PDF invoice")).toBeNull();
  });
  it("lets a free user's assistant read and record, never prepare Premium work", () => {
    expect(personalTool("kuber_statement_trend", {}, true)).toBe(true);
    expect(personalTool("kuber_record", {}, false)).toBe(true);
    expect(personalTool("kuber_journal", { voucherType: "payment" }, false)).toBe(true);
    for (const name of ["kuber_journal", "kuber_allocate", "kuber_close", "kuber_run_script", "kuber_schedule_task", "ext_bank_pay"])
      expect(personalTool(name, { voucherType: "sales" }, false), name).toBe(false);
  });
});
