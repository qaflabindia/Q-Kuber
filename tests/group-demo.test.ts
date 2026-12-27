/**
 * The Aster group demo seed (scripts/group-demo): two fiscal years of the holding company, the
 * investment bank and the airline, each year closed and the group consolidated and certified by
 * Q-Kuber, with the group balance sheet balancing and a non-controlling interest for the airline.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cell } from "../apps/core/src/cell.ts";
import { GroupSeed } from "../scripts/group-demo/engine.ts";
import { Holding } from "../scripts/group-demo/holding.ts";
import { InvestmentBank } from "../scripts/group-demo/bank.ts";
import { Airline } from "../scripts/group-demo/airline.ts";
import { startCell } from "./helpers.ts";

const TO = process.env.GROUP_DEMO_TO ?? "2018-04-30";
const clock = { value: TO };
let cell: Cell, stop: () => Promise<void>, s: GroupSeed;

beforeAll(async () => {
  ({ cell, stop } = await startCell(clock, { baselineComponents: true }));
  s = new GroupSeed(cell, { from: "2016-04-01", to: TO, seed: 7, suffix: "test01", log: () => {} });
  await s.setup();
  const bank = new InvestmentBank(s), airline = new Airline(s);
  await s.run([new Holding(s, bank, airline), bank, airline]);
}, 3_600_000);
afterAll(async () => { await stop?.(); });

describe("Aster group demo seed", () => {
  it("consolidates and certifies the group at every year end, balanced, with NCI", () => {
    const ends: string[] = [];
    for (let y = 2017; `${y}-03-31` <= TO; y++) ends.push(`${y}-03-31`);
    if (TO >= "2026-09-30") ends.push("2026-09-30");
    console.log(JSON.stringify({ consolidated: s.consolidated, stats: { ...s.stats, skipped: s.stats.skipped.length }, skippedSample: s.stats.skipped.slice(0, 15) }));
    expect(s.consolidated.map((c) => c.periodEnd)).toEqual(ends);
    for (const c of s.consolidated) {
      expect(c.check).toBe("0");
      expect(BigInt(c.nci)).not.toBe(0n);
      expect(BigInt(c.owners) + BigInt(c.nci)).toBe(BigInt(c.profit));
    }
  });
  it("posts every kind of business the demo promises", async () => {
    for (const key of ["holding", "bank", "airline"] as const) {
      const st = await s.state(key);
      expect(st.journals.size).toBeGreaterThan(100);
    }
    const bank = await s.balances("bank", "2016-04-01", TO), airline = await s.balances("airline", "2016-04-01", TO);
    for (const a of ["ADVFEE", "ECMFEE", "DCMFEE", "DISTCOM", "WEALTHFEE", "LASINT", "TRSYINC"]) expect(bank.get(a) ?? 0n, a).toBeLessThan(0n);
    for (const a of ["PAXDOM", "PAXINTL", "CARGO", "HOLIDAYS", "LOYALTYREV"]) expect(airline.get(a) ?? 0n, a).toBeLessThan(0n);
    expect(await s.balance("airline", "FWDSALES")).toBeLessThan(0n);
    expect(await s.balance("bank", "DEFREV")).toBeLessThan(0n);
    expect(await s.balance("airline", "INVENTORY")).toBeGreaterThan(0n);
  });
});
