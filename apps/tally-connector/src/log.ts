/**
 * Logs carry codes and counts, never names, amounts or file content: a log line is typed so that a string can only be one of a
 * known set of codes. The company is identified by a short hash, never its name.
 */
import { createHash } from "node:crypto";

export type Code = "start" | "tally_unreachable" | "company_not_loaded" | "masters_sent" | "month_sent" | "month_unchanged" | "changed_during_sync" | "resumed" | "network_retry"
  | "revoked" | "update_none" | "update_staged" | "update_refused" | "rolled_back" | "clock" | "done" | "paired" | "waiting_off_hours" | "failed";
export type Fields = Record<string, number | boolean | null | Code>;
export interface Logger { (code: Code, fields?: Fields): void }

export const shortId = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
export const consoleLogger: Logger = (code, fields) => console.log(JSON.stringify({ t: new Date().toISOString(), code, ...fields }));
