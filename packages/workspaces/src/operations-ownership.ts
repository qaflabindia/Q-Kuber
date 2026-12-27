export const OPERATIONAL_RESPONSIBILITIES = ["migration", "backup", "key-recovery", "incident"] as const;
export type OperationalResponsibility = (typeof OPERATIONAL_RESPONSIBILITIES)[number];

export interface WorkspaceOperationalOwnership {
  ownershipId: string;
  workspaceId: string;
  responsibility: OperationalResponsibility;
  ownerId: string;
  teamId: string;
  escalationPolicyRef: string;
  runbookRef: string;
  activeFrom: string;
  activeUntil?: string;
  acknowledgedAt: string;
}

export interface OperationalOwnershipCatalog {
  find(input: { workspaceId: string; responsibility: OperationalResponsibility }): Promise<WorkspaceOperationalOwnership | null>;
  save(record: WorkspaceOperationalOwnership): Promise<void>;
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function token(value: string, field: string): void { if (!TOKEN.test(value)) throw new Error(`${field} must be an opaque operational identifier`); }
function time(value: string, field: string): number { if (!ISO.test(value) || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be ISO-8601 UTC`); return Date.parse(value); }

export function validateOperationalOwnership(record: WorkspaceOperationalOwnership): void {
  token(record.ownershipId, "ownershipId"); token(record.workspaceId, "workspaceId"); token(record.ownerId, "ownerId"); token(record.teamId, "teamId");
  token(record.escalationPolicyRef, "escalationPolicyRef"); token(record.runbookRef, "runbookRef");
  if (!OPERATIONAL_RESPONSIBILITIES.includes(record.responsibility)) throw new Error("unsupported operational responsibility");
  const from = time(record.activeFrom, "activeFrom"); const acknowledged = time(record.acknowledgedAt, "acknowledgedAt");
  if (acknowledged < from) throw new Error("ownership acknowledgement precedes activation");
  if (record.activeUntil !== undefined && time(record.activeUntil, "activeUntil") <= from) throw new Error("ownership active window is invalid");
}

/** Requires a currently acknowledged owner before an operational action proceeds. */
export class OperationalOwnershipGate {
  constructor(private readonly catalog: OperationalOwnershipCatalog) {}
  async require(input: { workspaceId: string; responsibility: OperationalResponsibility; now: string }): Promise<WorkspaceOperationalOwnership> {
    token(input.workspaceId, "workspaceId"); time(input.now, "now");
    const record = await this.catalog.find({ workspaceId: input.workspaceId, responsibility: input.responsibility });
    if (!record) throw new Error(`no operational owner for ${input.workspaceId}:${input.responsibility}`);
    validateOperationalOwnership(record);
    const now = Date.parse(input.now);
    if (now < Date.parse(record.activeFrom) || (record.activeUntil && now >= Date.parse(record.activeUntil))) throw new Error(`operational owner is outside the active window for ${input.workspaceId}:${input.responsibility}`);
    return { ...record };
  }
}

export class InMemoryOperationalOwnershipCatalog implements OperationalOwnershipCatalog {
  private readonly records = new Map<string, WorkspaceOperationalOwnership>();
  async find(input: { workspaceId: string; responsibility: OperationalResponsibility }): Promise<WorkspaceOperationalOwnership | null> { const record = this.records.get(`${input.workspaceId}:${input.responsibility}`); return record ? { ...record } : null; }
  async save(record: WorkspaceOperationalOwnership): Promise<void> { validateOperationalOwnership(record); this.records.set(`${record.workspaceId}:${record.responsibility}`, { ...record }); }
}
