/**
 * Pilot measurement of classification accuracy (design 17.3 "Classification accuracy", 17.4 "Pilot measurement
 * and correction process", Phase 0 exit).
 *
 *   accuracy = eligible classifications whose account was not corrected within the window
 *              ÷ eligible classifications whose window has closed
 *
 * It reads the event log, so it measures what people actually did, not what the classifier would say now.
 *
 * Eligible: the classifier chose a real account (not suspense), by a judgement (not an own-account transfer, which
 * is a statement fact), the entry reached the books (a draft that is still waiting, or was rejected, is not
 * eligible), and its correction window of `windowDays` after posting has closed on `asOf`. Entries still inside
 * their window are left out altogether, early corrections included: counting only the corrected ones among the
 * young entries would understate accuracy, counting only the uncorrected ones would overstate it.
 *
 * Corrected: a draft approved to a different account than the one classified, or a correction of the posted
 * journal requested within the window. A correction after the window is counted separately and is not a miss.
 *
 * The report always carries the numerator, denominator, window, what was left out and why, and data-quality
 * warnings: a figure without them is not a passing result (design 17.1). The Phase 0 exit needs at least 2,000
 * eligible classifications, 95% overall and no entity segment below 90%; a segment with too few entries to judge
 * is reported as insufficient, never as met.
 */
import { journalIdForRequest, type Envelope } from "@kuber/contracts";
import type { EventStore } from "@kuber/eventstore";
import { SUSPENSE } from "./classify.ts";

export const WINDOW_DAYS = 30;
export const PHASE0_MIN_ELIGIBLE = 2000;
export const PHASE0_TARGET = { overall: 0.95, segment: 0.9 };
/** Fewer entries than this in a segment is too few to say it is above or below a target. */
export const MIN_SEGMENT = 30;
export const MEASURED_EVENTS = ["TransactionClassified", "DraftQueued", "DraftApproved", "DraftRejected", "PostingRequested", "CorrectionRequested"];

export interface MeasureOptions {
  /** The date of the measurement (YYYY-MM-DD). */
  asOf: string;
  windowDays?: number;
  /** The entity segment of a tenant (individual, freelancer, company ...). Default: one segment. */
  segmentOf?: (tenantId: string) => string;
}
export interface Share { eligible: number; notCorrected: number; accuracy: number | null; low95: number | null; high95: number | null }
export interface AccuracyReport {
  asOf: string; windowDays: number;
  overall: Share;
  bySegment: Record<string, Share>;
  /** How the account was chosen: rule, history, merchant, llm. */
  byMethod: Record<string, Share>;
  /** At each confidence band, the share not corrected (calibration). */
  byConfidence: Record<string, Share>;
  excluded: { suspense: number; ownAccountTransfer: number; waitingForDecision: number; rejected: number; notPosted: number; inWindow: number; inWindowCorrected: number };
  /** Corrections requested after the window closed (counted as correct, shown for the reviewer). */
  lateCorrections: number;
  /** Corrections to a journal that did not come from a classified transaction (manual or imported): not part of this measure. */
  unmatchedCorrections: number;
  warnings: string[];
  exit: { needed: number; enoughData: boolean; overallMet: boolean; segments: { segment: string; eligible: number; accuracy: number | null; met: boolean; insufficient: boolean }[]; met: boolean };
}

const round = (x: number) => Math.round(x * 10_000) / 10_000;
const day = (iso: string) => iso.slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Wilson score interval at 95%: honest about small samples where a plain share is not. */
export function wilson95(k: number, n: number): [number, number] | null {
  if (n <= 0) return null;
  const z = 1.959964, p = k / n, d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n), r = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [round(Math.max(0, (c - r) / d)), round(Math.min(1, (c + r) / d))];
}
const share = (eligible: number, notCorrected: number): Share => {
  const w = wilson95(notCorrected, eligible);
  return { eligible, notCorrected, accuracy: eligible ? round(notCorrected / eligible) : null, low95: w ? w[0] : null, high95: w ? w[1] : null };
};

/** How the classifier chose the account, from the source text it recorded. */
export function methodOf(source: string): string {
  if (source.startsWith("rule '")) return "rule";
  if (source.startsWith("history (")) return "history";
  if (source.startsWith("merchant keyword")) return "merchant";
  if (source.startsWith("llm ")) return "llm";
  return "other";
}
export const CONFIDENCE_BANDS: [string, number, number][] = [["below 0.70", 0, 0.7], ["0.70 to 0.85", 0.7, 0.85], ["0.85 to 0.95", 0.85, 0.95], ["0.95 and above", 0.95, 1.0001]];
const bandOf = (c: number) => CONFIDENCE_BANDS.find(([, a, b]) => c >= a && c < b)?.[0] ?? "0.95 and above";

interface Entry {
  tenantId: string; txnId: string;
  classified?: { accountId: string; confidence: number; source: string };
  queuedDraft?: string; approved?: { accountId: string }; rejected: boolean;
  postedAt?: string; corrections: string[];
}

/** The measure, over the events of one or more tenants (any order within a stream; streams may interleave). */
export function classificationAccuracy(events: Envelope[], opts: MeasureOptions): AccuracyReport {
  const windowDays = opts.windowDays ?? WINDOW_DAYS, segmentOf = opts.segmentOf ?? (() => "all");
  const entries = new Map<string, Entry>();
  const entry = (tenantId: string, txnId: string) => { const k = `${tenantId}\u0000${txnId}`; let e = entries.get(k); if (!e) entries.set(k, e = { tenantId, txnId, rejected: false, corrections: [] }); return e; };
  const txnOf = (e: Envelope) => /\/txn\/(.+)$/.exec(e.streamId)?.[1];
  const journals = new Map<string, Entry>();            // journal id -> entry, once the entry is known
  const draftTxn = new Map<string, string>();           // tenant\0draft id -> txn id
  const corrections: { tenantId: string; journalId: string; at: string }[] = [];
  const ordered = [...events].sort((a, b) => (BigInt(a.globalPosition) < BigInt(b.globalPosition) ? -1 : BigInt(a.globalPosition) > BigInt(b.globalPosition) ? 1 : 0));

  for (const ev of ordered) {
    const t = ev.meta.tenantId, d = ev.data as Record<string, unknown>, at = day(ev.meta.occurredAt);
    switch (ev.type) {
      case "TransactionClassified": { const c = entry(t, d.txnId as string); c.classified = { accountId: d.accountId as string, confidence: d.confidence as number, source: d.source as string }; break; }
      case "DraftQueued": { entry(t, d.txnId as string).queuedDraft = d.draftId as string; draftTxn.set(`${t}\u0000${d.draftId}`, d.txnId as string); break; }
      case "DraftApproved": { const txn = txnOf(ev) ?? draftTxn.get(`${t}\u0000${d.draftId}`); if (txn) entry(t, txn).approved = { accountId: d.accountId as string }; break; }
      case "DraftRejected": { const txn = txnOf(ev) ?? draftTxn.get(`${t}\u0000${d.draftId}`); if (txn) entry(t, txn).rejected = true; break; }
      case "PostingRequested": { const txn = txnOf(ev); if (txn) { const e = entry(t, txn); e.postedAt ??= at; } break; }
      case "CorrectionRequested": corrections.push({ tenantId: t, journalId: d.journalId as string, at }); break;
    }
  }
  for (const e of entries.values()) journals.set(`${e.tenantId}\u0000${journalIdForRequest(e.tenantId, `req-${e.txnId}`)}`, e);
  let unmatchedCorrections = 0, lateCorrections = 0;
  for (const c of corrections) {
    const e = journals.get(`${c.tenantId}\u0000${c.journalId}`);
    if (!e) { unmatchedCorrections++; continue; }
    e.corrections.push(c.at);
  }

  const excluded = { suspense: 0, ownAccountTransfer: 0, waitingForDecision: 0, rejected: 0, notPosted: 0, inWindow: 0, inWindowCorrected: 0 };
  const tally = { all: [0, 0], seg: new Map<string, [number, number]>(), method: new Map<string, [number, number]>(), band: new Map<string, [number, number]>() };
  const bump = (m: Map<string, [number, number]>, k: string, ok: boolean) => { const v = m.get(k) ?? [0, 0]; v[0]++; if (ok) v[1]++; m.set(k, v); };

  for (const e of entries.values()) {
    const c = e.classified;
    if (!c) continue;                                              // a txn stream with no classification is not a classification
    if (c.accountId === SUSPENSE) { excluded.suspense++; continue; }
    if (c.source === "own-account transfer") { excluded.ownAccountTransfer++; continue; }
    if (e.rejected) { excluded.rejected++; continue; }
    if (e.queuedDraft && !e.approved) { excluded.waitingForDecision++; continue; }
    if (!e.postedAt) { excluded.notPosted++; continue; }
    const closes = addDays(e.postedAt, windowDays);
    const changedDraft = !!e.approved && e.approved.accountId !== c.accountId;
    const inWindowCorrections = e.corrections.filter((at) => at <= closes), late = e.corrections.filter((at) => at > closes).length;
    if (opts.asOf < closes) { excluded.inWindow++; if (changedDraft || inWindowCorrections.length) excluded.inWindowCorrected++; continue; }
    lateCorrections += late;
    const ok = !changedDraft && inWindowCorrections.length === 0;
    tally.all[0]!++; if (ok) tally.all[1]!++;
    bump(tally.seg, segmentOf(e.tenantId), ok); bump(tally.method, methodOf(c.source), ok); bump(tally.band, bandOf(c.confidence), ok);
  }

  const toShares = (m: Map<string, [number, number]>) => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, [n, ok]]) => [k, share(n, ok)]));
  const overall = share(tally.all[0]!, tally.all[1]!), bySegment = toShares(tally.seg);
  const warnings: string[] = [];
  if (overall.eligible < PHASE0_MIN_ELIGIBLE) warnings.push(`only ${overall.eligible} eligible classifications; the Phase 0 exit needs at least ${PHASE0_MIN_ELIGIBLE.toLocaleString("en-US")}`);
  for (const [seg, s] of Object.entries(bySegment)) if (s.eligible < MIN_SEGMENT) warnings.push(`segment ${seg} has ${s.eligible} eligible classifications, fewer than ${MIN_SEGMENT}: too few to say it meets or misses a target`);
  if (excluded.notPosted) warnings.push(`${excluded.notPosted} classified entries have no posting: check the pipeline for stalled drafts or rejected postings`);
  if (excluded.inWindow) warnings.push(`${excluded.inWindow} entries are still inside their ${windowDays}-day correction window (${excluded.inWindowCorrected} already corrected) and are not counted yet`);
  if (unmatchedCorrections) warnings.push(`${unmatchedCorrections} corrections are to journals that did not come from a classified transaction and are not part of this measure`);
  if (lateCorrections) warnings.push(`${lateCorrections} corrections came after the ${windowDays}-day window and are not counted as misses`);
  if (!overall.eligible) warnings.push("no classification has completed its correction window: there is nothing to measure yet");

  const segments = Object.entries(bySegment).map(([segment, s]) => ({ segment, eligible: s.eligible, accuracy: s.accuracy, insufficient: s.eligible < MIN_SEGMENT,
    met: s.eligible >= MIN_SEGMENT && (s.accuracy ?? 0) >= PHASE0_TARGET.segment }));
  const enoughData = overall.eligible >= PHASE0_MIN_ELIGIBLE, overallMet = (overall.accuracy ?? 0) >= PHASE0_TARGET.overall;
  return {
    asOf: opts.asOf, windowDays, overall, bySegment, byMethod: toShares(tally.method),
    byConfidence: Object.fromEntries(CONFIDENCE_BANDS.map(([b]) => [b, tally.band.has(b) ? share(...(tally.band.get(b)! as [number, number])) : share(0, 0)])),
    excluded, lateCorrections, unmatchedCorrections, warnings,
    exit: { needed: PHASE0_MIN_ELIGIBLE, enoughData, overallMet, segments, met: enoughData && overallMet && segments.length > 0 && segments.every((s) => s.met) },
  };
}

/** Read the measured events of the given tenants from the store (oldest first, paged) and measure them. */
export async function measureClassification(store: Pick<EventStore, "readEvents">, tenantIds: string[], opts: MeasureOptions): Promise<AccuracyReport> {
  const all: Envelope[] = [];
  for (const tenantId of tenantIds) {
    let after = "0";
    for (;;) {
      const page = await store.readEvents({ tenantId, types: MEASURED_EVENTS, after, limit: 1000 });
      all.push(...page);
      if (page.length < 1000) break;
      after = page.at(-1)!.globalPosition;
    }
  }
  return classificationAccuracy(all, opts);
}
