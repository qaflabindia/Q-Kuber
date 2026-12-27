/**
 * One sync pass for the company chosen for this project: masters, then vouchers month by month from the start date, one request at a
 * time, each file sent only if its content differs from what was last sent. The recent months are read again every time (late entries
 * in Tally land in old months); Kuber's import is idempotent by voucher GUID. If Tally's change counter moved while the pass ran, the pass
 * is repeated (up to 3 times) so a half-moving read is never recorded as done. State is saved after every file, so a stopped or
 * crashed sync resumes where it was.
 */
import { createHash } from "node:crypto";
import type { Config, Files, State } from "./config.ts";
import type { Kuber } from "./kuber.ts";
import { ClockError, RevokedError } from "./kuber.ts";
import type { Logger } from "./log.ts";
import { CompanyNotLoadedError, TallyUnreachableError, looseText, type Tally } from "./tally.ts";

export const monthOf = (iso: string) => iso.slice(0, 7);
export const monthRange = (m: string) => {
  const [y, mo] = m.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${m}-01`, to: `${m}-${String(last).padStart(2, "0")}` };
};
const nextMonth = (m: string) => { const [y, mo] = m.split("-").map(Number) as [number, number]; return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`; };
const prevMonth = (m: string, n: number) => { let r = m; for (let i = 0; i < n; i++) { const [y, mo] = r.split("-").map(Number) as [number, number]; r = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`; } return r; };
export const months = (from: string, to: string) => { const out: string[] = []; for (let m = from; m <= to; m = nextMonth(m)) out.push(m); return out; };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export type Outcome = "done" | "tally_unreachable" | "company_not_loaded" | "revoked" | "clock" | "network" | "waiting_off_hours" | "not_configured";
export interface Deps { /** For support runs: sees the real error behind a failed pass (never logged by default). */ onError?: (e: unknown) => void; cfg: Config; files: Files; tally: Tally; kuber: Kuber; log: Logger; today: () => string; version?: string }

/** Is this local time inside the configured off-hours window? Outside it a scheduled run waits. */
export const inOffHours = (w: Config["offHours"], hour: number) => !w || (w.from <= w.to ? hour >= w.from && hour < w.to : hour >= w.from || hour < w.to);

export async function syncOnce(d: Deps, o: { now?: boolean; hour?: number } = {}): Promise<Outcome> {
  const { cfg, files, tally, kuber, log } = d;
  const st: State = await files.state();
  if (!cfg.company) return "not_configured";
  if (st.revoked) return "revoked";
  if (!o.now && !inOffHours(cfg.offHours, o.hour ?? new Date().getHours())) { log("waiting_off_hours"); return "waiting_off_hours"; }
  const company = cfg.company.name, version = d.version ?? "0.1.0";
  const fail = async (outcome: Outcome, error: string): Promise<Outcome> => {
    st.lastError = error; await files.saveState(st);
    if (outcome !== "revoked") await kuber.report({ state: "error", error, lastAlterId: st.maxAlterId, filesSent: st.filesSent, connectorVersion: version }).catch(() => undefined);
    return outcome;
  };
  try {
    log("start");
    await kuber.report({ state: "syncing", lastAlterId: st.maxAlterId, filesSent: st.filesSent, connectorVersion: version });
    for (let pass = 1; pass <= 3; pass++) {
      const before = await tally.alterId(company);
      const purpose = () => (st.initialDone ? "delta" : "source") as "source" | "delta";
      const send = async (key: string, bytes: Buffer, name: string, asOf?: string) => {
        const h = sha(bytes);
        if (st.sent[key] === h) { log("month_unchanged"); return false; }
        await kuber.upload(bytes, { name, purpose: purpose(), ...(asOf ? { asOf } : {}) }, h, st.pending, () => files.saveState(st), log);
        st.sent[key] = h; st.filesSent += 1; await files.saveState(st);
        return true;
      };
      const today = d.today(), first = monthOf(cfg.company.from), current = monthOf(today);
      // Masters every pass.
      const masters = await tally.masters(company);
      if (await send("masters", masters, `masters-${today}.xml`)) log("masters_sent", { bytes: masters.length });
      // Months not yet sent, plus the recent ones again.
      const sentMonths = Object.keys(st.sent).filter((k) => k !== "masters").sort();
      const resume = sentMonths.length ? prevMonth(sentMonths[sentMonths.length - 1]!, cfg.rereadMonths) : first;
      for (const m of months(resume < first ? first : resume, current)) {
        const { from, to } = monthRange(m);
        const day = await tally.daybook(company, from, to);
        for (const a of day.toString("latin1").matchAll(/<ALTERID>\s*(\d+)\s*<\/ALTERID>/g)) st.maxAlterId = Math.max(st.maxAlterId, Number(a[1]));
        if (!looseText(day).includes("<VOUCHER")) continue;   // a month with nothing in it is not a file
        if (await send(m, day, `daybook-${m}.xml`, to)) log("month_sent", { bytes: day.length });
      }
      const after = await tally.alterId(company);
      if (after === before) {
        st.initialDone = true; st.lastError = null; st.lastSyncAt = new Date().toISOString(); await files.saveState(st);
        await kuber.report({ state: "idle", company: undefined, lastAlterId: st.maxAlterId, lastSyncAt: st.lastSyncAt, filesSent: st.filesSent, connectorVersion: version });
        log("done", { filesSent: st.filesSent });
        return "done";
      }
      log("changed_during_sync", { pass });
    }
    return fail("network", "tally_kept_changing");
  } catch (e) {
    d.onError?.(e);
    if (e instanceof TallyUnreachableError) { log("tally_unreachable"); return fail("tally_unreachable", "tally_unreachable"); }
    if (e instanceof CompanyNotLoadedError) { log("company_not_loaded"); return fail("company_not_loaded", "company_not_loaded"); }
    if (e instanceof RevokedError) { log("revoked"); st.revoked = true; st.lastError = "revoked"; await files.saveState(st); return "revoked"; }
    if (e instanceof ClockError) { log("clock"); return fail("clock", "clock"); }
    log("failed"); return fail("network", "network");
  }
}
