import { api } from "./api";
import type { Session } from "./session";

/** Setup opens this book. */
export const SETUP_BOOK = "main";
export const SETUP_ROLES = ["superuser", "owner", "controller"];

/**
 * Whether setup can still be finished for books already open: nothing is posted in them but opening
 * balances. A setup that stopped part-way, or one finished without balances, is picked up again from
 * /setup (nothing else posts an opening balance); the first real entry closes it.
 * Null when it is closed, not this person's to do, or the books cannot be read.
 */
export async function setupStillOpen(s: Session): Promise<{ nothingPosted: boolean } | null> {
  if (s.book !== SETUP_BOOK || !SETUP_ROLES.includes(s.role)) return null;
  const journals = await api(s).journals(SETUP_BOOK, 20).catch(() => null);
  if (!journals || journals.length >= 20 || journals.some((j) => j.voucher_type !== "opening")) return null;
  return { nothingPosted: journals.length === 0 };
}
