/**
 * Posting controls added for the finance requirements, kept out of book.ts so its changes stay
 * small. Each function is pure and throws DomainError when a posting must be refused.
 *
 *   FIN-GL-04  the ledger is INR; a line on a monetary account may carry its foreign-currency side (Line.fx), checked
 *              here: a transaction at its rate, a settlement at the position's carrying value, a revaluation to a rate.
 *   FIN-GL-01  control accounts: a manual entry to a control account is a subledger posting (it names a
 *              registered master party) or a controlled adjustment flagged by an owner or controller,
 *              with the party on every control line.
 *   FIN-GL-05  suspense: amounts leave suspense only through a suspense resolution (which reverses
 *              the original and posts its replacement), never through a balancing journal.
 */
import { BOOK_CURRENCY, CURRENCY_EXPONENT, divRound, formatForeign, isBookCurrency, isForeignCurrency, isPrivilegedPrincipal, reportingCurrencyOn, toBookMinor, type Account, type Line } from "@kuber/contracts";
import { DomainError, type BookState } from "./book.ts";
import { JournalMap } from "./journals.ts";


export function assertBookCurrency(currency: string | undefined, book: string = BOOK_CURRENCY) {
  if (isBookCurrency(currency, book)) return;
  throw new DomainError("currency_not_supported",
    `journal currency ${currency} is not supported: the book's ledger is ${book} (two decimals, exponent ${CURRENCY_EXPONENT[book] ?? 2}); a foreign amount goes on the line's fx (FIN-GL-04)`);
}

// ---------------------------------------------------------------- FIN-GL-04 foreign-currency positions
/** One foreign-currency position: an account (and party) in one currency; its paise are its carrying value. */
export interface FxPosition { accountId: string; partyId: string | null; currency: string; fx: bigint; paise: bigint; lastDate: string }
const posKey = (accountId: string, partyId: string | null | undefined, currency: string) => `${accountId}|${partyId ?? ""}|${currency}`;

/** Every foreign-currency position of the book from journals dated on or before `asOf` (all journals when omitted). */
export function fxPositions(s: BookState, asOf?: string): FxPosition[] {
  const m = new Map<string, FxPosition>();
  for (const j of s.journals.values()) {
    if (asOf && j.txnDate > asOf) continue;
    for (const l of j.lines) {
      if (!l.fx) continue;
      const k = posKey(l.accountId, l.partyId, l.fx.currency);
      const p = m.get(k) ?? { accountId: l.accountId, partyId: l.partyId ?? null, currency: l.fx.currency, fx: 0n, paise: 0n, lastDate: j.txnDate };
      p.fx += BigInt(l.fx.amount); p.paise += BigInt(l.amount);
      if (j.txnDate > p.lastDate) p.lastDate = j.txnDate;
      m.set(k, p);
    }
  }
  return [...m.values()];
}

/** The latest date anything moved a position (any journal, whatever its date). */
function lastMovement(s: BookState, key: string): string | null {
  let last: string | null = null;
  for (const j of s.journals.values()) for (const l of j.lines)
    if (l.fx && posKey(l.accountId, l.partyId, l.fx.currency) === key && (!last || j.txnDate > last)) last = j.txnDate;
  return last;
}

/**
 * FIN-GL-04 rules for the foreign-currency side of a journal's lines (lines copied from an earlier journal, a
 * reversal or correction, are not re-checked: their negation restores the position exactly).
 *   - only a supported foreign currency, only on a monetary account (a party's control account, or a cash-like account)
 *   - a transaction: paise = foreign amount x rate, exactly (half-up to the paisa)
 *   - a settlement: takes part or all of an open position out at its carrying value (all of it: exactly what is left),
 *     never more than is open and never from the wrong side
 *   - a revaluation: restates the whole position at the rate; foreign amount 0
 *   - a settlement or revaluation is not dated before the position's latest movement (later carrying values would be wrong)
 */
export function checkForeignCurrency(s: BookState, txnDate: string, lines: Line[], historical?: ReadonlySet<string>) {
  const fxLines = lines.filter((l) => l.fx && !historical?.has(l.accountId));
  if (!fxLines.length) return;
  const running = new Map<string, { fx: bigint; paise: bigint }>();
  const positionAt = (key: string) => {
    if (!running.has(key)) {
      const p = fxPositions(s, txnDate).find((x) => posKey(x.accountId, x.partyId, x.currency) === key);
      running.set(key, { fx: p?.fx ?? 0n, paise: p?.paise ?? 0n });
    }
    return running.get(key)!;
  };
  for (const l of fxLines) {
    const fx = l.fx!, cur = fx.currency, amt = BigInt(l.amount), f = BigInt(fx.amount);
    const fmt = (v: bigint) => formatForeign(v, cur);
    const book = s.config.functionalCurrency.code;
    if (!isForeignCurrency(cur, book)) throw new DomainError("currency_not_supported", `${cur} is not a supported foreign currency (the book's own currency is ${book})`);
    const a = s.accounts.get(l.accountId);
    if (!a?.isControl && !a?.isCashLike)
      throw new DomainError("fx_not_monetary", `${l.accountId} is not a monetary account: a foreign amount is carried only on a party's receivable or payable, or a bank account`);
    const key = posKey(l.accountId, l.partyId, cur);
    if (fx.kind === "transaction") {
      if (!fx.rate) throw new DomainError("fx_rate_missing", `line on ${l.accountId}: a ${cur} transaction needs its rate`);
      if (f === 0n || (f > 0n) !== (amt > 0n)) throw new DomainError("fx_sign", `line on ${l.accountId}: the ${cur} amount and the rupee amount must be on the same side`);
      const want = toBookMinor(f, cur, fx.rate);
      if (want !== amt) throw new DomainError("fx_amount_mismatch", `line on ${l.accountId}: ${fmt(f < 0n ? -f : f)} at ${fx.rate} is ${want < 0n ? -want : want} paise, not ${amt < 0n ? -amt : amt}`);
    } else {
      const last = lastMovement(s, key);
      if (last && last > txnDate) throw new DomainError("fx_backdated", `the ${cur} position on ${l.accountId}${l.partyId ? ` (${l.partyId})` : ""} moved on ${last}: a settlement or revaluation cannot be dated before that`);
      const pos = positionAt(key);
      if (fx.kind === "settlement") {
        if (pos.fx === 0n) throw new DomainError("fx_nothing_open", `nothing is open in ${cur} on ${l.accountId}${l.partyId ? ` for ${l.partyId}` : ""}`);
        if (f === 0n || (f > 0n) === (pos.fx > 0n) || (f > 0n) !== (amt > 0n) || (f < 0n ? -f : f) > (pos.fx < 0n ? -pos.fx : pos.fx))
          throw new DomainError("fx_over_settled", `${fmt(pos.fx < 0n ? -pos.fx : pos.fx)} is open on ${l.accountId}${l.partyId ? ` for ${l.partyId}` : ""}; a settlement takes out up to that, from the other side`);
        const want = pos.fx + f === 0n ? -pos.paise : divRound(pos.paise * f, pos.fx);
        if (want !== amt) throw new DomainError("fx_amount_mismatch", `line on ${l.accountId}: ${fmt(f < 0n ? -f : f)} is carried at ${want < 0n ? -want : want} paise, not ${amt < 0n ? -amt : amt}; the difference is an exchange gain or loss on its own line`);
      } else {
        if (f !== 0n) throw new DomainError("fx_revaluation", "a revaluation restates the rupee value only: its foreign amount is 0");
        if (!fx.rate) throw new DomainError("fx_rate_missing", "a revaluation needs the closing rate");
        if (pos.fx === 0n) throw new DomainError("fx_nothing_open", `nothing is open in ${cur} on ${l.accountId} to revalue`);
        const want = toBookMinor(pos.fx, cur, fx.rate) - pos.paise;
        if (want !== amt) throw new DomainError("fx_amount_mismatch", `the ${cur} position on ${l.accountId} at ${fx.rate} changes by ${want} paise, not ${amt}`);
      }
    }
    const pos = positionAt(key);
    pos.fx += f; pos.paise += amt;
  }
}

/**
 * FIN-FX-02: a new journal of a book that reports in another currency carries every line's reporting amount, in the
 * reporting currency in force on its date, and those amounts balance. (The rates table fills them in when the journal
 * is posted; a line copied from an earlier journal keeps its own.)
 */
export function checkReporting(s: BookState, txnDate: string, lines: Line[]) {
  const want = reportingCurrencyOn(s.config, txnDate), functional = s.config.functionalCurrency.code;
  if (want === functional) {
    const stray = lines.find((l) => l.reporting);
    if (stray) throw new DomainError("fx_reporting", `the book reports in its functional currency ${functional} on ${txnDate}: a line carries no reporting amount`);
    return;
  }
  let total = 0n;
  for (const l of lines) {
    if (!l.reporting) throw new DomainError("fx_reporting_missing", `line on ${l.accountId}: the book reports in ${want}, so every line carries its ${want} amount at the rate from the rates table`);
    if (l.reporting.currency !== want) throw new DomainError("fx_reporting", `line on ${l.accountId}: the reporting currency on ${txnDate} is ${want}, not ${l.reporting.currency}`);
    if (BigInt(l.reporting.amount) !== 0n && (BigInt(l.reporting.amount) > 0n) !== (BigInt(l.amount) > 0n))
      throw new DomainError("fx_sign", `line on ${l.accountId}: the ${want} amount and the ${functional} amount must be on the same side`);
    total += BigInt(l.reporting.amount);
  }
  if (total !== 0n) throw new DomainError("fx_reporting_unbalanced", `the journal's ${want} amounts do not balance (off by ${total} minor units)`);
}

/**
 * A manual (person-entered) journal to a control account. A control line naming a party registered
 * in the party master (`registered`, FIN-MDM-03) is a subledger posting: it is the party's own
 * account moving (paying a supplier, a customer's receipt) and needs nothing more. Any other control
 * line is allowed only as a controlled adjustment flagged by an owner or controller, with its party.
 */
export function checkManualControl(s: BookState, lines: Line[], principal: string, adjustment: { reason: string } | undefined,
                                   registered?: ReadonlyMap<string, string>) {
  const control = lines.filter((l) => s.accounts.get(l.accountId)?.isControl && !(l.partyId && registered?.has(l.partyId)));
  if (!control.length) return;
  const ids = [...new Set(control.map((l) => l.accountId))].join(", ");
  if (!adjustment) {
    throw new DomainError("control_account_manual",
      `${ids} is a control account: it is posted from its subledger, not by a manual entry; a correction must be a controlled adjustment with the party`);
  }
  if (!adjustment.reason?.trim()) throw new DomainError("control_account_manual", "a controlled adjustment needs a reason");
  if (!isPrivilegedPrincipal(principal)) throw new DomainError("forbidden", `only a superuser, owner or controller may make a controlled adjustment to ${ids}`);
  const missing = control.filter((l) => !l.partyId);
  if (missing.length) throw new DomainError("control_needs_party", `a controlled adjustment to ${ids} must name the party (subledger reference) on every control line`);
}

export const isSuspense = (a: Account | undefined) => !!a && (a.accountId === "SUSPENSE" || a.taxonomyTag === "BS.suspense");

export function suspenseLines(s: BookState, lines: Line[]) { return lines.filter((l) => isSuspense(s.accounts.get(l.accountId))); }

function balance(s: BookState, accountId: string): bigint {
  const fast = s.journals instanceof JournalMap ? s.journals.balances() : null;
  if (fast) return fast.get(accountId) ?? 0n;
  let b = 0n;
  for (const j of s.journals.values()) for (const l of j.lines) if (l.accountId === accountId) b += BigInt(l.amount);
  return b;
}

/**
 * A new suspense amount arises from an unexplained money movement, and each one is an item.
 * Clearing goes through ResolveSuspense. So:
 *   - a manual journal (a person's entry: API, ops) may pair suspense only with money accounts;
 *     moving amounts between suspense and anything else is a balancing entry: refused;
 *   - any journal that moves a suspense balance towards zero against anything other than money
 *     accounts would hide open items: refused.
 */
export function checkSuspenseClearing(s: BookState, lines: Line[], manual = false) {
  const sus = suspenseLines(s, lines);
  if (!sus.length) return;
  const others = lines.filter((l) => !sus.includes(l));
  const onlyMoney = others.every((l) => s.accounts.get(l.accountId)?.isCashLike);
  if (onlyMoney) return;
  if (manual) {
    throw new DomainError("suspense_unresolved",
      "a manual journal cannot move amounts between suspense and other accounts: suspense is cleared only by resolving its items (resolve_suspense)");
  }
  const delta = new Map<string, bigint>();
  for (const l of sus) delta.set(l.accountId, (delta.get(l.accountId) ?? 0n) + BigInt(l.amount));
  for (const [id, d] of delta) {
    const before = balance(s, id), after = before + d;
    const abs = (x: bigint) => (x < 0n ? -x : x);
    if (abs(after) < abs(before)) {
      throw new DomainError("suspense_unresolved",
        `this journal clears ${id} without resolving its items; resolve each suspense item (it reverses the original and posts the replacement)`);
    }
  }
}

/**
 * Correcting (reclassifying) a journal that put an amount in suspense would clear it back-dated to
 * the original date: only a suspense resolution may reclassify it. A plain reversal is allowed: it
 * resolves the item as reversed (the agent links it), dated as the reversal is.
 */
export function checkNotSuspenseOriginal(s: BookState, journalId: string) {
  const j = s.journals.get(journalId);
  if (j && suspenseLines(s, j.lines).length) {
    throw new DomainError("suspense_unresolved", `${journalId} holds a suspense item: resolve the item instead of reversing or correcting the journal`);
  }
}
