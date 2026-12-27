import { describe, expect, it } from "vitest";
import { choosePayments, type Bill } from "@kuber/compute";

const bill = (id: string, amount: number, tier: 0 | 1 | 2 = 2): Bill => ({ id, amount: BigInt(amount), tier });

describe("Quantum payment run: the choice of bills", () => {
  it("finds a fuller set than paying in order", () => {
    const r = choosePayments([bill("a", 60), bill("b", 50), bill("c", 50)], 100n);
    expect(r.usual).toEqual(["a"]);
    expect(r.best.sort()).toEqual(["b", "c"]);
    expect(r.proven).toBe(true);
  });
  it("never trades an urgent bill for a larger total", () => {
    const r = choosePayments([bill("msme", 70, 0), bill("b", 50), bill("c", 50)], 100n);
    expect(r.best).toEqual(["msme"]);
  });
  it("keeps the usual answer when nothing is better, and pays nothing without cash", () => {
    expect(choosePayments([bill("a", 40), bill("b", 40)], 80n).best).toEqual(["a", "b"]);
    expect(choosePayments([bill("a", 40)], -5n).best).toEqual([]);
    expect(choosePayments([], 100n).best).toEqual([]);
  });
  it("agrees with trying every set, and never spends more than the cash", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 40; round++) {
      const bills = Array.from({ length: 8 }, (_, i) => bill(`b${i}`, 1 + next(500), next(3) as 0 | 1 | 2)).sort((a, b) => a.tier - b.tier);
      const cash = BigInt(next(1500));
      let top: bigint[] = [0n, 0n, 0n];
      for (let mask = 0; mask < 256; mask++) {
        const set = bills.filter((_, i) => mask & (1 << i));
        if (set.reduce((s, b) => s + b.amount, 0n) > cash) continue;
        const v = [0, 1, 2].map((t) => set.reduce((s, b) => (b.tier === t ? s + b.amount : s), 0n));
        const i = v.findIndex((x, k) => x !== top[k]);
        if (i >= 0 && v[i]! > top[i]!) top = v;
      }
      expect(choosePayments(bills, cash).bestByTier).toEqual(top);
    }
  });
});
