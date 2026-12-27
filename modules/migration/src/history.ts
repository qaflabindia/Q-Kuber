/**
 * Settling one Tally file against the project's earlier files (FIN-MIG-01, design 16.7: imports are idempotent and
 * a source change is shown, never silently absorbed).
 *
 * A Tally file names ledgers by NAME in vouchers, bills and the Trial Balance report, but each ledger master also
 * carries a GUID that never changes. A ledger renamed in Tally therefore looks like a new ledger in the next file
 * unless the two are matched. This step does that match, once, when the file is imported:
 *
 *   - an account's `key` is the project's stable identifier. It is the first name the project saw (so projects
 *     imported before GUIDs were read keep their keys and approved mappings); a rename changes `name`, never `key`;
 *   - the same GUID, or the same name when either side has no GUID, is the same account; a name reused by a
 *     different GUID is a new account (key "<name>#<guid>");
 *   - every reference in the file (opening balances, bills, voucher lines, Trial Balance rows, schedules) is
 *     rewritten to the key. The file's own masters win over history; earlier names are kept as `aliases`;
 *   - voucher types the file did not define are looked up in earlier files' type masters. A type nobody defines
 *     is not guessed: its vouchers stay out of the books and a problem says so.
 *
 * It is pure: it changes only the extract it is given.
 */
import { voucherTypeClass } from "./adapters.ts";
import type { Extract, SrcAccount } from "./types.ts";

export function reconcileTally(x: Extract, history: Extract | null): Extract {
  const hist = history?.accounts ?? [];
  const histByGuid = new Map<string, SrcAccount>();
  const histByName = new Map<string, SrcAccount>();
  for (const h of hist) {
    if (h.guid) histByGuid.set(h.guid, h);
    for (const n of [h.name, h.key, ...(h.aliases ?? [])]) if (!histByName.has(n)) histByName.set(n, h);
  }

  const renames: { key: string; from: string; to: string }[] = [];
  const nameToKey = new Map<string, string>();
  for (const a of x.accounts) {
    const name = a.name;
    let h = a.guid ? histByGuid.get(a.guid) : undefined;
    if (!h) {
      const byName = histByName.get(name);
      if (byName && (!a.guid || !byName.guid || byName.guid === a.guid)) h = byName;
    }
    if (h) {
      a.key = h.key;
      const earlier = [...(h.aliases ?? []), ...(h.name !== name ? [h.name] : [])];
      if (h.name !== name) renames.push({ key: h.key, from: h.name, to: name });
      const aliases = [...new Set(earlier)].filter((n) => n !== name);
      if (aliases.length) a.aliases = aliases; else delete a.aliases;
      if (!a.guid && h.guid) a.guid = h.guid;
    } else {
      // A name already used by a different account of the project: this one is new.
      a.key = histByName.has(name) && a.guid ? `${name}#${a.guid}` : name;
    }
    nameToKey.set(name, a.key);
  }
  for (const h of hist) for (const n of [h.name, h.key, ...(h.aliases ?? [])]) if (!nameToKey.has(n)) nameToKey.set(n, h.key);
  const r = (name: string) => nameToKey.get(name) ?? name;

  for (const b of x.openingBalances) b.accountKey = r(b.accountKey);
  for (const p of x.parties) { p.key = r(p.key); if (p.ledgerKey) p.ledgerKey = r(p.ledgerKey); }
  for (const i of x.openItems) { const bill = i.key.startsWith(`${i.partyKey}|`) ? i.key.slice(i.partyKey.length + 1) : i.docNo; i.partyKey = r(i.partyKey); i.key = `${i.partyKey}|${bill}`; }
  for (const t of x.trialBalances) for (const row of t.rows) row.accountKey = r(row.accountKey);
  for (const s of x.schedules) { if (s.accountKey) s.accountKey = r(s.accountKey); if (s.kind === "tax" && s.accountKey) s.key = s.accountKey; }

  // Voucher lines name ledgers no file defined: say so once each (the mapping gate then blocks the load).
  const unknown = new Set<string>();
  for (const v of x.vouchers) for (const l of v.lines) {
    if (!nameToKey.has(l.accountKey)) unknown.add(l.accountKey);
    l.accountKey = r(l.accountKey);
    if (l.partyKey) l.partyKey = r(l.partyKey);
  }
  for (const n of [...unknown].slice(0, 20)) x.problems.push(`ledger ${JSON.stringify(n)} is used by a voucher but no ledger master defines it: import the ledger masters with the day book (a renamed ledger needs its masters too)`);

  // Voucher types defined by earlier files settle the vouchers whose type this file did not define.
  const types = [...(history?.voucherTypes ?? []), ...(x.voucherTypes ?? [])];
  const missing = new Set<string>();
  for (const v of x.vouchers) {
    if (!v.typeUnresolved) continue;
    if (v.excluded === "unknown_type") {
      const cls = voucherTypeClass(v.type, types);
      if (cls === "post") { delete v.excluded; v.cancelled = false; }
      else if (cls) v.excluded = cls;
      else missing.add(v.type);
    }
    if (voucherTypeClass(v.type, types) !== null || v.excluded !== "unknown_type") delete v.typeUnresolved;
  }
  for (const t of [...missing].slice(0, 20)) x.problems.push(`voucher type ${JSON.stringify(t)} is not defined by any file: its vouchers are left out of the books until the voucher type masters are imported`);

  if (renames.length) x.renames = renames;
  return x;
}
