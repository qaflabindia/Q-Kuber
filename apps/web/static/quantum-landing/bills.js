/* Twelve sample bills and the exact search over all 4,096 ways to pay them. Invented data: no real supplier. */
(function (root) {
  "use strict";
  // amount and cost are rupees; due is days from today (negative is overdue); cost is what leaving it unpaid this week costs.
  const BILLS = [
    { id: "B01", supplier: "Meridian Steel", amount: 310000, due: -6, msme: false, cost: 5200 },
    { id: "B02", supplier: "Kaveri Packaging", amount: 145000, due: 0, msme: true, cost: 2900 },
    { id: "B03", supplier: "Nila Logistics", amount: 92000, due: 2, msme: true, cost: 3400 },
    { id: "B04", supplier: "Arohan Chemicals", amount: 128000, due: -12, msme: false, cost: 6100 },
    { id: "B05", supplier: "Arohan Chemicals", amount: 87000, due: -3, msme: false, cost: 4300 },
    { id: "B06", supplier: "Sagar Tools", amount: 64000, due: 4, msme: true, cost: 2600 },
    { id: "B07", supplier: "Vetri Electricals", amount: 118000, due: -20, msme: false, cost: 7400 },
    { id: "B08", supplier: "Indus Prints", amount: 41000, due: 1, msme: true, cost: 1900 },
    { id: "B09", supplier: "Meridian Steel", amount: 76000, due: -9, msme: false, cost: 4800 },
    { id: "B10", supplier: "Lotus Office", amount: 23000, due: -15, msme: false, cost: 1700 },
    { id: "B11", supplier: "Kaveri Packaging", amount: 58000, due: 6, msme: true, cost: 1500 },
    { id: "B12", supplier: "Cauvery Freight", amount: 99000, due: -2, msme: false, cost: 3900 },
  ];
  const TOGETHER = 1500; // extra cost when two bills of one supplier are both left unpaid
  const N = BILLS.length, ALL = 1 << N;

  function measure(mask) {
    let paid = 0, cost = 0, count = 0;
    for (let i = 0; i < N; i++) {
      if (mask & (1 << i)) { paid += BILLS[i].amount; count++; }
      else cost += BILLS[i].cost;
    }
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++)
      if (BILLS[i].supplier === BILLS[j].supplier && !(mask & (1 << i)) && !(mask & (1 << j))) cost += TOGETHER;
    return { paid, cost, count };
  }
  const RUNS = Array.from({ length: ALL }, (_, m) => measure(m));
  const MAX_PAID = RUNS[ALL - 1].paid, MAX_COST = RUNS[0].cost;

  /* The usual rule: MSME suppliers first, then the earliest due date; pay whatever still fits. */
  function usualRule(cash, held) {
    const order = BILLS.map((_, i) => i).sort((a, b) =>
      Number(BILLS[b].msme) - Number(BILLS[a].msme) || BILLS[a].due - BILLS[b].due || a - b);
    let mask = 0, left = cash;
    for (const i of order) if (!held.has(i) && BILLS[i].amount <= left) { mask |= 1 << i; left -= BILLS[i].amount; }
    return mask;
  }

  /* Every run is checked. An MSME bill due today or overdue must be paid; if no run can do that, say so. */
  function solve(cash, held) {
    let heldMask = 0; for (const i of held) heldMask |= 1 << i;
    let must = 0; BILLS.forEach((b, i) => { if (b.msme && b.due <= 0 && !held.has(i)) must |= 1 << i; });
    const state = new Uint8Array(ALL); // 0 allowed, 1 over cash, 2 breaks another rule
    let best = -1, fallback = -1, allowed = 0;
    for (let m = 0; m < ALL; m++) {
      const r = RUNS[m];
      if (r.paid > cash) { state[m] = 1; continue; }
      if (m & heldMask) { state[m] = 2; continue; }
      if (fallback < 0 || r.cost < RUNS[fallback].cost) fallback = m;
      if ((m & must) !== must) { state[m] = 2; continue; }
      allowed++;
      if (best < 0 || r.cost < RUNS[best].cost || (r.cost === RUNS[best].cost && r.paid < RUNS[best].paid)) best = m;
    }
    return { best: best >= 0 ? best : fallback, missed: best < 0, allowed, state, rule: usualRule(cash, held) };
  }
  root.QK = { BILLS, N, ALL, RUNS, MAX_PAID, MAX_COST, measure, solve };
  if (typeof module !== "undefined") module.exports = root.QK;
})(typeof window !== "undefined" ? window : globalThis);
