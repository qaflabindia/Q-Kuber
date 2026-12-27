/**
 * Legacy migration (FIN-MIG-01..03, design 16.7): Tally, Zoho Books and CSV sources; inventory,
 * mapping and provenance; rehearsal, delta import and parallel-run comparison; signed go-live;
 * pre-cutover rollback and the post-cutover recovery procedure. See service.ts.
 */
export * from "./types.ts";
export { parseXml, decodeEntities, XmlError, XML_LIMITS, type XmlElement } from "./xml.ts";
export { parseTallyStream, bytesSource, STREAM_LIMITS, type StreamLimits, type ByteSource } from "./tally-stream.ts";
export { Uploads, PART_SIZE } from "./uploads.ts";
export { Dropbox, scanHead, DROP_QUIET_MS, type DropResult } from "./dropbox.ts";
export type { ConnectorStatus, ConnectorView } from "./connectors.ts";
export { Connectors, connectorSigningString, CONNECTOR_SKEW_MS } from "./connectors.ts";
export { reconcileTally } from "./history.ts";
export { voucherTypeClass, voucherBaseType, parseTally, tallyQuantity, parseZoho, parseGenericCsv, parseSource, mergeExtracts, kindsOf, decodeUpload, strictPaise, strictDate, zohoKind, CSV_TEMPLATE_HEADER, MAX_FILE_CHARS, MAX_RECORDS } from "./adapters.ts";
export { suggestMappings, similarity, isSuspenseAccount, newAccountId, type Suggestion, type NewAccountSpec } from "./mapping.ts";
export { buildPlan, cutoffBalances, cutoffOpenItems, bookBalances, partyIdFor, type LoadPlan, type StockParity, type TaxReadiness, type MappingRow, type Problem } from "./plan.ts";
export * from "./migrations.ts";
export { Migration, excludedByReason, numbering, RECOVERY_PROCEDURE, REHEARSAL_POLICY, EXPLANATION_CATEGORIES, type MigrationDeps, type PartyPort, type StockPort, type StockOpening, type StockDelta, type StockDeltaResult, type CoverageSource, type BankCoverageSource, type ProjectRow, type LoadRow } from "./service.ts";
