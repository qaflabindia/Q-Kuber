/**
 * Reading Tally on this PC. Tally answers on its own HTTP server (default port 9000) to XML requests. This connector only ever sends
 * Export requests: every request is built by `exportEnvelope`, which writes `<TALLYREQUEST>Export</TALLYREQUEST>`, and `post` refuses
 * anything else, so there is no code path that can build an Import (or any other) request. Nothing is written to Tally.
 *
 * The request shapes follow Tally's published integration documentation (Export, Data/Collection types, SVCURRENTCOMPANY, SVFROMDATE/SVTODATE);
 * the exact responses of a real Tally Prime are [Verify] in S7 against a real company. Responses are returned as the raw bytes Tally sent
 * (it may answer in UTF-16): Kuber reads and hashes them as they are.
 */
import { request } from "node:http";

export class TallyUnreachableError extends Error { constructor() { super("Tally is not reachable on this PC"); } }
export class CompanyNotLoadedError extends Error { constructor() { super("the company is not loaded in Tally"); } }

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export const tallyDate = (iso: string) => iso.replaceAll("-", "");

export interface ExportSpec { type: "Data" | "Collection"; id: string; company?: string; from?: string; to?: string }
export function exportEnvelope(s: ExportSpec): string {
  const vars = [s.company ? `<SVCURRENTCOMPANY>${esc(s.company)}</SVCURRENTCOMPANY>` : "", s.from ? `<SVFROMDATE>${tallyDate(s.from)}</SVFROMDATE>` : "", s.to ? `<SVTODATE>${tallyDate(s.to)}</SVTODATE>` : "",
    "<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>"].join("");
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>${s.type}</TYPE><ID>${esc(s.id)}</ID></HEADER><BODY><DESC><STATICVARIABLES>${vars}</STATICVARIABLES></DESC></BODY></ENVELOPE>`;
}
/** True only for a well-formed Export request. */
export const isExportOnly = (xml: string) => /<TALLYREQUEST>\s*Export\s*<\/TALLYREQUEST>/.test(xml) && !/<TALLYREQUEST>\s*(?!Export\s*<)/.test(xml) && !/Import/i.test(xml.replace(/<ID>[^<]*<\/ID>/g, ""));

export interface TallyOptions { host: string; port: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; throttleMs: number }

/** Text of a response whatever its encoding, for checks only (UTF-16 with or without BOM, else UTF-8). */
export function looseText(b: Buffer): string {
  if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[1] === 0 && b[0] !== 0))) return b.toString("utf16le");
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2)).swap16().toString("utf16le");
  return b.toString("utf8");
}

export class Tally {
  private last = 0;
  constructor(private o: TallyOptions) {}
  private async pace() {
    const wait = this.last + this.o.throttleMs - Date.now();
    if (wait > 0) await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait);
    this.last = Date.now();
  }
  /** One request at a time, spaced by the throttle. */
  private post(xml: string): Promise<Buffer> {
    if (!isExportOnly(xml)) throw new Error("refused: this connector sends Export requests only");
    return this.send("POST", xml);
  }
  private async send(method: "GET" | "POST", xml?: string): Promise<Buffer> {
    await this.pace();
    return new Promise((resolve, reject) => {
      const req = request({ host: this.o.host, port: this.o.port, method, path: "/", timeout: this.o.timeoutMs ?? 120_000,
        headers: xml ? { "content-type": "text/xml; charset=utf-8", "content-length": Buffer.byteLength(xml) } : {} }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", () => reject(new TallyUnreachableError()));
      });
      req.on("timeout", () => { req.destroy(); reject(new TallyUnreachableError()); });
      req.on("error", () => reject(new TallyUnreachableError()));
      req.end(xml);
    });
  }

  /** Tally answers a plain GET with a short "running" page. */
  async ping(): Promise<void> { await this.send("GET"); }

  async companies(): Promise<string[]> {
    const t = looseText(await this.post(exportEnvelope({ type: "Collection", id: "List of Companies" })));
    return [...t.matchAll(/<COMPANY\b[^>]*\bNAME="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'));
  }
  /** The company's change counter: it rises whenever anything in it is changed, so a pass that saw it move read a moving target. */
  async alterId(company: string): Promise<number> {
    const t = looseText(await this.post(exportEnvelope({ type: "Collection", id: "Company Alter Id", company })));
    const m = /<ALTERID>\s*(\d+)\s*<\/ALTERID>/.exec(t);
    if (!m) throw new CompanyNotLoadedError();
    return Number(m[1]);
  }
  private checked(b: Buffer): Buffer {
    const t = looseText(b);
    if (/<LINEERROR>|Could not set 'SVCurrentCompany'|company .* (is )?not (loaded|open)/i.test(t)) throw new CompanyNotLoadedError();
    return b;
  }
  masters(company: string) { return this.post(exportEnvelope({ type: "Data", id: "All Masters", company })).then((b) => this.checked(b)); }
  daybook(company: string, from: string, to: string) { return this.post(exportEnvelope({ type: "Data", id: "Day Book", company, from, to })).then((b) => this.checked(b)); }
}
