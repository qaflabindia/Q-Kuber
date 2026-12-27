/**
 * Deterministic rules engine, no database: the policy engine (strictest wins, limits only lower
 * autonomy, tuning, provenance hashes) and FIN-CASH-02 settlement matching. Coverage of these files
 * is gated at 90% by `pnpm test:coverage`.
 */
import { describe, expect, it } from "vitest";
import { PolicyEngine, parsePolicy, isActive, relaxStatsFrom, amountZScore, recordInputs, replayInputs, ACTIONS, type AutonomyTuning, type Policy } from "@kuber/policy";
import { matchSettlement, type SettlementContext, type SettlementLeg, type SettlementLine } from "@kuber/agent";
import { judge, namesAccount } from "../modules/agent/src/settlement.ts";
import { wordsOverlap, matchWords } from "@kuber/agent";

const pol = (id: string, event: string, autonomy: string, extra = "") =>
  `---\npolicy_id: ${id}\ntitle: T ${id}\nevent: ${event}\nautonomy: ${autonomy}\nstatus: active\nversion: 2\n${extra}---\nbody of ${id}\n`;
const engine = (...texts: string[]) => new PolicyEngine([parsePolicy(pol("POL-000", "EVT-ANY", "L1")), ...texts.map(parsePolicy)]);
const ON = "2026-11-05";

describe("policy parsing and provenance", () => {
  it("hashes the complete source, so any edit changes the hash", () => {
    const a = parsePolicy(pol("POL-900", "EVT-X", "L3")), b = parsePolicy(pol("POL-900", "EVT-X", "L3"));
    const c = parsePolicy(pol("POL-900", "EVT-X", "L2"));
    expect(a.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.contentHash).toBe(b.contentHash);
    expect(a.contentHash).not.toBe(c.contentHash);
    expect(parsePolicy(pol("POL-900", "EVT-X", "L3", "amount_limit_inr: 10\n")).contentHash).not.toBe(a.contentHash);
  });
  it("applies defaults and normalises dates", () => {
    const p = parsePolicy(`---\npolicy_id: POL-1\nevent: E\nautonomy: L2\neffective_from: 2026-01-01\nreview_by: null\n---\n`);
    expect(p).toMatchObject({ title: "", klass: "control", approver: "", amountLimitInr: null, status: "draft", version: 1, effectiveFrom: "2026-01-01", reviewBy: null, minConfidence: 0.97 });
    expect(parsePolicy(`---\npolicy_id: POL-1\nevent: E\nautonomy: L2\nreview_by: ""\namount_limit_inr: 500\n---\n`)).toMatchObject({ reviewBy: null, amountLimitInr: 500 });
  });
  it("refuses malformed policy files", () => {
    expect(() => parsePolicy("no front matter")).toThrow(/front matter/);
    expect(() => parsePolicy("---\npolicy_id: P\nevent: E\n---\n")).toThrow(/missing autonomy/);
    expect(() => parsePolicy("---\npolicy_id: P\nevent: E\nautonomy: L9\n---\n")).toThrow(/autonomy must be one of/);
    expect(() => parsePolicy("---\n---\n")).toThrow();
    expect(() => new PolicyEngine([parsePolicy(pol("POL-1", "E", "L2"))])).toThrow(/POL-000/);
  });
  it("activity depends on status, effective date and review date", () => {
    const p = parsePolicy(pol("P", "E", "L3", "effective_from: 2026-10-01\nreview_by: 2026-12-31\n"));
    expect(isActive(p, "2026-09-30")).toBe(false);
    expect(isActive(p, "2026-10-01")).toBe(true);
    expect(isActive(p, "2026-12-31")).toBe(true);
    expect(isActive(p, "2027-01-01")).toBe(false);
    expect(isActive({ ...p, status: "draft" } as Policy, ON)).toBe(false);
  });
});

describe("policy decisions", () => {
  it("no active policy falls to POL-000 and says so; EVT-ANY does not", () => {
    const e = engine();
    const d = e.decide({ eventCode: "EVT-NONE", on: ON });
    expect(d.policyIds).toEqual(["POL-000"]);
    expect(d.reasons.join()).toMatch(/global default/);
    expect(e.decide({ eventCode: "EVT-ANY", on: ON }).reasons).toEqual([]);
  });
  it("the strictest of several policies wins and every hash is carried", () => {
    const e = engine(pol("POL-A", "EVT-X", "L4"), pol("POL-B", "EVT-X", "L2", "approver: Controller\n"));
    const d = e.decide({ eventCode: "EVT-X", on: ON });
    expect(d).toMatchObject({ level: "L2", action: ACTIONS.L2, approver: "Controller", policyIds: ["POL-A", "POL-B"] });
    expect(d.policyHashes).toEqual(e.policies.filter((p) => p.event === "EVT-X").map((p) => p.contentHash));
    expect(d.reasons[0]).toMatch(/2 policies apply/);
  });
  it("an amount above the lowest limit allows at most L2; at the limit it does not", () => {
    const e = engine(pol("POL-A", "EVT-X", "L4", "amount_limit_inr: 1000\n"));
    expect(e.decide({ eventCode: "EVT-X", on: ON, amountPaise: 100_000n }).level).toBe("L4");
    const d = e.decide({ eventCode: "EVT-X", on: ON, amountPaise: 100_001n });
    expect(d.level).toBe("L2");
    expect(d.reasons.join()).toMatch(/above limit/);
    expect(engine(pol("POL-A", "EVT-X", "L1", "amount_limit_inr: 1\n")).decide({ eventCode: "EVT-X", on: ON, amountPaise: 10_000n }).level).toBe("L1");
  });
  it("low confidence or an unknown counterparty gives draft only; missing confidence is not low", () => {
    const e = engine(pol("POL-A", "EVT-X", "L3"));
    expect(e.decide({ eventCode: "EVT-X", on: ON }).level).toBe("L3");
    expect(e.decide({ eventCode: "EVT-X", on: ON, confidence: 0.5 }).level).toBe("L1");
    expect(e.decide({ eventCode: "EVT-X", on: ON, confidence: 0.99, counterpartyKnown: false }).level).toBe("L1");
    expect(e.decide({ eventCode: "EVT-X", on: ON, confidence: 0.99, counterpartyKnown: true }).level).toBe("L3");
    expect(engine(pol("POL-A", "EVT-X", "L3", "min_confidence: 0.5\n")).decide({ eventCode: "EVT-X", on: ON, confidence: 0.6 }).level).toBe("L3");
  });
  it("an override only lowers autonomy", () => {
    const e = engine(pol("POL-A", "EVT-X", "L3"));
    expect(e.decide({ eventCode: "EVT-X", on: ON, overrideMax: "L1" })).toMatchObject({ level: "L1" });
    expect(e.decide({ eventCode: "EVT-X", on: ON, overrideMax: "L4" }).level).toBe("L3");
    expect(e.decide({ eventCode: "EVT-X", on: ON, overrideMax: null }).level).toBe("L3");
  });
});

describe("autonomy tuning", () => {
  const e = engine(pol("POL-A", "EVT-TXN-INGESTED", "L3", "amount_limit_inr: 25000\n"), pol("POL-B", "EVT-OTHER", "L3"));
  const tuning = (t: Partial<AutonomyTuning> = {}): AutonomyTuning => ({ ...e.untunedEquivalent("EVT-TXN-INGESTED", ON), l4MinConfidence: 0.95, relaxAfterAcceptances: 3, accuracyFloor: 0.9, ...t });
  const relax = relaxStatsFrom([true, true, true, true, false, ...Array(15).fill(true)]);

  it("the untuned equivalent reproduces the untuned decision", () => {
    for (const confidence of [0.5, 0.98]) for (const amountPaise of [0n, 2_500_001n]) {
      const base = e.decide({ eventCode: "EVT-TXN-INGESTED", on: ON, confidence, amountPaise });
      const t = e.decide({ eventCode: "EVT-TXN-INGESTED", on: ON, confidence, amountPaise, tuning: e.untunedEquivalent("EVT-TXN-INGESTED", ON) });
      expect(t.level).toBe(base.level);
    }
    expect(e.untunedEquivalent("EVT-OTHER", ON).amountCeilingPaise).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("relaxes L3 to L4 only after the run and accuracy, and never above the limits", () => {
    const base = { eventCode: "EVT-TXN-INGESTED", on: ON, confidence: 0.97, relax, tuning: tuning() };
    expect(e.decide(base).level).toBe("L4");
    expect(e.decide({ ...base, tuning: tuning({ relaxAfterAcceptances: 5 }) }).level).toBe("L3");
    expect(e.decide({ ...base, tuning: tuning({ accuracyFloor: 0.99 }) }).level).toBe("L3");
    expect(e.decide({ ...base, tuning: tuning({ l4MinConfidence: null }) }).level).toBe("L3");
    expect(e.decide({ ...base, relax: undefined }).level).toBe("L3");
    expect(e.decide({ ...base, relax: relaxStatsFrom([]) }).level).toBe("L3");
    expect(e.decide({ ...base, confidence: 0.94 }).level).toBe("L1");
    expect(e.decide({ ...base, amountPaise: 2_500_001n }).level).toBe("L2");
    expect(e.decide({ ...base, counterpartyKnown: false }).level).toBe("L1");
  });
  it("the tuned ceiling and amount z-score send unusual amounts to a person", () => {
    const t = tuning({ amountCeilingPaise: 50_000, amountZLimit: 3 });
    const base = { eventCode: "EVT-TXN-INGESTED", on: ON, confidence: 0.99, tuning: t };
    expect(e.decide({ ...base, amountPaise: 50_001n }).level).toBe("L2");
    expect(e.decide({ ...base, amountPaise: 50_000n, amountZ: 2 }).level).toBe("L3");
    expect(e.decide({ ...base, amountPaise: 100n, amountZ: 4.2 })).toMatchObject({ level: "L1" });
    expect(e.decide({ ...base, amountPaise: 100n, amountZ: Infinity }).reasons.join()).toMatch(/∞/);
    expect(e.decide({ ...base, amountPaise: 100n, amountZ: null }).level).toBe("L3");
    expect(e.decide({ ...base, amountPaise: 100n }).level).toBe("L3");
    expect(e.decide({ ...base, tuning: tuning({ amountZLimit: null }), amountZ: 99 }).level).toBe("L3");
  });
  it("the confidence floor of a tuning cannot go below the LLM cap", () => {
    expect(e.decide({ eventCode: "EVT-TXN-INGESTED", on: ON, confidence: 0.9, tuning: tuning({ l3MinConfidence: 0.1 }) }).level).toBe("L1");
  });
  it("a tuning is ignored for any other event", () => {
    const d = e.decide({ eventCode: "EVT-OTHER", on: ON, confidence: 0.98, tuning: tuning({ l3MinConfidence: 0.91, amountCeilingPaise: 0 }), amountPaise: 5n });
    expect(d.level).toBe("L3");
  });
  it("statistics helpers", () => {
    expect(relaxStatsFrom([true, true, false, true])).toEqual({ consecutiveAccepted: 2, resolved: 4, accepted: 3 });
    expect(relaxStatsFrom(Array(150).fill(true)).resolved).toBe(100);
    expect(amountZScore(5, [1, 2])).toBeNull();
    expect(amountZScore(10, [10, 10, 10])).toBe(0);
    expect(amountZScore(11, [10, 10, 10])).toBe(Infinity);
    expect(amountZScore(14, [10, 12, 14, 12])).toBeCloseTo(Math.sqrt(2), 5);
  });
});

describe("settlement matching", () => {
  const leg = (journalId: string, remaining: bigint, narration: string, o: Partial<SettlementLeg> = {}): SettlementLeg =>
    ({ journalId, txnDate: "2026-09-10", remaining, narration, partyName: null, provisional: false, otherAccounts: [], ...o });
  const line = (signed: bigint, narration: string, o: Partial<SettlementLine> = {}): SettlementLine => ({ txnDate: "2026-09-12", signed, narration, ...o });
  const ctx = (legs: SettlementLeg[], o: Partial<SettlementContext> = {}): SettlementContext => ({ legs, prior: [], own: [], feeTolerance: 0n, windowDays: 30, ...o });

  it("a zero line matches nothing", () => expect(matchSettlement(line(0n, "x"), ctx([])).kind).toBe("none"));
  it("one entry of the same amount on a shared reference or counterparty clears one-to-one", () => {
    expect(matchSettlement(line(-5000n, "NEFT UTR123456 ACME"), ctx([leg("J1", -5000n, "Cheque to Acme UTR123456")]))).toMatchObject({ kind: "clear", match: "one_to_one", basis: "reference" });
    expect(matchSettlement(line(-5000n, "UPI Acme Traders"), ctx([leg("J1", -5000n, "Payment", { partyName: "Acme Traders" })]))).toMatchObject({ kind: "clear", basis: "counterparty" });
  });
  it("two equal candidates on the same evidence, or unidentifiable ones, go to review", () => {
    const two = matchSettlement(line(-5000n, "UTR123456"), ctx([leg("J1", -5000n, "UTR123456"), leg("J2", -5000n, "UTR123456")]));
    expect(two).toMatchObject({ kind: "review", review: "match", candidates: ["J1", "J2"] });
    expect(matchSettlement(line(-5000n, "xx"), ctx([leg("J1", -5000n, "")]))).toMatchObject({ kind: "review", review: "match" });
    const many = matchSettlement(line(-5000n, "xx"), ctx([leg("J1", -5000n, ""), leg("J2", -5000n, "")]));
    expect(many).toMatchObject({ kind: "review" });
    expect((many as { reason: string }).reason).toMatch(/2 book entries/);
  });
  it("the direction must agree and old entries are out of the counterparty window, but not references", () => {
    expect(matchSettlement(line(5000n, "UTR123456"), ctx([leg("J1", -5000n, "UTR123456")])).kind).toBe("none");
    expect(matchSettlement(line(-5000n, "Acme"), ctx([leg("J1", -5000n, "Acme", { txnDate: "2026-01-01" })])).kind).toBe("none");
    expect(matchSettlement(line(-5000n, "UTR123456"), ctx([leg("J1", -5000n, "UTR123456", { txnDate: "2026-01-01" })])).kind).toBe("clear");
    expect(matchSettlement(line(-5000n, "UTR123456"), ctx([leg("J1", -5000n, "UTR123456", { txnDate: "2026-09-20" })])).kind).toBe("none");
    expect(matchSettlement(line(-5000n, "UTR123456"), ctx([leg("J1", 0n, "UTR123456")])).kind).toBe("none");
  });
  it("an own-account transfer entry matches on the account's last four digits", () => {
    const own = [{ glAccountId: "BANK2", last4: "4321" }];
    const l = leg("J1", -5000n, "Sweep", { otherAccounts: ["BANK2"] });
    expect(matchSettlement(line(-5000n, "TRF to a/c XX4321"), ctx([l], { own }))).toMatchObject({ kind: "clear", basis: "own_account" });
    expect(namesAccount("a/c XXXX4321", "4321")).toBe(true);
    expect(namesAccount("ref 43219", "4321")).toBe(false);
    expect(judge(line(-1n, "Acme"), leg("J", -1n, "Beta"), [])).toBe("different");
  });
  it("one-to-many: entries sharing the reference, or one counterparty's unique combination", () => {
    const byRef = matchSettlement(line(-5000n, "UTR123456"), ctx([leg("J1", -2000n, "UTR123456"), leg("J2", -3000n, "UTR123456")]));
    expect(byRef).toMatchObject({ kind: "clear", match: "one_to_many", basis: "reference" });
    const mk = (...r: [string, bigint][]) => r.map(([id, a]) => leg(id, a, "Acme invoice", { partyName: "Acme" }));
    expect(matchSettlement(line(-5000n, "Acme"), ctx(mk(["A", -2000n], ["B", -3000n], ["C", -700n])))).toMatchObject({ kind: "clear", basis: "counterparty", legs: [{ journalId: "A" }, { journalId: "B" }] });
    const amb = matchSettlement(line(-5000n, "Acme"), ctx(mk(["A", -2000n], ["B", -3000n], ["C", -1000n], ["D", -4000n])));
    expect(amb).toMatchObject({ kind: "review", review: "match" });
  });
  it("a larger referenced entry is a partial settlement, or a fee within tolerance", () => {
    const l = leg("J1", -10_000n, "UTR123456");
    expect(matchSettlement(line(-9_800n, "UTR123456"), ctx([l]))).toMatchObject({ kind: "clear", match: "partial" });
    expect(matchSettlement(line(-9_800n, "UTR123456"), ctx([l], { feeTolerance: 200n }))).toMatchObject({ kind: "review", review: "fee" });
    expect(matchSettlement(line(-9_000n, "UTR123456"), ctx([l], { feeTolerance: 200n }))).toMatchObject({ kind: "clear", match: "partial" });
    expect(matchSettlement(line(-9_000n, "UTR123456"), ctx([l, leg("J2", -12_000n, "UTR123456")]))).toMatchObject({ kind: "review", review: "partial" });
  });
  it("a larger entry of one counterparty is for a person", () => {
    const l = leg("J1", -10_000n, "Acme invoice", { partyName: "Acme" });
    expect(matchSettlement(line(-9_000n, "Acme"), ctx([l]))).toMatchObject({ kind: "review", review: "partial" });
    expect(matchSettlement(line(-9_900n, "Acme"), ctx([l], { feeTolerance: 200n }))).toMatchObject({ kind: "review", review: "fee" });
  });
  it("returns need wording, an opposite earlier cleared line and a shared reference", () => {
    const prior = [{ txnId: "T1", txnDate: "2026-09-01", signed: -5000n, narration: "NEFT UTR123456", reference: null, journalIds: ["J9"] }];
    expect(matchSettlement(line(5000n, "RTN UTR123456"), ctx([], { prior }))).toMatchObject({ kind: "review", review: "return", candidates: ["J9"] });
    const two = matchSettlement(line(5000n, "RTN UTR123456"), ctx([], { prior: [...prior, { ...prior[0]!, txnId: "T2", journalIds: ["J8"] }] }));
    expect((two as { reason: string }).reason).toMatch(/one of 2 payments/);
    expect(matchSettlement(line(5000n, "RTN UTR123456"), ctx([], { prior: [{ ...prior[0]!, signed: 5000n }] })).kind).toBe("none");
    expect(matchSettlement(line(5000n, "UTR123456 credit"), ctx([], { prior })).kind).toBe("none");
  });
  it("an own-account transfer with no entry is posted as a transfer, only when exactly one account is named", () => {
    const own = [{ glAccountId: "B2", last4: "4321" }, { glAccountId: "B3", last4: "4321" }];
    expect(matchSettlement(line(-5000n, "NEFT TRF a/c 4321"), ctx([], { own: [own[0]!] }))).toEqual({ kind: "transfer", toAccount: "B2" });
    expect(matchSettlement(line(-5000n, "NEFT TRF a/c 4321"), ctx([], { own })).kind).toBe("none");
    expect(matchSettlement(line(-5000n, "Lunch"), ctx([], { own })).kind).toBe("none");
  });
});

describe("reproducing a decision from recorded versions (F16)", () => {
  const a = pol("POL-A", "EVT-X", "L3", "amount_limit_inr: 1000\n"), b = pol("POL-B", "EVT-X", "L4");
  const e = engine(a, b);
  const inputs = { eventCode: "EVT-X", on: ON, amountPaise: "5000", confidence: 0.99 };
  const recorded = () => { const d = e.decide(replayInputs(inputs)); return { policyHashes: d.policyHashes!, level: d.level, action: d.action, policyIds: d.policyIds }; };
  it("recomputes the same decision from exactly the recorded sources, not needing the default policy", () => {
    const r = PolicyEngine.reproduce(recorded(), inputs, [a, b]);
    expect(r).toMatchObject({ reproduced: true, problems: [] });
    expect(r.decision!.level).toBe("L3");
  });
  it("is not reproduced when a cited source is missing, unparseable, or the outcome or policies differ", () => {
    expect(PolicyEngine.reproduce(recorded(), inputs, [a]).problems.join()).toMatch(/no stored source for policy hash/);
    expect(PolicyEngine.reproduce(recorded(), inputs, [a, b, "not a policy"]).problems.join()).toMatch(/does not parse/);
    expect(PolicyEngine.reproduce({ ...recorded(), level: "L1" }, inputs, [a, b]).problems.join()).toMatch(/recomputed L3\/post_then_ratify, recorded L1/);
    expect(PolicyEngine.reproduce({ ...recorded(), policyIds: ["POL-B", "POL-A"] }, inputs, [a, b]).problems.join()).toMatch(/recomputed policies/);
    expect(PolicyEngine.reproduce(recorded(), { ...inputs, amountPaise: "ten" }, [a, b]).problems.join()).toMatch(/could not be recomputed/);
  });
  it("a later edit of a policy changes its hash, so the old decision still reproduces from the old source", () => {
    const edited = pol("POL-A", "EVT-X", "L1", "amount_limit_inr: 1000\n");
    expect(parsePolicy(edited).contentHash).not.toBe(parsePolicy(a).contentHash);
    expect(PolicyEngine.reproduce(recorded(), inputs, [a, b]).reproduced).toBe(true);
    expect(PolicyEngine.reproduce(recorded(), inputs, [edited, b]).problems.join()).toMatch(/no stored source/);
  });
  it("inputs survive recording as JSON, including bigint paise and an infinite z-score", () => {
    const i = { eventCode: "E", on: ON, amountPaise: 12345678901234567890n, confidence: 0.9, counterpartyKnown: false, overrideMax: null, amountZ: Infinity,
      tuning: e.untunedEquivalent("EVT-X", ON), relax: relaxStatsFrom([true]) };
    const back = replayInputs(JSON.parse(JSON.stringify(recordInputs(i))));
    expect(back).toEqual(i);
    expect(replayInputs(recordInputs({ eventCode: "E", on: ON, amountZ: 2.5 })).amountZ).toBe(2.5);
    expect(recordInputs({ eventCode: "E", on: ON })).toEqual({ eventCode: "E", on: ON });
  });
  it("byHash finds a loaded version", () => {
    const h = e.policies.find((p) => p.policyId === "POL-A")!.contentHash;
    expect(e.byHash(h)?.policyId).toBe("POL-A");
    expect(e.byHash("0".repeat(64))).toBeUndefined();
  });
});

describe("counterparty words", () => {
  it("stop words and short tokens are ignored; a word that begins another (4+ letters) overlaps", () => {
    expect(wordsOverlap(matchWords("Acme Traders"), matchWords("ACME TRADERS PVT"))).toBe(true);
    expect(wordsOverlap(matchWords("Infosys"), matchWords("Infosystems Ltd"))).toBe(true);
    expect(wordsOverlap(matchWords("Acme"), matchWords("Beta"))).toBe(false);
  });
});
