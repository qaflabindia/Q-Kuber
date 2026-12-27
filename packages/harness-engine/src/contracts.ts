export type State = "requested" | "authorized" | "candidate_ready" | "validated" | "merged" | "packaged" | "canary" | "active" | "suspended" | "rolled_back" | "cancelled" | "failed";
export class EngineError extends Error {
  code: string;
  constructor(code: string, message = code) { super(message); this.code = code; }
}
const next: Record<string, [string, State]> = {
  requested: ["authorize", "authorized"], authorized: ["candidate_built", "candidate_ready"],
  candidate_ready: ["checks_passed", "validated"], validated: ["merge_verified", "merged"],
  merged: ["artifact_verified", "packaged"], packaged: ["canary_started", "canary"], canary: ["canary_passed", "active"],
};
export function advanceChange(i: { state: string; event: string; prior_verified?: boolean }): { state: State } {
  if (next[i.state]?.[0] === i.event) return { state: next[i.state]![1] };
  if (i.event === "cancel" && Object.hasOwn(next, i.state)) return { state: "cancelled" };
  if (i.state === "active" && i.event === "suspend") return { state: "suspended" };
  if (i.state === "suspended" && i.event === "restore_previous") {
    if (i.prior_verified !== true) throw new EngineError("NO_PRIOR_RELEASE");
    return { state: "rolled_back" };
  }
  throw new EngineError("INVALID_TRANSITION", `${i.state} cannot apply ${i.event}`);
}
export interface Check { id: string; tree: string; outcome: "passed" | "failed" | "skipped" }
export function eligibleRelease(i: { tree: string; required: string[]; checks: Check[] }): { eligible: boolean } {
  if (!i.tree || !i.required.length || new Set(i.required).size !== i.required.length) throw new EngineError("INVALID_INPUT", "required checks must be nonempty and unique");
  return { eligible: i.required.every((id) => {
    const matches = i.checks.filter((c) => c.id === id);
    return matches.length === 1 && matches[0]!.tree === i.tree && matches[0]!.outcome === "passed";
  }) };
}
