/**
 * Reading a big Tally export without holding it in memory (FIN-MIG-01, design 16.7 "files": checksums, control
 * totals, quarantine of partial files). The limits that make a hostile file harmless stay, per piece; only the
 * total grows.
 *
 * A Tally export is a sequence of `<TALLYMESSAGE>` elements, one master or voucher each. The reader
 *   1. decodes the bytes as they arrive (UTF-8, or UTF-16 with a byte-order mark, as Tally writes it);
 *   2. cuts the text at TALLYMESSAGE boundaries; the text between pieces may not hold a DOCTYPE or ENTITY
 *      declaration, and every piece goes through the same defensive XML reader as a small file, with its own size
 *      limit, so entities, deep nesting and oversized elements are refused without reading further;
 *   3. makes two passes over the source. The first computes the SHA-256 of the whole file and collects the file's
 *      groups and voucher types (a ledger's nature and a voucher's posting rule depend on definitions that may come
 *      later in the file). The second parses batches of pieces with that context, numbering rows across the whole
 *      file, and adds the batches together. If the second pass sees different bytes the file is refused.
 * A file with no TALLYMESSAGE (a Trial Balance report) is not streamable: it is small and takes the whole-document
 * path.
 */
import { createHash } from "node:crypto";
import { parseTallyDoc, tallyGroupParents, tallyVoucherTypes, ZERO_BASE, type RowBase, type TallyCtx, type ParseOptions } from "./adapters.ts";
import { parseXml, XmlError, XML_LIMITS, type XmlElement, type XmlLimits } from "./xml.ts";
import { emptyExtract, MigrationError, type Extract } from "./types.ts";

export interface StreamLimits {
  /** Largest file accepted, in bytes. */
  maxBytes: number;
  /** Largest single TALLYMESSAGE, in characters. */
  maxPieceChars: number;
  /** Characters of pieces parsed together. */
  batchChars: number;
  /** Largest text between pieces (the prologue and the closing tags). */
  maxGapChars: number;
  /** Most records of one kind in one file. */
  maxRecordsPerKind: number;
}
export const STREAM_LIMITS: StreamLimits = { maxBytes: 256 * 1024 * 1024, maxPieceChars: 1_000_000, batchChars: 1_000_000, maxGapChars: 64 * 1024, maxRecordsPerKind: 1_000_000 };

export type ByteSource = () => AsyncIterable<Uint8Array>;

const bad = (message: string, status = 400) => new MigrationError("bad_file", message, status);

/** Incremental text decoder: UTF-8, UTF-16LE or UTF-16BE (chosen from a byte-order mark), safe across chunk boundaries. */
class Decoder {
  private head: Buffer[] = [];
  private headLen = 0;
  private td: InstanceType<typeof TextDecoder> | null = null;
  private be = false;
  private carry: Buffer = Buffer.alloc(0);
  private bomSkip = 0;

  push(chunk: Uint8Array, final = false): string {
    if (!this.td) {
      this.head.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      this.headLen += chunk.byteLength;
      if (this.headLen < 3 && !final) return "";
      const all = Buffer.concat(this.head);
      this.head = [];
      if (all[0] === 0xff && all[1] === 0xfe) { this.td = new TextDecoder("utf-16le", { ignoreBOM: false }); this.bomSkip = 2; }
      else if (all[0] === 0xfe && all[1] === 0xff) { this.td = new TextDecoder("utf-16le"); this.be = true; this.bomSkip = 2; }
      else { this.td = new TextDecoder("utf-8"); this.bomSkip = all[0] === 0xef && all[1] === 0xbb && all[2] === 0xbf ? 3 : 0; }
      return this.text(all.subarray(this.bomSkip), final);
    }
    return this.text(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), final);
  }
  private text(bytes: Buffer, final: boolean): string {
    let b = bytes;
    if (this.be) {
      b = Buffer.concat([this.carry, b]);
      const even = b.length - (b.length % 2);
      this.carry = Buffer.from(b.subarray(even));
      b = Buffer.from(b.subarray(0, even));
      b.swap16();
    }
    const s = this.td!.decode(b, { stream: !final });
    if (s.includes("\u0000")) throw bad("the file contains NUL characters: not a text export");
    return s;
  }
  end(): string { return this.td ? this.text(Buffer.alloc(0), true) : this.push(Buffer.alloc(0), true); }
}

const START = "<TALLYMESSAGE", END = "</TALLYMESSAGE>";
const checkGap = (gap: string, limits: StreamLimits) => {
  if (gap.length > limits.maxGapChars) throw bad(`more than ${limits.maxGapChars} characters of text between records`);
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(gap)) throw new MigrationError("bad_xml", "not a readable Tally XML export: document type declarations are not accepted", 400);
};

/** Cut a byte source into TALLYMESSAGE pieces, hashing the bytes as they pass. */
async function* pieces(open: ByteSource, limits: StreamLimits, digest: { sha: ReturnType<typeof createHash>; bytes: number }): AsyncGenerator<string> {
  const dec = new Decoder();
  let buf = "";
  const drain = function* (final: boolean): Generator<string> {
    for (;;) {
      const s = buf.indexOf(START);
      if (s < 0) { if (final) checkGap(buf, limits); else if (buf.length > limits.maxGapChars + START.length) throw bad(`more than ${limits.maxGapChars} characters before the first record`); if (final) buf = ""; return; }
      checkGap(buf.slice(0, s), limits);
      const e = buf.indexOf(END, s);
      if (e < 0) {
        if (buf.length - s > limits.maxPieceChars) throw bad(`a record is larger than ${limits.maxPieceChars} characters`, 413);
        if (final) throw new MigrationError("bad_xml", "not a readable Tally XML export: a record is not closed (is the file cut short?)", 400);
        buf = buf.slice(s); return;
      }
      const piece = buf.slice(s, e + END.length);
      if (piece.length > limits.maxPieceChars) throw bad(`a record is larger than ${limits.maxPieceChars} characters`, 413);
      buf = buf.slice(e + END.length);
      yield piece;
    }
  };
  for await (const chunk of open()) {
    digest.bytes += chunk.byteLength;
    if (digest.bytes > limits.maxBytes) throw new MigrationError("file_too_large", `the file is larger than ${limits.maxBytes} bytes`, 413);
    digest.sha.update(chunk);
    buf += dec.push(chunk);
    yield* drain(false);
  }
  buf += dec.end();
  yield* drain(true);
}

const WRAP_OPEN = "<ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>", WRAP_CLOSE = "</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>";
const xmlFail = (e: unknown) => new MigrationError("bad_xml", e instanceof XmlError ? `not a readable Tally XML export: ${e.message}` : String(e), 400);

/** `o.fileHash` may be empty: the records then carry the SHA-256 computed in the first pass. */
export async function parseTallyStream(open: ByteSource, o0: ParseOptions, limits: StreamLimits = STREAM_LIMITS): Promise<{ x: Extract; sha256: string; bytes: number; pieces: number }> {
  const xmlLimits: XmlLimits = { ...XML_LIMITS, maxChars: limits.batchChars + limits.maxPieceChars + WRAP_OPEN.length + WRAP_CLOSE.length };

  // Pass 1: the whole-file hash, and the definitions the rest of the file depends on.
  const d1 = { sha: createHash("sha256"), bytes: 0 };
  const defs: XmlElement[] = [];
  let count = 0;
  for await (const piece of pieces(open, limits, d1)) {
    count++;
    if (piece.includes("<GROUP") || piece.includes("<VOUCHERTYPE")) {
      try { defs.push(parseXml(WRAP_OPEN + piece + WRAP_CLOSE, xmlLimits)); } catch (e) { throw xmlFail(e); }
    }
  }
  const sha256 = d1.sha.digest("hex");
  const o: ParseOptions = { ...o0, fileHash: o0.fileHash || sha256 };
  if (count === 0) throw new MigrationError("not_streamable", "no <TALLYMESSAGE> records: a Trial Balance or other report file is read whole, within the ordinary size limit", 422);
  const ctx: TallyCtx = { groupParent: tallyGroupParents(defs), voucherTypes: defs.flatMap(tallyVoucherTypes), deferStock: true };

  // Pass 2: batches of pieces, rows numbered across the file, results added together.
  const x = emptyExtract("tally");
  const base: RowBase = { ...ZERO_BASE };
  const d2 = { sha: createHash("sha256"), bytes: 0 };
  let batch: string[] = [], batchChars = 0;
  const flush = () => {
    if (!batch.length) return;
    let root: XmlElement;
    try { root = parseXml(WRAP_OPEN + batch.join("") + WRAP_CLOSE, xmlLimits); } catch (e) { throw xmlFail(e); }
    batch = []; batchChars = 0;
    const { x: part, found } = parseTallyDoc(root, o, base, ctx);
    for (const k of Object.keys(base) as (keyof RowBase)[]) base[k] += found[k];
    x.groups.push(...part.groups); x.accounts.push(...part.accounts); x.parties.push(...part.parties);
    x.openingBalances.push(...part.openingBalances); x.openItems.push(...part.openItems); x.vouchers.push(...part.vouchers);
    x.schedules.push(...part.schedules); x.trialBalances.push(...part.trialBalances);
    if (part.voucherTypes) (x.voucherTypes ??= []).push(...part.voucherTypes);
    for (const p of part.problems) if (x.problems.length < 500) x.problems.push(p);
    for (const [kind, n] of Object.entries({ groups: x.groups.length, ledgers: x.accounts.length, vouchers: x.vouchers.length, "stock items": base.stock, "open items": x.openItems.length }))
      if (n > limits.maxRecordsPerKind) throw new MigrationError("too_many_records", `more than ${limits.maxRecordsPerKind} ${kind} in one file`, 413);
  };
  for await (const piece of pieces(open, limits, d2)) {
    batch.push(piece); batchChars += piece.length;
    if (batchChars >= limits.batchChars) flush();
  }
  flush();
  if (d2.sha.digest("hex") !== sha256 || d2.bytes !== d1.bytes) throw new MigrationError("file_changed", "the file changed while it was being read: send it again", 409);

  // Stock items name their Stock-in-Hand ledger when there is exactly one (settled over the whole file, not per batch).
  const inHand = (g: string | null) => { for (let cur = g, i = 0; cur && i < 32; cur = ctx.groupParent!.get(cur) ?? null, i++) if (cur === "Stock-in-Hand") return true; return false; };
  const stockLedgers = x.accounts.filter((a) => inHand(a.group));
  if (stockLedgers.length === 1) for (const s of x.schedules) if (s.kind === "stock" && s.accountKey === null) s.accountKey = stockLedgers[0]!.key;
  return { x, sha256, bytes: d1.bytes, pieces: count };
}

/** A byte source over bytes already in memory, delivered in chunks (tests, and small uploads taking the same path). */
export const bytesSource = (bytes: Uint8Array, chunk = 64 * 1024): ByteSource => async function* () { for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk); };
