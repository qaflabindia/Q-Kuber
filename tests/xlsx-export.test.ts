import { describe, expect, it } from "vitest";
import { workbook } from "../apps/web/src/lib/xlsx.js";

// laksh (19 Nov 2026): a report must download as an Excel sheet, landscape, years as columns.
describe("report as an Excel workbook", () => {
  const bytes = workbook("Profit and loss trend · FY 2016-17 to FY 2025-26", [
    { title: "Profit and loss by fiscal year", columns: ["Line", "FY 2024-25", "FY 2025-26"], money: [1, 2], rows: [["Sales & <services>", "1085852627", "-1500"]] },
    { title: "Profit and loss by fiscal year", rows: [["second table, same title"]] },
  ]);
  const text = new TextDecoder().decode(bytes);
  it("is a zip with the workbook parts and one sheet per table", () => {
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    for (const part of ["[Content_Types].xml", "xl/workbook.xml", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]) expect(text).toContain(part);
    expect(text).toMatch(/<sheet name="Profit and loss by fiscal year" sheetId="1"/);
    expect(text).toMatch(/<sheet name="Profit and loss by fiscal ye[a-z]* 2" sheetId="2"/);
  });
  it("prints landscape, fitted to the page width", () => {
    expect(text).toContain('orientation="landscape"');
    expect(text).toContain('<pageSetUpPr fitToPage="1"/>');
  });
  it("writes amounts in paise as rupee numbers and escapes text", () => {
    expect(text).toContain("<v>10858526.27</v>");
    expect(text).toContain("<v>-15.00</v>");
    expect(text).toContain("Sales &amp; &lt;services&gt;");
  });
});
