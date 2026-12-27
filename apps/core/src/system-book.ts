/**
 * The instance's system book (laksh, 9 Dec 2026): each instance-operator workspace gets a book named "Kuber" at startup,
 * so the System Owner signs in to it and manages the instance from there. It holds no business. Idempotent: an existing
 * book is left as it is.
 */
import { SYSTEM_BOOK } from "@kuber/identity";
import type { Cell } from "./cell.ts";

export const SYSTEM_SEED_PRINCIPAL = "system:seed";

/** Open the system book in every instance-operator workspace that lacks it. Returns the workspaces where it was opened. */
export async function ensureSystemBooks(cell: Cell): Promise<string[]> {
  const opened: string[] = [];
  for (const tenant of new Set(cell.instanceOperators.map((o) => o.tenant))) {
    if ((await cell.gl.state(tenant, SYSTEM_BOOK)).exists) continue;
    await cell.gl.openBook(tenant, SYSTEM_BOOK, tenant, "company", SYSTEM_SEED_PRINCIPAL, { basis: "management", framework: "AS (ICAI)", fiscalYearStartMonth: 4 });
    opened.push(tenant);
  }
  return opened;
}
