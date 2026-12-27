/**
 * Last outcome of each operator check that runs outside the core (design 16.9, "Alerts that wake someone"):
 * chain and digest verification, signature re-verification and the nightly backup. Written on the owner
 * connection by the tool that ran the check, read by /metrics. Only the outcome and a short detail are kept;
 * the full report stays with the tool's own output.
 */
import type { Sql } from "postgres";

/** Every check /metrics reports, so each alert rule has its series even before the check has ever run. */
export const MONITORED_CHECKS = ["integrity", "signatures", "backup", "gasti"] as const;
export type CheckName = (typeof MONITORED_CHECKS)[number];

export async function recordCheck(owner: Sql, check: CheckName, ok: boolean, detail = ""): Promise<void> {
  if (!(MONITORED_CHECKS as readonly string[]).includes(check)) throw new Error(`unknown check "${check}"; one of ${MONITORED_CHECKS.join(", ")}`);
  const d = detail.replace(/\s+/g, " ").trim().slice(0, 500);
  await owner`
    INSERT INTO es.check_status (check_name, last_ok_at, last_failed_at, last_detail)
    VALUES (${check}, CASE WHEN ${ok}::boolean THEN now() END, CASE WHEN ${ok}::boolean THEN NULL ELSE now() END, ${d})
    ON CONFLICT (check_name) DO UPDATE SET
      last_ok_at = CASE WHEN ${ok}::boolean THEN now() ELSE es.check_status.last_ok_at END,
      last_failed_at = CASE WHEN ${ok}::boolean THEN es.check_status.last_failed_at ELSE now() END,
      last_detail = EXCLUDED.last_detail, updated_by = current_user`;
}
