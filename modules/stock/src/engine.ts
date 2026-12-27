/**
 * Stock valuation, pure (FIN-INV-01/02). Quantities are integers in thousandths of the item's base unit; values are
 * paise. Movements are valued in (date, recording order), so recalculating after a backdated movement is
 * deterministic: the same movements always give the same costs.
 *
 *   FIFO              each receipt is a cost layer; an issue consumes the oldest layers first.
 *   Weighted average  a perpetual moving average: an issue is costed at the running average.
 *
 * Quantity and value roll forward independently. A transfer moves quantity between locations and never changes value;
 * goods held for others (not owned) are counted but never valued. Owned stock may not go negative at any location,
 * at any point in time.
 */
export const MILLI = 1000n;
export type Method = "fifo" | "wavg";
export type MoveKind = "receipt" | "issue" | "transfer" | "return_out" | "return_in" | "adjust_in" | "adjust_out" | "produce" | "consume";
/** Kinds that bring value in (an output of production is valued like a receipt; a consumption like an issue). */
export const INWARD: ReadonlySet<MoveKind> = new Set(["receipt", "return_in", "adjust_in", "produce"]);
export interface Movement {
  moveId: string; seq: number; date: string; itemId: string; kind: MoveKind; qty: bigint; location: string; toLocation: string | null; batch: string | null;
  owned: boolean; value: bigint | null; ofMove: string | null;
}
interface Layer { moveId: string; date: string; qty: bigint; value: bigint }
export interface ItemValuation {
  itemId: string; qty: bigint; value: bigint; heldForOthers: bigint;
  byLocation: Map<string, bigint>; byBatch: Map<string, bigint>; layers: Layer[];
  costs: Map<string, bigint>;            // moveId → value moved out (issues, returns out, adjustments out) or in (receipts, returns in, adjustments in)
  negative: { moveId: string; date: string; location: string; batch: string | null; short: bigint } | null;
}

const round = (n: bigint, d: bigint) => { if (d === 0n) return 0n; const q = n / d, r = n % d; return 2n * (r < 0n ? -r : r) >= (d < 0n ? -d : d) ? q + (n < 0n !== d < 0n ? -1n : 1n) : q; };
export const ordered = (moves: Movement[]) => [...moves].sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);

/** Value every movement of one item up to and including `asOf` (null: all). */
export function valueItem(itemId: string, method: Method, moves: Movement[], asOf: string | null = null): ItemValuation {
  const v: ItemValuation = { itemId, qty: 0n, value: 0n, heldForOthers: 0n, byLocation: new Map(), byBatch: new Map(), layers: [], costs: new Map(), negative: null };
  const loc = (l: string, d: bigint, m: Movement) => {
    const n = (v.byLocation.get(l) ?? 0n) + d;
    v.byLocation.set(l, n);
    if (n < 0n && !v.negative) v.negative = { moveId: m.moveId, date: m.date, location: l, batch: null, short: -n };
  };
  const bat = (m: Movement, d: bigint) => {
    if (!m.batch) return;
    const k = `${m.location}|${m.batch}`, n = (v.byBatch.get(k) ?? 0n) + d;
    v.byBatch.set(k, n);
    if (n < 0n && !v.negative) v.negative = { moveId: m.moveId, date: m.date, location: m.location, batch: m.batch, short: -n };
  };
  /** Take `q` out of valuation: FIFO from the oldest layers, average at the running average. */
  const out = (q: bigint) => {
    if (q <= 0n) return 0n;
    if (method === "wavg") {
      const c = v.qty > 0n ? (q >= v.qty ? v.value : round(v.value * q, v.qty)) : 0n;
      v.value -= c; v.qty -= q;
      return c;
    }
    let left = q, cost = 0n;
    while (left > 0n && v.layers.length) {
      const l = v.layers[0]!;
      if (l.qty <= left) { cost += l.value; left -= l.qty; v.layers.shift(); continue; }
      const c = round(l.value * left, l.qty);
      l.value -= c; l.qty -= left; cost += c; left = 0n;
    }
    v.qty -= q; v.value -= cost;
    return cost;
  };
  const into = (m: Movement, q: bigint, value: bigint) => {
    v.qty += q; v.value += value;
    if (method === "fifo") v.layers.push({ moveId: m.moveId, date: m.date, qty: q, value });
  };
  /** The current unit cost for a count gain: the running average, else the latest layer, else nothing. */
  const unitValue = (q: bigint) => {
    if (method === "wavg") return v.qty > 0n ? round(v.value * q, v.qty) : 0n;
    const l = v.layers.at(-1);
    return l && l.qty > 0n ? round(l.value * q, l.qty) : 0n;
  };
  for (const m of ordered(moves)) {
    if (m.itemId !== itemId || (asOf && m.date > asOf)) continue;
    if (!m.owned) {
      const sign = INWARD.has(m.kind) ? 1n : m.kind === "transfer" ? 0n : -1n;
      v.heldForOthers += sign * m.qty;
      continue;
    }
    switch (m.kind) {
      case "receipt": case "produce": into(m, m.qty, m.value ?? 0n); loc(m.location, m.qty, m); bat(m, m.qty); v.costs.set(m.moveId, m.value ?? 0n); break;
      case "return_in": { const val = m.value ?? 0n; into(m, m.qty, val); loc(m.location, m.qty, m); bat(m, m.qty); v.costs.set(m.moveId, val); break; }
      case "adjust_in": { const val = m.value ?? unitValue(m.qty); into(m, m.qty, val); loc(m.location, m.qty, m); bat(m, m.qty); v.costs.set(m.moveId, val); break; }
      case "issue": case "adjust_out": case "consume": loc(m.location, -m.qty, m); bat(m, -m.qty); v.costs.set(m.moveId, out(m.qty)); break;
      case "return_out": {
        loc(m.location, -m.qty, m); bat(m, -m.qty);
        // Back to the supplier at the cost of the receipt returned, when its layer is still there (FIFO); else as an issue.
        const layer = method === "fifo" && m.ofMove ? v.layers.find((l) => l.moveId === m.ofMove) : undefined;
        if (layer && layer.qty >= m.qty) {
          const c = layer.qty === m.qty ? layer.value : round(layer.value * m.qty, layer.qty);
          layer.qty -= m.qty; layer.value -= c; v.qty -= m.qty; v.value -= c;
          if (layer.qty === 0n) v.layers = v.layers.filter((l) => l !== layer);
          v.costs.set(m.moveId, c);
        } else v.costs.set(m.moveId, out(m.qty));
        break;
      }
      case "transfer": loc(m.location, -m.qty, m); loc(m.toLocation!, m.qty, m);
        if (m.batch) { bat(m, -m.qty); bat({ ...m, location: m.toLocation! }, m.qty); }
        v.costs.set(m.moveId, 0n); break;
    }
  }
  return v;
}

/** Quantity and value roll-forward of one item for a period: opening + in − out = closing, each independently. */
export function rollForward(itemId: string, method: Method, moves: Movement[], from: string, to: string) {
  const dayBefore = new Date(Date.parse(`${from}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const open = valueItem(itemId, method, moves, dayBefore), close = valueItem(itemId, method, moves, to);
  const k = { receipts: [0n, 0n], produced: [0n, 0n], consumed: [0n, 0n], issues: [0n, 0n], returnsOut: [0n, 0n], returnsIn: [0n, 0n], adjustments: [0n, 0n], transfers: [0n, 0n] };
  for (const m of moves) {
    if (m.itemId !== itemId || !m.owned || m.date < from || m.date > to) continue;
    const c = close.costs.get(m.moveId) ?? 0n;
    const add = (x: bigint[], q: bigint, val: bigint) => { x[0]! += q; x[1]! += val; };
    if (m.kind === "receipt") add(k.receipts, m.qty, c);
    else if (m.kind === "produce") add(k.produced, m.qty, c);
    else if (m.kind === "consume") add(k.consumed, -m.qty, -c);
    else if (m.kind === "issue") add(k.issues, -m.qty, -c);
    else if (m.kind === "return_out") add(k.returnsOut, -m.qty, -c);
    else if (m.kind === "return_in") add(k.returnsIn, m.qty, c);
    else if (m.kind === "adjust_in") add(k.adjustments, m.qty, c);
    else if (m.kind === "adjust_out") add(k.adjustments, -m.qty, -c);
    else if (m.kind === "transfer") add(k.transfers, 0n, 0n);
  }
  const lines = Object.entries(k);
  const qty = open.qty + lines.reduce((t, [, x]) => t + x[0]!, 0n), val = open.value + lines.reduce((t, [, x]) => t + x[1]!, 0n);
  return {
    itemId, from, to, opening: { qty: open.qty, value: open.value }, movements: Object.fromEntries(lines.map(([n, x]) => [n, { qty: x[0]!, value: x[1]! }])),
    closing: { qty: close.qty, value: close.value }, ties: qty === close.qty && val === close.value,
  };
}

/** "12.5" (in `factor` base units per unit) as thousandths of the base unit. */
export function toMilli(qty: string, factor = "1") {
  const p = (s: string) => { const m = /^(\d+)(?:\.(\d{1,3}))?$/.exec(s.trim()); if (!m) throw new Error(`not a quantity: ${s}`); return BigInt(m[1]!) * MILLI + BigInt((m[2] ?? "").padEnd(3, "0")); };
  return (p(qty) * p(factor)) / MILLI;
}
export const fromMilli = (q: bigint) => { const neg = q < 0n, a = neg ? -q : q, f = (a % MILLI).toString().padStart(3, "0").replace(/0+$/, ""); return `${neg ? "-" : ""}${a / MILLI}${f ? `.${f}` : ""}`; };
