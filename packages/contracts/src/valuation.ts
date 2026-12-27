/**
 * AVM-001 Valuation & Risk: mandate, evidence, frozen inputs, deterministic results, review and approval.
 * A result is an estimate under a stated basis and framework; only an approved run with matching hashes is releasable.
 * Browser-safe: no Node imports.
 */
import { z } from "zod";
import { isIsoDate } from "./dates.ts";

const Day = z.string().refine(isIsoDate, "use a real YYYY-MM-DD date");
const Id = z.string().min(1).max(200).regex(/^[A-Za-z0-9_.:@+\-]+$/);
const Hash = z.string().regex(/^[a-f0-9]{64}$/);
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Text = z.string().trim().min(3).max(2000);
export const ValuationMethod = z.enum(["dcf", "comparables", "simulation"]);
export type ValuationMethod = z.infer<typeof ValuationMethod>;
export const ValuationMandate = z.strictObject({
  subjectCompany: z.string().trim().min(2).max(200),
  subjectEntityRef: Id,
  purpose: z.enum(["investment_decision", "financial_reporting", "illustrative"]),
  basis: z.enum(["investment_value", "market_value", "fair_value"]),
  accountingBasis: z.enum(["US_GAAP", "IFRS", "IND_AS", "AS_ICAI", "UK_GAAP", "not_applicable"]),
  unitOfAccount: z.enum(["operating_enterprise", "total_equity", "security"]),
  securityRef: Id.nullable(),
  valuationDate: Day,
  informationCutoff: Day,
  currency: Currency,
  intendedUse: Text,
}).superRefine((m, c) => {
  if (m.unitOfAccount === "security" && !m.securityRef) c.addIssue({ code: "custom", path: ["securityRef"], message: "Identify the exact security being valued." });
  if (m.unitOfAccount !== "security" && m.securityRef) c.addIssue({ code: "custom", path: ["securityRef"], message: "A security reference requires a security unit of account." });
  if (m.purpose === "investment_decision" && m.informationCutoff > m.valuationDate) c.addIssue({ code: "custom", path: ["informationCutoff"], message: "A historical investment decision cannot use later information." });
  if ((m.purpose === "financial_reporting" || m.basis === "fair_value") && m.accountingBasis === "not_applicable") c.addIssue({ code: "custom", path: ["accountingBasis"], message: "Identify the applicable accounting framework." });
  if (m.purpose === "financial_reporting" && m.basis !== "fair_value") c.addIssue({ code: "custom", path: ["basis"], message: "Financial reporting measurements use fair value (IFRS 13, Ind AS 113, ASC 820, FRS 102 section 2A); investment or market value is not a reporting basis." });
});
export type ValuationMandate = z.infer<typeof ValuationMandate>;
export const CreateValuationEngagement = z.strictObject({ engagementId: z.uuid(), mandate: ValuationMandate });

/** This is a declared reference, not an uploaded/verified document. Review is a separate future gate. */
export const ValuationSourceInput = z.strictObject({
  sourceId: z.uuid(), title: z.string().trim().min(2).max(200),
  documentRef: z.string().trim().min(1).max(1000), sourceSpan: Text,
  declaredSha256: Hash,
  evidenceClass: z.enum(["F1", "F2", "F3", "F4", "D1", "A1", "S1", "X1"]),
  effectiveDate: Day, publishedAt: Day, availableAsOf: Day,
}).refine((s) => s.publishedAt <= s.availableAsOf, { path: ["availableAsOf"], message: "Availability cannot precede publication." });
export type ValuationSourceInput = z.infer<typeof ValuationSourceInput>;
export const ValuationAssumption = z.strictObject({
  key: Id, value: z.string().regex(/^-?\d{1,24}(\.\d{1,12})?$/),
  unit: z.enum(["currency_units", "ratio", "count", "days"]), currency: Currency.nullable(),
  evidenceClass: z.enum(["D1", "A1", "S1"]), sourceId: z.uuid().nullable(), rationale: Text,
}).refine((a) => (a.unit === "currency_units") === (a.currency !== null), { path: ["currency"], message: "Currency is required only for monetary assumptions; amounts are in whole currency units, not minor units." });
export const PrepareValuationRun = z.strictObject({
  runId: z.uuid(), method: ValuationMethod,
  sourceIds: z.array(z.uuid()).min(1).max(100),
  assumptions: z.array(ValuationAssumption).min(1).max(200),
  scenarioVersion: Id, seed: z.number().int().min(0).max(4294967295).nullable(),
}).superRefine((r, c) => {
  if (new Set(r.sourceIds).size !== r.sourceIds.length) c.addIssue({ code: "custom", path: ["sourceIds"], message: "Source IDs must be unique." });
  if (new Set(r.assumptions.map((a) => a.key)).size !== r.assumptions.length) c.addIssue({ code: "custom", path: ["assumptions"], message: "Assumption keys must be unique." });
  if (r.method === "simulation" && r.seed === null) c.addIssue({ code: "custom", path: ["seed"], message: "Simulation inputs require an explicit seed." });
});
export type PrepareValuationRun = z.infer<typeof PrepareValuationRun>;
export const ValuationRunManifest = z.strictObject({
  schemaVersion: z.literal(1), mandate: ValuationMandate, mandateHash: Hash,
  sourcePackHash: Hash, sourceIds: z.array(z.uuid()), assumptions: z.array(ValuationAssumption),
  method: ValuationMethod, modelVersion: Id, scenarioVersion: Id, seed: z.number().int().nullable(),
});
export type ValuationRunManifest = z.infer<typeof ValuationRunManifest>;
const Recorded = { bookId: Id, createdAt: z.iso.datetime(), createdBy: Id };
export const ValuationEngagementRecord = z.strictObject({ ...Recorded, engagementId: z.uuid(), mandate: ValuationMandate, mandateHash: Hash, status: z.literal("SCOPED") });
export type ValuationEngagementRecord = z.infer<typeof ValuationEngagementRecord>;
export const ValuationSourceRecord = z.strictObject({ ...Recorded, engagementId: z.uuid(), source: ValuationSourceInput, verification: z.literal("UNVERIFIED") });
export type ValuationSourceRecord = z.infer<typeof ValuationSourceRecord>;
export const ValuationRunRecord = z.strictObject({ ...Recorded, engagementId: z.uuid(), runId: z.uuid(), manifest: ValuationRunManifest, inputHash: Hash, status: z.literal("PREPARED") });
export type ValuationRunRecord = z.infer<typeof ValuationRunRecord>;
// ------------------------------------------------------------------ verification, results, review, approval
/** Output amounts: currency units with two decimals, rounded half away from zero. */
const Amount = z.string().regex(/^-?\d{1,18}\.\d{2}$/);
const Ratio = z.string().regex(/^-?\d{1,9}\.\d{1,10}$/);
/** A second person checked the referenced document against its declared hash. A mismatch rejects the source. */
export const VerifyValuationSource = z.strictObject({ observedSha256: Hash, note: Text });
export const ValuationSourceVerification = z.strictObject({
  ...Recorded, engagementId: z.uuid(), sourceId: z.uuid(), outcome: z.enum(["VERIFIED", "REJECTED"]),
  declaredSha256: Hash, observedSha256: Hash, note: Text,
});
export type ValuationSourceVerification = z.infer<typeof ValuationSourceVerification>;
export const DcfPeriod = z.strictObject({ period: z.number().int().min(1), cashFlow: Amount, discountRate: Ratio, discountFactor: Ratio, presentValue: Amount });
export const SensitivityCell = z.strictObject({ discountShift: Ratio, secondShift: Ratio, equityValue: Amount.nullable() });
export const ValuationDetails = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("dcf"), periods: z.array(DcfPeriod), terminalMethod: z.enum(["gordon_growth", "exit_multiple"]),
    terminalValue: Amount, presentValueOfTerminal: Amount, terminalShare: Ratio, midYear: z.boolean(),
    sensitivity: z.array(SensitivityCell), sensitivityAxis: z.enum(["terminal_growth", "exit_multiple"]) }),
  z.strictObject({ method: z.literal("comparables"), peers: z.array(z.strictObject({ id: Id, multiple: Ratio })),
    lowerQuartile: Ratio, median: Ratio, upperQuartile: Ratio, subjectMetric: Amount, multipleBasis: z.enum(["enterprise", "equity"]),
    controlPremium: Ratio, discountForLackOfMarketability: Ratio }),
  z.strictObject({ method: z.literal("simulation"), iterations: z.number().int().positive(), rejectedDraws: z.number().int().min(0),
    deterministicEquityValue: Amount, mean: Amount, standardDeviation: Amount, p5: Amount, p50: Amount, p95: Amount }),
]);
export type ValuationDetails = z.infer<typeof ValuationDetails>;
export const FairValueDisclosure = z.strictObject({ reference: z.string().min(1).max(200), requirement: z.string().min(1).max(500), status: z.enum(["provided", "preparer_action"]) });
export const FairValueAssessment = z.strictObject({
  framework: z.enum(["US_GAAP", "IFRS", "IND_AS", "AS_ICAI", "UK_GAAP"]), standard: z.string().min(1).max(200),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(), hierarchyCategory: z.string().min(1).max(300),
  technique: z.string().min(1).max(300), observableInputs: z.array(Id), unobservableInputs: z.array(Id),
  disclosures: z.array(FairValueDisclosure), blockers: z.array(z.string().min(1).max(500)),
});
export type FairValueAssessment = z.infer<typeof FairValueAssessment>;
export const ValuationResult = z.strictObject({
  method: ValuationMethod, currency: Currency, enterpriseValue: Amount.nullable(), equityValue: Amount, perUnit: Amount.nullable(),
  range: z.strictObject({ low: Amount, high: Amount, basis: z.string().min(1).max(200) }),
  details: ValuationDetails, fairValue: FairValueAssessment.nullable(), warnings: z.array(z.string().min(1).max(500)),
});
export type ValuationResult = z.infer<typeof ValuationResult>;
export const ValuationRunExecution = z.strictObject({
  ...Recorded, engagementId: z.uuid(), runId: z.uuid(), inputHash: Hash, modelVersion: Id, engineVersion: Id,
  result: ValuationResult, resultHash: Hash,
});
export type ValuationRunExecution = z.infer<typeof ValuationRunExecution>;
export const ReviewValuationRun = z.strictObject({ reviewId: z.uuid(), resultHash: Hash, outcome: z.enum(["accepted", "challenged"]), comments: Text });
export const ValuationRunReview = z.strictObject({
  ...Recorded, engagementId: z.uuid(), runId: z.uuid(), reviewId: z.uuid(), inputHash: Hash, resultHash: Hash,
  outcome: z.enum(["accepted", "challenged"]), comments: Text,
});
export type ValuationRunReview = z.infer<typeof ValuationRunReview>;
export const ApproveValuationRun = z.strictObject({ resultHash: Hash, reportHash: Hash, statement: Text });
export const ValuationRunApproval = z.strictObject({
  ...Recorded, engagementId: z.uuid(), runId: z.uuid(), inputHash: Hash, resultHash: Hash, reportHash: Hash,
  reviewId: z.uuid(), supersedes: z.uuid().nullable(), statement: Text,
});
export type ValuationRunApproval = z.infer<typeof ValuationRunApproval>;
export const VALUATION = {
  ValuationEngagementCreated: ValuationEngagementRecord,
  ValuationSourceRegistered: ValuationSourceRecord,
  ValuationRunPrepared: ValuationRunRecord,
  ValuationSourceVerified: ValuationSourceVerification,
  ValuationRunExecuted: ValuationRunExecution,
  ValuationRunReviewed: ValuationRunReview,
  ValuationRunApproved: ValuationRunApproval,
} as const;
export type ValuationRunState = "PREPARED" | "EXECUTED" | "CHALLENGED" | "ACCEPTED" | "APPROVED" | "SUPERSEDED";
export interface ValuationRunView extends ValuationRunRecord {
  state: ValuationRunState;
  execution: ValuationRunExecution | null;
  reviews: ValuationRunReview[];
  approval: ValuationRunApproval | null;
}
export interface ValuationSourceView extends ValuationSourceRecord {
  state: "UNVERIFIED" | "VERIFIED" | "REJECTED";
  verifications: ValuationSourceVerification[];
}
export interface ValuationDetail {
  engagement: ValuationEngagementRecord;
  sources: ValuationSourceView[];
  runs: ValuationRunView[];
  approvedRunId: string | null;
}
export interface ValuationModelCapability {
  method: ValuationMethod; version: string; status: "available"; executable: true;
  requiredInputs: string[]; optionalInputs: string[];
}
/** A reproducible report: every field derives from recorded events; reportHash binds the content before approval. */
export interface ValuationReport {
  reportVersion: 1;
  engagement: ValuationEngagementRecord;
  sources: ValuationSourceView[];
  run: ValuationRunRecord;
  execution: ValuationRunExecution;
  reviews: ValuationRunReview[];
  reportHash: string;
  approval: ValuationRunApproval | null;
  integrity: "approved" | "unapproved" | "approval_mismatch";
}
