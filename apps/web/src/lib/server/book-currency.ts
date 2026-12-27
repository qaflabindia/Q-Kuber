import { ratesApi } from "$lib/server/api";
import type { Session } from "$lib/server/session";

/** The book's functional currency, remembered for five minutes per book: the shell asks on every page and it never changes. */
const seen = new Map<string, { code: string; until: number }>();
export async function bookCurrency(s: Pick<Session, "tenant" | "principal" | "sid" | "book">): Promise<string> {
  const key = `${s.tenant}/${s.book}`, hit = seen.get(key);
  if (hit && hit.until > Date.now()) return hit.code;
  try {
    const b = (await ratesApi(s).books()).find((x) => x.bookId === s.book);
    if (!b) return "INR";   // not found or not readable by this role: the default, not cached
    seen.set(key, { code: b.functionalCurrency, until: Date.now() + 300_000 });
    return b.functionalCurrency;
  } catch { return "INR"; }
}
