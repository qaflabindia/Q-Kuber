/**
 * Reporting-only consolidation steps.
 *
 * A step is a read model over immutable, certified source snapshots.  It is
 * deliberately not a ledger posting: source journals remain owned by their
 * original entity and a group-level adjustment changes only this reporting
 * result.  A later group can consume a lower-level group's step in exactly the
 * same way it consumes an entity snapshot, which makes penultimate/group
 * reporting composable without pretending that the group owns the source books.
 */
import { canonical, sha256 } from "@kuber/contracts";

export type ReportingSourceKind = "entity" | "group";
export type ReportingAdjustmentKind = "adjustment" | "correction";

export interface ReportingBalance {
  accountId: string;
  /** Debit-positive amount in the smallest currency unit. */
  amountPaise: string;
}

export interface ReportingSourceSnapshot {
  kind: ReportingSourceKind;
  /** Entity id for an entity source, or child group id for a group source. */
  sourceId: string;
  snapshotId: string;
  snapshotHash: string;
  periodEnd: string;
  balances: ReportingBalance[];
}

export interface ReportingAdjustment {
  adjustmentId: string;
  kind: ReportingAdjustmentKind;
  accountId: string;
  /** Signed amount in the smallest currency unit; never written to a source GL. */
  amountPaise: string;
  reason: string;
  preparedBy: string;
  /** Optional immutable link when this line corrects an earlier reporting line. */
  supersedesAdjustmentId?: string;
}

export interface ReportingConsolidationStep {
  stepId: string;
  /** The reporting group represented by this step; not a source-book owner. */
  groupId: string;
  /** Optional parent/penultimate group that may consume this step later. */
  parentGroupId?: string;
  periodEnd: string;
  inputs: ReportingSourceSnapshot[];
  adjustments: ReportingAdjustment[];
  output: ReportingBalance[];
  /** Explicit guardrail for callers and audit/read-model consumers. */
  postingPolicy: "reporting_only";
  sourceOwnershipPreserved: true;
  contentHash: string;
}

export interface BuildReportingStepInput {
  stepId: string;
  groupId: string;
  parentGroupId?: string;
  periodEnd: string;
  inputs: ReportingSourceSnapshot[];
  adjustments?: ReportingAdjustment[];
}

const required = (value: string, label: string) => {
  if (!value.trim()) throw new Error(`${label} is required`);
  return value;
};

const amount = (value: string, label: string): bigint => {
  required(value, label);
  try { return BigInt(value); } catch { throw new Error(`${label} must be an integer amount in the smallest currency unit`); }
};

const keyOf = (kind: ReportingSourceKind, sourceId: string, snapshotId: string) => `${kind}:${sourceId}:${snapshotId}`;

const normaliseBalances = (rows: ReportingBalance[], owner: string): ReportingBalance[] => {
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    required(row.accountId, `${owner} accountId`);
    const value = amount(row.amountPaise, `${owner} ${row.accountId}`);
    totals.set(row.accountId, (totals.get(row.accountId) ?? 0n) + value);
  }
  return [...totals]
    .filter(([, value]) => value !== 0n)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([accountId, value]) => ({ accountId, amountPaise: value.toString() }));
};

/**
 * Build a deterministic, report-only consolidation step.
 *
 * This function has no side effects.  It rejects duplicate source snapshots,
 * mixed period ends and duplicate adjustment ids so a caller cannot silently
 * double-count a child entity or child group.  Group inputs are valid nested
 * steps; their `snapshotHash` is retained in the lineage and participates in
 * the output hash.
 */
export function buildReportingConsolidationStep(input: BuildReportingStepInput): ReportingConsolidationStep {
  required(input.stepId, "stepId");
  required(input.groupId, "groupId");
  required(input.periodEnd, "periodEnd");
  if (!input.inputs.length) throw new Error("at least one entity or group snapshot is required");

  const seenSources = new Set<string>();
  const sources = input.inputs.map((source, index) => {
    required(source.sourceId, `inputs[${index}].sourceId`);
    required(source.snapshotId, `inputs[${index}].snapshotId`);
    required(source.snapshotHash, `inputs[${index}].snapshotHash`);
    if (source.periodEnd !== input.periodEnd) throw new Error(`inputs[${index}] has period end ${source.periodEnd}; expected ${input.periodEnd}`);
    const sourceKey = keyOf(source.kind, source.sourceId, source.snapshotId);
    if (seenSources.has(sourceKey)) throw new Error(`duplicate source snapshot ${sourceKey}`);
    seenSources.add(sourceKey);
    return { ...source, balances: normaliseBalances(source.balances, `inputs[${index}]`) };
  }).sort((a, b) => keyOf(a.kind, a.sourceId, a.snapshotId).localeCompare(keyOf(b.kind, b.sourceId, b.snapshotId)));

  const seenAdjustments = new Set<string>();
  const adjustments = (input.adjustments ?? []).map((adjustment, index) => {
    required(adjustment.adjustmentId, `adjustments[${index}].adjustmentId`);
    required(adjustment.accountId, `adjustments[${index}].accountId`);
    required(adjustment.reason, `adjustments[${index}].reason`);
    required(adjustment.preparedBy, `adjustments[${index}].preparedBy`);
    if (seenAdjustments.has(adjustment.adjustmentId)) throw new Error(`duplicate adjustment ${adjustment.adjustmentId}`);
    seenAdjustments.add(adjustment.adjustmentId);
    amount(adjustment.amountPaise, `adjustments[${index}].amountPaise`);
    return { ...adjustment };
  }).sort((a, b) => a.adjustmentId.localeCompare(b.adjustmentId));

  const totals = new Map<string, bigint>();
  const add = (row: ReportingBalance) => totals.set(row.accountId, (totals.get(row.accountId) ?? 0n) + BigInt(row.amountPaise));
  for (const source of sources) for (const row of source.balances) add(row);
  for (const adjustment of adjustments) add({ accountId: adjustment.accountId, amountPaise: adjustment.amountPaise });
  const output = normaliseBalances([...totals].map(([accountId, value]) => ({ accountId, amountPaise: value.toString() })), "output");

  const hashInput = {
    stepId: input.stepId,
    groupId: input.groupId,
    parentGroupId: input.parentGroupId ?? null,
    periodEnd: input.periodEnd,
    inputs: sources,
    adjustments,
    output,
    postingPolicy: "reporting_only",
    sourceOwnershipPreserved: true,
  };
  return { ...input, parentGroupId: input.parentGroupId, inputs: sources, adjustments, output,
    postingPolicy: "reporting_only", sourceOwnershipPreserved: true, contentHash: sha256(canonical(hashInput)) };
}

