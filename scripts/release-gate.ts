/**
 * Static release-candidate gate for the dependency-aware delivery register.
 *
 * This is deliberately fail-closed: a task is eligible only when its register status explicitly
 * starts with "Completed" or "Fully delivered" and does not contain a qualification such as
 * "partial", "blocked", or "not target architecture". Engineering evidence is not promoted to
 * publish readiness by this script; named sign-offs and production checks remain separate gates.
 * Kuber's own delivery register is not published; pass one in the same format with --register <file>.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_PREREQUISITES = ["T00", "T01", "D01", "T02", "D02", "D03", "D04", "D05", "D06", "D07", "D08", "D09"] as const;
export type ReleasePrerequisite = (typeof RELEASE_PREREQUISITES)[number];

export interface DeliveryRow {
  id: string;
  status: string;
  dependsOn: string;
  evidence: string;
}

export interface ReleaseGateResult {
  ready: boolean;
  blockers: Array<{ id: string; reason: string }>;
  rows: DeliveryRow[];
}

function cells(line: string): string[] {
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return body.split("|").map((value) => value.trim());
}

function idFrom(cell: string): string | null {
  const match = cell.match(/^\*\*([A-Z]\d+)\b/);
  return match?.[1] ?? null;
}

/** Parse only the dependency-aware task register, not the module summary table. */
export function parseDeliveryRegister(markdown: string): DeliveryRow[] {
  const lines = markdown.split("\n");
  const header = lines.findIndex((line) => line.includes("| Task | Priority | Layer | Status | Deliverable | Depends on | Exit evidence |"));
  if (header < 0) throw new Error("delivery register task table is missing");
  const rows: DeliveryRow[] = [];
  for (let i = header + 2; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim().startsWith("|")) break;
    const values = cells(line);
    if (values.length !== 7) throw new Error(`delivery register line ${i + 1} has ${values.length} cells; expected 7`);
    const id = idFrom(values[0]!);
    if (!id) continue;
    rows.push({ id, status: values[3]!, dependsOn: values[5]!, evidence: values[6]! });
  }
  return rows;
}

const isComplete = (status: string): boolean =>
  /^(?:\*\*)?(?:Completed|Fully delivered)\b/i.test(status) && !/partial|blocked|not target architecture|open/i.test(status);

export function evaluateReleaseGate(markdown: string): ReleaseGateResult {
  const rows = parseDeliveryRegister(markdown);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const blockers: ReleaseGateResult["blockers"] = [];
  for (const id of RELEASE_PREREQUISITES) {
    const row = byId.get(id);
    if (!row) { blockers.push({ id, reason: "task is missing from the delivery register" }); continue; }
    if (!isComplete(row.status)) blockers.push({ id, reason: `status is not complete: ${row.status}` });
    if (!row.evidence.trim()) blockers.push({ id, reason: "exit evidence is empty" });
  }
  return { ready: blockers.length === 0, blockers, rows };
}

export function formatReleaseGate(result: ReleaseGateResult): string {
  if (result.ready) return "release-gate: READY — all D10 prerequisites are explicitly complete";
  return [
    `release-gate: BLOCKED — ${result.blockers.length} prerequisite blocker(s)`,
    ...result.blockers.map((blocker) => `- ${blocker.id}: ${blocker.reason}`),
  ].join("\n");
}

export function main(argv = process.argv.slice(2)): number {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const register = argv.find((arg, index) => argv[index - 1] === "--register") ?? "docs/Module-Delivery-Register.md";
  if (!existsSync(resolve(root, register))) {
    console.error(`release-gate: BLOCKED — ${register} not found; Kuber's own register is not published, pass yours with --register <file>`);
    return 1;
  }
  const result = evaluateReleaseGate(readFileSync(resolve(root, register), "utf8"));
  console.log(formatReleaseGate(result));
  return result.ready ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
