/**
 * Angle embedding: one value becomes a rotation RY(theta) on one qubit. Scales are fixed and versioned, never computed
 * from the batch, so the same record gets the same angle on every day.
 */
export interface Scale { readonly lo: number; readonly hi: number; readonly read: (v: number) => number }
const same = (v: number) => v;
export const SCALES = {
  "amount-log.v1": { lo: 4, hi: 11, read: (paise: number) => Math.log10(Math.max(Math.abs(paise), 1)) },
  "days-overdue.v1": { lo: -30, hi: 180, read: same },
  "itc-age.v1": { lo: 0, hi: 180, read: same },
  "probability.v1": { lo: 0, hi: 10_000, read: same },
  "flag.v1": { lo: 0, hi: 1, read: same },
} as const satisfies Record<string, Scale>;
export type ScaleId = keyof typeof SCALES;

/** theta = pi * clip((v - lo) / (hi - lo), 0, 1), to 12 decimals so it prints the same everywhere. */
export function angle(value: number, scaleId: ScaleId): number {
  if (!Number.isFinite(value)) throw new RangeError(`not a number: ${value}`);
  const s = SCALES[scaleId];
  const unit = Math.min(1, Math.max(0, (s.read(value) - s.lo) / (s.hi - s.lo)));
  return Math.min(Math.PI, Number((Math.PI * unit).toFixed(12)));
}

export interface RawFeature { name: string; value: number | null; scaleId: ScaleId }
export interface Angle { name: string; raw: number | null; scaleId: ScaleId; theta: number }
/**
 * Every value gets two entries: itself and a `_missing` flag, so a record has the same width whether or not the value is
 * known, and an unknown value is never read as zero.
 */
export function embed(features: readonly RawFeature[]): Angle[] {
  return features.flatMap((f) => [
    { name: f.name, raw: f.value, scaleId: f.scaleId, theta: f.value === null ? 0 : angle(f.value, f.scaleId) },
    { name: `${f.name}_missing`, raw: f.value === null ? 1 : 0, scaleId: "flag.v1" as const, theta: angle(f.value === null ? 1 : 0, "flag.v1") },
  ]);
}

/**
 * The fidelity kernel of product-state RY embeddings: the product of cos^2((a-b)/2). A quantum computer adds nothing to
 * this; it is the classical twin any entangling embedding has to differ from.
 */
export function productKernel(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) throw new RangeError("records must have the same width");
  return a.reduce((k, x, i) => k * Math.cos((x - b[i]!) / 2) ** 2, 1);
}
