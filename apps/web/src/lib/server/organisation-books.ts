/**
 * ORG-01: after organisation settings are saved, carry the framework, the fiscal year and the
 * organisation type onto each book the person can see, through each book's own commands. On a book with
 * a locked or closed period the fiscal year changes after a transition year and the layout changes from
 * the next open period (the ledger works that out); only the framework stays, because changing it there
 * is a first-time adoption with restated comparatives, not a setting. A personal book is left alone.
 * Returns one plain sentence per change or refusal, for the page's message.
 */
import { entityTypeFor, type OrgType } from "@kuber/contracts/organisation";

/** What the book's framework view says about it (FrameworkInfo in api.ts carries these and more). */
export interface BookConfigView { framework: string; locked: boolean; fiscalYearStartMonth: number; entityType: string; purpose: "personal" | "business"; basis: string }

export interface BookSettingsApi {
  books(): Promise<{ book_id: string }[]>;
  frameworkInfo(book: string): Promise<BookConfigView>;
  setFramework(book: string, framework: string, reason?: string): Promise<unknown>;
  setFiscalYear(book: string, month: number, reason?: string): Promise<{ transitions?: { from: string; startMonth: number }[] } | unknown>;
  setEntityType(book: string, entityType: string, reason?: string): Promise<unknown>;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ENTITY_LABEL: Record<string, string> = { company: "business", nonprofit: "not-for-profit", government: "government body", freelancer: "freelancer" };
const REASON = "organisation settings";
const why = (e: unknown) => (e instanceof Error ? e.message : "refused");

export async function applyOrganisationToBooks(a: BookSettingsApi,
  reporting: { framework: string; fiscalYearStartMonth: number }, orgType: OrgType, fallbackBook?: string): Promise<string[]> {
  const listed = await a.books().then((bs) => bs.map((b) => b.book_id)).catch(() => [] as string[]);
  const books = listed.length ? listed : fallbackBook ? [fallbackBook] : [];
  const notes: string[] = [];
  const entityType = entityTypeFor(orgType);
  for (const book of books) {
    const info = await a.frameworkInfo(book).catch(() => null);
    if (!info || info.purpose === "personal") continue;
    const changes: { what: string; apply: () => Promise<unknown>; detail?: (r: unknown) => string }[] = [];
    if (info.framework !== reporting.framework && info.locked)
      notes.push(`The book ${book} stays on ${info.framework}: a period there is locked or closed, and moving it to ${reporting.framework} is a first-time adoption with restated comparatives.`);
    else if (info.framework !== reporting.framework)
      changes.push({ what: `reports under ${reporting.framework}`, apply: () => a.setFramework(book, reporting.framework, REASON) });
    if (info.fiscalYearStartMonth !== reporting.fiscalYearStartMonth)
      changes.push({ what: `has a fiscal year starting 1 ${MONTHS[reporting.fiscalYearStartMonth - 1]}`, apply: () => a.setFiscalYear(book, reporting.fiscalYearStartMonth, REASON),
        detail: (r) => {
          const t = (r as { transitions?: { from: string; startMonth: number }[] } | null)?.transitions?.at(-1);
          return t && t.startMonth === reporting.fiscalYearStartMonth ? ` from ${t.from}, after a transition year ending the day before` : "";
        } });
    // A group's consolidation book holds eliminations only; its titles follow the parent, so its type is left as it is.
    if (info.basis !== "consolidation" && info.entityType !== entityType)
      changes.push({ what: `reports as a ${ENTITY_LABEL[entityType] ?? entityType}`, apply: () => a.setEntityType(book, entityType, REASON) });
    if (!changes.length) continue;
    const done: string[] = [];
    for (const c of changes) {
      try { const r = await c.apply(); done.push(c.what + (c.detail?.(r) ?? "")); }
      catch (e) { notes.push(`The book ${book} was not changed so that it ${c.what}: ${why(e)}.`); }
    }
    if (done.length) notes.push(`The book ${book} now ${done.join(", and ")}${info.locked ? " (from its next open period; locked and closed periods keep theirs)" : ""}.`);
  }
  return notes;
}
