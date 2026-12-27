import { workbook, type SheetTable } from "./xlsx";

/** Save the report as `<title>.xlsx` in the browser. */
export function downloadWorkbook(title: string, tables: SheetTable[]): void {
  const bytes = workbook(title, tables);
  const blob = new Blob([bytes as BlobPart], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${title.replace(/[\\/:*?"<>|·]+/g, " ").replace(/\s+/g, " ").trim() || "Q-Kuber report"}.xlsx`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
