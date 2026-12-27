/**
 * A stand-in for Tally's HTTP server (port 9000 on the real one), answering the connector's Export requests from the fixtures in
 * tests/fixtures/migration. It records every request so a test can check that nothing but Export was ever sent. Response shapes for a real
 * Tally Prime are [Verify] in S7; this fake follows the integration documentation.
 */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

const fx = (n: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", n), "utf8");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

export class FakeTally {
  server!: Server; port = 0;
  /** Companies loaded in Tally, and their change counters. */
  loaded = new Map<string, number>([["Kaveri Traders", 100]]);
  requests: { tallyRequest: string; id: string; company?: string; from?: string; to?: string; raw: string }[] = [];
  vouchers: { date: string; xml: string }[];
  masters = fx("tally-masters.xml");
  /** Extra generated vouchers per month, to make a month large enough to need several parts. */
  bulk: Record<string, number> = {};
  onRequest?: (n: number, r: FakeTally["requests"][number]) => void;
  constructor() {
    this.vouchers = [...fx("tally-daybook.xml").matchAll(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/g)].map((m) => ({ xml: m[0], date: /<DATE>(\d{8})/.exec(m[0])![1]! }));
  }
  start(port = 0) {
    return new Promise<void>((resolve) => {
      this.server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          if (req.method === "GET") return void res.end("<RESPONSE>TallyPrime Server is Running</RESPONSE>");
          const raw = Buffer.concat(chunks).toString("utf8"), tag = (t: string) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(raw)?.[1];
          const r = { tallyRequest: tag("TALLYREQUEST") ?? "", id: tag("ID") ?? "", company: tag("SVCURRENTCOMPANY")?.replace(/&amp;/g, "&"), from: tag("SVFROMDATE"), to: tag("SVTODATE"), raw };
          this.requests.push(r);
          this.onRequest?.(this.requests.length, r);
          res.end(this.answer(r));
        });
      });
      this.server.listen(port, "127.0.0.1", () => { this.port = (this.server.address() as { port: number }).port; resolve(); });
    });
  }
  stop() { return new Promise<void>((r) => this.server.close(() => r())); }
  private answer(r: FakeTally["requests"][number]): string {
    if (r.id === "List of Companies") return `<ENVELOPE><BODY><DATA><COLLECTION>${[...this.loaded.keys()].map((n) => `<COMPANY NAME="${esc(n)}"><NAME>${esc(n)}</NAME></COMPANY>`).join("")}</COLLECTION></DATA></BODY></ENVELOPE>`;
    const alter = r.company ? this.loaded.get(r.company) : undefined;
    if (alter === undefined) return `<ENVELOPE><RESPONSE><LINEERROR>Could not set 'SVCurrentCompany' to '${esc(r.company ?? "")}'</LINEERROR></RESPONSE></ENVELOPE>`;
    if (r.id === "Company Alter Id") return `<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="${esc(r.company!)}"><ALTERID>${alter}</ALTERID></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>`;
    if (r.id === "All Masters") return this.masters;
    if (r.id === "Day Book") {
      const inRange = this.vouchers.filter((v) => v.date >= r.from! && v.date <= r.to!).map((v, i) => v.xml.replace("</VOUCHER>", `<ALTERID>${100 + i}</ALTERID></VOUCHER>`));
      const month = r.from!.slice(0, 6), extra = this.bulk[`${month.slice(0, 4)}-${month.slice(4)}`] ?? 0, pad = "narration text for the generated voucher ".repeat(8);
      for (let i = 0; i < extra; i++) inRange.push(`<VOUCHER VCHTYPE="Sales"><GUID>gen-${month}-${i}</GUID><DATE>${month}15</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>G-${i}</VOUCHERNUMBER>` +
        `<NARRATION>${pad}${i}</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>-${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
        `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`);
      return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${inRange.map((v) => `<TALLYMESSAGE>${v}</TALLYMESSAGE>`).join("\n")}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
    }
    return "<ENVELOPE><RESPONSE>unknown report</RESPONSE></ENVELOPE>";
  }
}
