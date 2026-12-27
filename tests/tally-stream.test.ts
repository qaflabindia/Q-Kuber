/**
 * Big Tally files (FIN-MIG-01, design 16.7): read in pieces with the same safety limits, the same result as a small
 * file, and the evidence hash over the whole file. Pure: no database.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { bytesSource, MigrationError, parseTally, parseTallyStream, STREAM_LIMITS, type StreamLimits } from "@kuber/migration";
import { ROOT } from "./helpers.ts";

const fx = (name: string) => readFileSync(join(ROOT, "tests", "fixtures", "migration", name), "utf8");
const opts = { fileHash: "f".repeat(64), purpose: "source" as const, asOf: null };
const utf8 = (t: string) => Buffer.from(t, "utf8");
const utf16le = (t: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, "utf16le")]);
const utf16be = (t: string) => { const b = Buffer.from(t, "utf16le"); b.swap16(); return Buffer.concat([Buffer.from([0xfe, 0xff]), b]); };
const code = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return e instanceof MigrationError ? e.code : String(e); } };
const small = (over: Partial<StreamLimits>): StreamLimits => ({ ...STREAM_LIMITS, ...over });
const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const msg = (x: string) => `<TALLYMESSAGE xmlns:UDF="TallyUDF">${x}</TALLYMESSAGE>`;

describe("FIN-MIG-01 a streamed Tally file gives the same records as the same file read whole", () => {
  for (const name of ["tally-masters.xml", "tally-daybook.xml"]) {
    for (const chunk of [1, 7, 4096, 1 << 20]) {
      it(`${name} in chunks of ${chunk} bytes: identical extract, rows included`, async () => {
        const text = fx(name);
        const r = await parseTallyStream(bytesSource(utf8(text), chunk), opts);
        expect(r.x).toEqual(parseTally(text, opts));
        expect(r.sha256).toBe(createHash("sha256").update(utf8(text)).digest("hex"));
        expect(r.bytes).toBe(utf8(text).length);
      });
    }
  }
  it("UTF-16 (LE and BE, with a byte-order mark) and a chunk boundary inside a character read the same", async () => {
    const text = fx("tally-masters.xml").replace("Sharma Traders", "Sharma Traders ₹ சென்னை");
    const want = parseTally(text, opts);
    for (const enc of [utf8, utf16le, utf16be]) for (const chunk of [1, 3, 5, 1000]) {
      const r = await parseTallyStream(bytesSource(enc(text), chunk), opts);
      expect(r.x, `${enc.name} ${chunk}`).toEqual(want);
    }
  });
  it("a group defined after the ledgers that use it, and a voucher type defined after its vouchers, still settle", async () => {
    const text = wrap(
      msg(`<LEDGER NAME="Late Debtor"><GUID>g1</GUID><PARENT>West Debtors</PARENT><OPENINGBALANCE>-100.00</OPENINGBALANCE></LEDGER>`) +
      msg(`<VOUCHER VCHTYPE="Sales-Export"><GUID>v1</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales-Export</VOUCHERTYPENAME><VOUCHERNUMBER>1</VOUCHERNUMBER><ALLLEDGERENTRIES.LIST><LEDGERNAME>Late Debtor</LEDGERNAME><AMOUNT>-10.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`) +
      msg(`<GROUP NAME="West Debtors"><PARENT>Sundry Debtors</PARENT></GROUP>`) + msg(`<VOUCHERTYPE NAME="Sales-Export"><PARENT>Sales</PARENT></VOUCHERTYPE>`));
    const r = await parseTallyStream(bytesSource(utf8(text), 11), { ...opts });
    expect(r.x.accounts[0]).toMatchObject({ name: "Late Debtor", nature: "asset", party: "customer" });
    expect(r.x.vouchers[0]).toMatchObject({ cancelled: false });
    expect(r.x).toEqual(parseTally(text, opts));
  });
});

describe("FIN-MIG-01 a file larger than the old limit imports, and the limits still bite per piece", () => {
  const N = 24_000;
  const big = () => {
    const parts: string[] = [msg(`<LEDGER NAME="Sales"><GUID>gs</GUID><PARENT>Sales Accounts</PARENT></LEDGER>`), msg(`<LEDGER NAME="Cash"><GUID>gc</GUID><PARENT>Cash-in-Hand</PARENT></LEDGER>`)];
    for (let i = 0; i < N; i++) parts.push(msg(`<VOUCHER VCHTYPE="Sales" ACTION="Create"><GUID>v${i}</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>S-${i}</VOUCHERNUMBER>` +
      `<NARRATION>${"narration text for voucher ".repeat(6)}${i}</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST>` +
      `<ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>${i + 1}.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`));
    return wrap(parts.join("\n"));
  };
  it("more than the whole-document limit: every voucher read, rows ordinal across the file, hash over all the bytes", async () => {
    const text = big(), bytes = utf8(text);
    expect(text.length).toBeGreaterThan(8 * 1024 * 1024);
    expect(() => parseTally(text, opts)).toThrow(/larger than/);
    const r = await parseTallyStream(bytesSource(bytes, 256 * 1024), opts);
    expect(r.x.vouchers).toHaveLength(N);
    expect(r.x.vouchers[0]!.row).toBe(1);
    expect(r.x.vouchers[N - 1]!.row).toBe(N);
    expect(r.x.vouchers.reduce((n, v) => n + BigInt(v.lines.find((l) => l.amount.startsWith("-"))!.amount), 0n)).toBe(-100n * BigInt((N * (N + 1)) / 2));
    expect(r.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(r.pieces).toBe(N + 2);
  }, 60_000);

  it("a hostile file is refused: DOCTYPE and entities, an oversized or deeply nested record, NUL, a cut-short file", async () => {
    const ok = msg(`<LEDGER NAME="A"><PARENT>Cash-in-Hand</PARENT></LEDGER>`);
    expect(await code(parseTallyStream(bytesSource(utf8(`<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><ENVELOPE>${ok}</ENVELOPE>`)), opts))).toBe("bad_xml");
    expect(await code(parseTallyStream(bytesSource(utf8(wrap(msg(`<LEDGER NAME="A&ext;"><PARENT>Cash-in-Hand</PARENT></LEDGER>`)))), opts))).toBe("bad_xml");
    expect(await code(parseTallyStream(bytesSource(utf8(wrap(msg(`<LEDGER NAME="${"x".repeat(2000)}"><PARENT>Cash-in-Hand</PARENT></LEDGER>`)))), opts, small({ maxPieceChars: 1000 })))).toBe("bad_file");
    expect(await code(parseTallyStream(bytesSource(utf8(wrap(msg("<a>".repeat(70) + "</a>".repeat(70))))), opts))).toBe("bad_xml");
    expect(await code(parseTallyStream(bytesSource(Buffer.concat([utf8(wrap(ok)), Buffer.from([0])])), opts))).toBe("bad_file");
    expect(await code(parseTallyStream(bytesSource(utf8(wrap(ok).slice(0, -80) + "<TALLYMESSAGE><LEDGER NAME=\"B\">")), opts))).toBe("bad_xml");
    expect(await code(parseTallyStream(bytesSource(utf8("x".repeat(200_000) + wrap(ok))), opts))).toBe("bad_file");
  });
  it("a hostile piece stops the read: later records are not parsed (the file is refused whole)", async () => {
    const text = wrap(msg(`<LEDGER NAME="A&ext;"><PARENT>Cash-in-Hand</PARENT></LEDGER>`) + Array.from({ length: 2000 }, (_, i) => msg(`<LEDGER NAME="L${i}"><PARENT>Cash-in-Hand</PARENT></LEDGER>`)).join(""));
    let pulled = 0;
    const source = () => (async function* () { for await (const c of bytesSource(utf8(text), 512)()) { pulled += c.length; yield c; } })();
    expect(await code(parseTallyStream(source, opts, small({ batchChars: 1 })))).toBe("bad_xml");
    expect(pulled).toBeLessThan(utf8(text).length * 1.2);   // one pass at most, never both
  });
  it("the size and record limits are enforced; a report file is not streamable", async () => {
    const text = wrap(Array.from({ length: 50 }, (_, i) => msg(`<LEDGER NAME="L${i}"><PARENT>Cash-in-Hand</PARENT></LEDGER>`)).join(""));
    expect(await code(parseTallyStream(bytesSource(utf8(text)), opts, small({ maxBytes: 1000 })))).toBe("file_too_large");
    expect(await code(parseTallyStream(bytesSource(utf8(text)), opts, small({ maxRecordsPerKind: 10, batchChars: 1 })))).toBe("too_many_records");
    expect(await code(parseTallyStream(bytesSource(utf8(fx("tally-tb-2026-03-31.xml"))), opts))).toBe("not_streamable");
  });
  it("a file that changes between the two passes is refused", async () => {
    const a = utf8(wrap(msg(`<LEDGER NAME="A"><PARENT>Cash-in-Hand</PARENT></LEDGER>`))), b = utf8(wrap(msg(`<LEDGER NAME="B"><PARENT>Cash-in-Hand</PARENT></LEDGER>`)));
    let n = 0;
    expect(await code(parseTallyStream(() => bytesSource(n++ === 0 ? a : b)(), opts))).toBe("file_changed");
  });
});
