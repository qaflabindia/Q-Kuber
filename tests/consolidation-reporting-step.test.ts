import { describe, expect, it } from "vitest";
import { buildReportingConsolidationStep } from "@kuber/consolidation";

describe("reporting-only consolidation steps", () => {
  it("keeps entity ownership, aggregates inputs and applies a penultimate-level adjustment", () => {
    const step = buildReportingConsolidationStep({
      stepId: "step:penultimate:2026-09-30",
      groupId: "penultimate-group",
      periodEnd: "2026-09-30",
      inputs: [
        { kind: "entity", sourceId: "entity-a", snapshotId: "a-close-v1", snapshotHash: "hash-a", periodEnd: "2026-09-30", balances: [{ accountId: "BS.cash", amountPaise: "10000" }, { accountId: "PL.revenue", amountPaise: "-5000" }] },
        { kind: "entity", sourceId: "entity-b", snapshotId: "b-close-v3", snapshotHash: "hash-b", periodEnd: "2026-09-30", balances: [{ accountId: "BS.cash", amountPaise: "2500" }, { accountId: "PL.revenue", amountPaise: "-1200" }] },
      ],
      adjustments: [{ adjustmentId: "adj:reclass-1", kind: "adjustment", accountId: "PL.revenue", amountPaise: "200", reason: "Group presentation reclassification", preparedBy: "controller:group" }],
    });

    expect(step.postingPolicy).toBe("reporting_only");
    expect(step.sourceOwnershipPreserved).toBe(true);
    expect(step.output).toEqual([
      { accountId: "BS.cash", amountPaise: "12500" },
      { accountId: "PL.revenue", amountPaise: "-6000" },
    ]);
    expect(step.inputs.map((x) => x.sourceId)).toEqual(["entity-a", "entity-b"]);
    expect(step.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("composes a lower-level group step without re-owning the source entities", () => {
    const child = buildReportingConsolidationStep({
      stepId: "step:child:2026-09-30", groupId: "child-group", periodEnd: "2026-09-30",
      inputs: [{ kind: "entity", sourceId: "entity-a", snapshotId: "a-v1", snapshotHash: "a", periodEnd: "2026-09-30", balances: [{ accountId: "BS.cash", amountPaise: "100" }] }],
    });
    const parent = buildReportingConsolidationStep({
      stepId: "step:parent:2026-09-30", groupId: "parent-group", parentGroupId: "ultimate-group", periodEnd: "2026-09-30",
      inputs: [{ kind: "group", sourceId: child.groupId, snapshotId: child.stepId, snapshotHash: child.contentHash, periodEnd: child.periodEnd, balances: child.output }],
      adjustments: [{ adjustmentId: "corr:1", kind: "correction", accountId: "BS.cash", amountPaise: "-10", reason: "Parent reporting correction", preparedBy: "controller:parent", supersedesAdjustmentId: "adj:old" }],
    });
    expect(parent.output).toEqual([{ accountId: "BS.cash", amountPaise: "90" }]);
    expect(parent.inputs[0]).toMatchObject({ kind: "group", sourceId: "child-group", snapshotHash: child.contentHash });
  });

  it("rejects duplicate snapshots and mixed periods", () => {
    const base = { kind: "entity" as const, sourceId: "e", snapshotId: "s", snapshotHash: "h", periodEnd: "2026-09-30", balances: [] };
    expect(() => buildReportingConsolidationStep({ stepId: "x", groupId: "g", periodEnd: "2026-09-30", inputs: [base, base] })).toThrow(/duplicate source snapshot/);
    expect(() => buildReportingConsolidationStep({ stepId: "x", groupId: "g", periodEnd: "2026-09-30", inputs: [{ ...base, periodEnd: "2026-09-29" }] })).toThrow(/expected 2026-09-30/);
  });
});
