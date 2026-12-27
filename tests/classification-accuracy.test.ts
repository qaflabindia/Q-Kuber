/**
 * Pilot measurement of classification accuracy (design 17.3, 17.4; Phase 0 exit): accuracy is the share of eligible
 * classifications not corrected within 30 days of posting, with the numerator, denominator, what was left out and
 * why. The first block counts a synthetic event log by hand; the second drives the real pipeline (statement ->
 * classifier -> draft -> approval -> correction) and measures what it recorded.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { journalIdForRequest, type Envelope } from "@kuber/contracts";
import type { Cell } from "@kuber/core";
import { MIN_SEGMENT, PHASE0_MIN_ELIGIBLE, WINDOW_DAYS, classificationAccuracy, measureClassification, methodOf, wilson95 } from "@kuber/agent";
import { enrol, startCell } from "./helpers.ts";

// ---------------------------------------------------------------- a synthetic log, counted by hand
let pos = 0;
const ev = (type: string, tenantId: string, streamId: string, data: Record<string, unknown>, occurredAt: string): Envelope =>
  ({ eventId: `e${++pos}`, globalPosition: String(pos), streamId, streamVersion: pos, type, schemaVersion: 1, data, meta: { tenantId, occurredAt }, recordedAt: occurredAt }) as unknown as Envelope;
const txn = (t: string, id: string) => `${t}/txn/${id}`;
const classified = (t: string, id: string, accountId: string, confidence: number, source: string, at = "2026-09-30T08:00:00Z") =>
  ev("TransactionClassified", t, txn(t, id), { txnId: id, accountId, confidence, source }, at);
const posted = (t: string, id: string, at: string, autonomy = "L3") => ev("PostingRequested", t, txn(t, id), { requestId: `req-${id}`, autonomy }, `${at}T10:00:00Z`);
const queued = (t: string, id: string) => ev("DraftQueued", t, txn(t, id), { txnId: id, draftId: `d-${id}` }, "2026-09-30T08:00:01Z");
const approved = (t: string, id: string, accountId: string) => ev("DraftApproved", t, txn(t, id), { draftId: `d-${id}`, accountId }, "2026-09-30T09:00:00Z");
const corrected = (t: string, id: string, at: string, journalId = journalIdForRequest(t, `req-${id}`)) =>
  ev("CorrectionRequested", t, `${t}/corrections/${journalId}`, { requestId: "c", bookId: "b", journalId, fromAccount: "X", toAccount: "Y" }, `${at}T11:00:00Z`);

const F = "free-1", I = "ind-1";
const LOG: Envelope[] = [
  // freelancer: tx1 kept, tx2 kept, tx3 corrected on day 17, tx4 draft approved to another account, tx5 corrected only on day 70 (late)
  classified(F, "tx1", "LIVING", 0.85, "merchant keyword 'swiggy'"), queued(F, "tx1"), approved(F, "tx1", "LIVING"), posted(F, "tx1", "2026-10-01", "human"),
  classified(F, "tx2", "BIZEXP", 0.99, "rule 'aws'"), posted(F, "tx2", "2026-10-02"),
  classified(F, "tx3", "LIVING", 0.85, "merchant keyword 'uber'"), posted(F, "tx3", "2026-10-03"), corrected(F, "tx3", "2026-10-20"),
  classified(F, "tx4", "FEES", 0.7, "history (2 of 3 entries)"), queued(F, "tx4"), approved(F, "tx4", "DEBTORS"), posted(F, "tx4", "2026-10-05", "human"),
  classified(F, "tx5", "LIVING", 0.85, "merchant keyword 'zomato'"), posted(F, "tx5", "2026-10-06"), corrected(F, "tx5", "2026-12-15"),
  // freelancer: left out
  classified(F, "tx6", "SUSPENSE", 0.3, "no rule, history or keyword matched"), queued(F, "tx6"),
  classified(F, "tx7", "BANK", 1, "own-account transfer"), posted(F, "tx7", "2026-10-01"),
  classified(F, "tx8", "LIVING", 0.85, "merchant keyword 'bigbasket'"), queued(F, "tx8"),                                   // waiting for a person
  classified(F, "tx9", "LIVING", 0.85, "merchant keyword 'ola'"), queued(F, "tx9"), ev("DraftRejected", F, txn(F, "tx9"), { draftId: "d-tx9", reason: "dup" }, "2026-10-01T09:00:00Z"),
  classified(F, "tx10", "LIVING", 0.85, "merchant keyword 'swiggy'"), posted(F, "tx10", "2026-12-20"), corrected(F, "tx10", "2026-12-25"),   // window open on 31 Dec
  classified(F, "tx11", "LIVING", 0.85, "merchant keyword 'swiggy'"),                                                         // never posted
  corrected(F, "manual-journal", "2026-11-01", "some-journal-the-classifier-never-made"),
  // individual: one model answer kept, one corrected, one history answer kept
  classified(I, "tx12", "BIZEXP", 0.9, "llm claude@v1: software"), posted(I, "tx12", "2026-10-01"),
  classified(I, "tx13", "BIZEXP", 0.9, "llm claude@v1: software"), posted(I, "tx13", "2026-10-02"), corrected(I, "tx13", "2026-10-10"),
  classified(I, "tx14", "LIVING", 0.98, "history (5 of 5 entries)"), posted(I, "tx14", "2026-10-03"),
];
const AS_OF = "2026-12-31";
const segmentOf = (t: string) => (t === F ? "freelancer" : "individual");

describe("classification accuracy: counted by hand", () => {
  const r = classificationAccuracy(LOG, { asOf: AS_OF, segmentOf });

  it("the share is the entries not corrected within the window over the entries whose window has closed", () => {
    expect(r.windowDays).toBe(WINDOW_DAYS);
    // freelancer 5 eligible (tx1, tx2, tx3, tx4, tx5), 3 kept (tx1, tx2, tx5: its correction came after day 30); individual 3 eligible, 2 kept
    expect(r.overall).toMatchObject({ eligible: 8, notCorrected: 5, accuracy: 0.625 });
    expect(r.bySegment.freelancer).toMatchObject({ eligible: 5, notCorrected: 3, accuracy: 0.6 });
    expect(r.bySegment.individual).toMatchObject({ eligible: 3, notCorrected: 2, accuracy: 0.6667 });
  });

  it("says how each answer was chosen and how sure the classifier was, so over-confidence is visible", () => {
    expect(r.byMethod.merchant).toMatchObject({ eligible: 3, notCorrected: 2 });      // tx1, tx3 (corrected), tx5
    expect(r.byMethod.rule).toMatchObject({ eligible: 1, notCorrected: 1 });
    expect(r.byMethod.history).toMatchObject({ eligible: 2, notCorrected: 1 });        // tx4 (changed at approval), tx14
    expect(r.byMethod.llm).toMatchObject({ eligible: 2, notCorrected: 1 });
    expect(r.byConfidence["below 0.70"]).toMatchObject({ eligible: 0, accuracy: null });
    expect(r.byConfidence["0.70 to 0.85"]).toMatchObject({ eligible: 1, notCorrected: 0 });   // tx4
    expect(r.byConfidence["0.85 to 0.95"]).toMatchObject({ eligible: 5, notCorrected: 3 });   // tx1, tx3, tx5, tx12, tx13
    expect(r.byConfidence["0.95 and above"]).toMatchObject({ eligible: 2, notCorrected: 2 }); // tx2, tx14
  });

  it("accounts for every entry it leaves out, and a correction after the window is shown, not counted as a miss", () => {
    expect(r.excluded).toEqual({ suspense: 1, ownAccountTransfer: 1, waitingForDecision: 1, rejected: 1, notPosted: 1, inWindow: 1, inWindowCorrected: 1 });
    expect(r.lateCorrections).toBe(1);
    expect(r.unmatchedCorrections).toBe(1);
    // Every classified transaction is either counted or left out for one stated reason: 8 eligible + 6 left out = tx1 to tx14.
    // (inWindowCorrected is a part of inWindow, not another reason.)
    const { inWindowCorrected, ...reasons } = r.excluded;
    expect(inWindowCorrected).toBeLessThanOrEqual(r.excluded.inWindow);
    expect(r.overall.eligible + Object.values(reasons).reduce((a, b) => a + b, 0)).toBe(14);
  });

  it("warns about thin data, young entries and stalled postings, and does not pass the Phase 0 exit", () => {
    expect(r.warnings).toEqual(expect.arrayContaining([
      `only 8 eligible classifications; the Phase 0 exit needs at least 2,000`,
      `segment freelancer has 5 eligible classifications, fewer than ${MIN_SEGMENT}: too few to say it meets or misses a target`,
      "1 classified entries have no posting: check the pipeline for stalled drafts or rejected postings",
      "1 entries are still inside their 30-day correction window (1 already corrected) and are not counted yet",
      "1 corrections are to journals that did not come from a classified transaction and are not part of this measure",
      "1 corrections came after the 30-day window and are not counted as misses",
    ]));
    expect(r.exit).toMatchObject({ needed: PHASE0_MIN_ELIGIBLE, enoughData: false, overallMet: false, met: false });
    expect(r.exit.segments.every((s) => s.insufficient && !s.met)).toBe(true);
  });

  it("an entry is counted only once its window has closed: the day before it does not, the day it closes does", () => {
    const one = [classified(F, "z", "LIVING", 0.85, "merchant keyword 'x'"), posted(F, "z", "2026-10-01")];     // window closes 2026-10-31
    expect(classificationAccuracy(one, { asOf: "2026-10-30" }).overall.eligible).toBe(0);
    expect(classificationAccuracy(one, { asOf: "2026-10-31" }).overall.eligible).toBe(1);
    expect(classificationAccuracy(one, { asOf: "2026-10-30" }).warnings).toContain("no classification has completed its correction window: there is nothing to measure yet");
    expect(classificationAccuracy(one, { asOf: "2026-10-15", windowDays: 7 }).overall.eligible).toBe(1);        // a shorter window
  });

  it("a correction within the window, on the last day of it, counts; on the next day it does not", () => {
    const base = (day: string) => [classified(F, "z", "LIVING", 0.85, "merchant keyword 'x'"), posted(F, "z", "2026-10-01"), corrected(F, "z", day)];
    expect(classificationAccuracy(base("2026-10-31"), { asOf: AS_OF }).overall).toMatchObject({ eligible: 1, notCorrected: 0 });
    expect(classificationAccuracy(base("2026-11-01"), { asOf: AS_OF }).overall).toMatchObject({ eligible: 1, notCorrected: 1 });
  });

  it("an empty log has no accuracy, not a zero, and events arriving out of order give the same answer", () => {
    expect(classificationAccuracy([], { asOf: AS_OF }).overall).toEqual({ eligible: 0, notCorrected: 0, accuracy: null, low95: null, high95: null });
    const shuffled = [...LOG].reverse();
    expect(classificationAccuracy(shuffled, { asOf: AS_OF, segmentOf })).toEqual(r);
  });

  it("names how an answer was chosen from the source text", () => {
    expect(["rule 'acme'", "history (3 of 4 entries)", "merchant keyword 'swiggy'", "llm model@v1: x", "own-account transfer", "no rule, history or keyword matched"].map(methodOf))
      .toEqual(["rule", "history", "merchant", "llm", "other", "other"]);
  });
});

describe("classification accuracy: the interval and the Phase 0 exit", () => {
  it("the 95% interval is wide when the sample is small, and is not the plain share", () => {
    expect(wilson95(0, 0)).toBeNull();
    expect(wilson95(20, 20)).toEqual([0.8389, 1]);                  // n / (n + z²) when every entry is right
    const [lo, hi] = wilson95(5, 8)!;
    expect(lo).toBeGreaterThan(0.3); expect(lo).toBeLessThan(0.32);
    expect(hi).toBeGreaterThan(0.85); expect(hi).toBeLessThan(0.88);
    const [lo2, hi2] = wilson95(950, 1000)!;
    expect(hi2 - lo2).toBeLessThan(0.03);                          // a thousand entries pin the figure down
  });

  /** n entries per segment, `keep` of them left alone; the rest corrected in the window. */
  const big = (segments: Record<string, [number, number]>) => {
    const out: Envelope[] = [];
    for (const [t, [n, keep]] of Object.entries(segments)) for (let i = 0; i < n; i++) {
      out.push(classified(t, `${t}-${i}`, "LIVING", 0.85, "merchant keyword 'x'"), posted(t, `${t}-${i}`, "2026-10-01"));
      if (i >= keep) out.push(corrected(t, `${t}-${i}`, "2026-10-10"));
    }
    return out;
  };
  const exit = (segments: Record<string, [number, number]>) => classificationAccuracy(big(segments), { asOf: AS_OF, segmentOf: (t) => t }).exit;

  it("passes with at least 2,000 eligible, 95% overall and every segment at 90% or more", () => {
    const e = exit({ individual: [1000, 980], freelancer: [1000, 970] });             // 98% and 97%
    expect(e).toMatchObject({ enoughData: true, overallMet: true, met: true });
    expect(e.segments.map((s) => [s.segment, s.met])).toEqual([["freelancer", true], ["individual", true]]);
  });

  it("fails when one segment is below 90% even though the overall figure is above 95%", () => {
    const e = exit({ individual: [1900, 1890], freelancer: [100, 85] });              // overall 98.75%, freelancer 85%
    expect(e.overallMet).toBe(true);
    expect(e.segments.find((s) => s.segment === "freelancer")).toMatchObject({ met: false, insufficient: false });
    expect(e.met).toBe(false);
  });

  it("fails below 2,000 eligible, below 95% overall, and when a segment is too small to judge, however good it looks", () => {
    expect(exit({ individual: [1000, 1000], freelancer: [900, 900] })).toMatchObject({ enoughData: false, met: false });          // 1,900
    expect(exit({ individual: [1000, 900], freelancer: [1000, 940] })).toMatchObject({ enoughData: true, overallMet: false, met: false });   // 92%
    const tiny = exit({ individual: [2000, 2000], freelancer: [10, 10] });                                                       // 100% of ten
    expect(tiny.segments.find((s) => s.segment === "freelancer")).toMatchObject({ insufficient: true, met: false });
    expect(tiny.met).toBe(false);
  });
});

// ---------------------------------------------------------------- the real pipeline
describe("classification accuracy: measured from what the pipeline recorded", () => {
  const T = "acc", B = "main", OWNER = "owner:acc";
  const clock = { value: "2026-10-25" };
  let cell: Cell, stop: () => Promise<void>;
  beforeAll(async () => {
    ({ cell, stop } = await startCell(clock));
    await enrol(cell, T, [OWNER]);
    await cell.gl.openBook(T, B, "acc", "freelancer", OWNER);
    await cell.settle();
  });
  afterAll(async () => { await stop(); });

  it("a statement's lines are classified, reviewed and corrected, and the measure counts exactly those", async () => {
    await cell.channels.submitStatement(T, B, [
      "Date,Narration,Withdrawal Amt,Deposit Amt",
      "01/10/2026,UPI/DR/11/SWIGGY/swiggy@icici,400,",
      "02/10/2026,UPI/DR/12/ZOMATO/zomato@icici,650,",
      "03/10/2026,UPI/DR/13/BIGBASKET/bigbasket@ybl,1800,",
      "04/10/2026,UPI/DR/14/UNKNOWN VENDOR 4471/x@y,900,",
    ].join("\n"), OWNER);
    await cell.settle();
    const queue = (await cell.agent.queue(T)) as unknown as { draft_id: string; proposal: { narration: string; accountId: string } }[];
    const by = (word: string) => queue.find((d) => d.proposal.narration.includes(word))!;
    expect([by("SWIGGY"), by("ZOMATO"), by("BIGBASKET"), by("UNKNOWN")].map((d) => d.proposal.accountId)).toEqual(["LIVING", "LIVING", "LIVING", "SUSPENSE"]);

    await cell.agent.approveDraft(T, by("SWIGGY").draft_id, OWNER);                          // as proposed
    await cell.agent.approveDraft(T, by("ZOMATO").draft_id, OWNER, "BIZEXP");                // the person changes the account
    const big = await cell.agent.approveDraft(T, by("BIGBASKET").draft_id, OWNER);           // as proposed ...
    await cell.settle();
    await cell.agent.correct(T, big.journalId, "BIZEXP", OWNER);                             // ... and corrected afterwards
    await cell.settle();

    // The events were recorded now, so the window closes 30 days from now.
    const now = new Date().toISOString().slice(0, 10), later = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const early = await measureClassification(cell.store, [T], { asOf: now });
    expect(early.overall.eligible).toBe(0);                                                  // all inside their window
    expect(early.excluded).toMatchObject({ inWindow: 3, inWindowCorrected: 2, suspense: 1 });

    const r = await measureClassification(cell.store, [T], { asOf: later, segmentOf: () => "freelancer" });
    expect(r.overall).toMatchObject({ eligible: 3, notCorrected: 1, accuracy: 0.3333 });      // SWIGGY kept; ZOMATO changed at approval; BIGBASKET corrected
    expect(r.byMethod.merchant).toMatchObject({ eligible: 3, notCorrected: 1 });
    expect(r.excluded).toMatchObject({ suspense: 1, inWindow: 0, waitingForDecision: 0 });
    expect(r.unmatchedCorrections).toBe(0);
    expect(r.exit).toMatchObject({ enoughData: false, met: false });
  });
});
