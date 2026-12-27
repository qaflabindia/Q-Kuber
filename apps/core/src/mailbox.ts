/**
 * The approved mailbox connector (docs/Mobile-Web-Parity-Plan.md, open work: "an approved mailbox
 * connector; do not implement silent SMS scraping").
 *
 * A workspace administrator approves one mailbox on Settings → Admin: the IMAP server, the account
 * and its app password, the folder, the book, and the senders Q-Kuber may read (the bank and UPI alert
 * addresses). Each run:
 *
 *   - opens the folder read-only (EXAMINE): nothing is marked read, moved, flagged or deleted;
 *   - searches only the approved senders, only above the last UID it read, and only mail received in
 *     the last 7 days (so an old message moved into the folder, which gets a new UID, is not captured;
 *     the bank statement remains the authority for anything older);
 *   - fetches at most 50 messages, checks each From address against the allow-list again (an IMAP
 *     FROM search matches substrings), and never fetches anything else in the mailbox;
 *   - turns each completed debit or credit alert into a provisional email capture, made as the
 *     approving administrator under their capture permission, which a bank statement later confirms;
 *   - keeps only a cursor and counts, never message text, outside the sealed signal itself.
 *
 * TLS is required (implicit TLS or STARTTLS, certificate checked) unless the operator allows private
 * endpoints for development, and a host name that resolves to a private address is refused.
 */
import { lookup } from "node:dns/promises";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { MAILBOX_LIMITS, isMetadataHost, isPrivateHost, senderAllowed, type MailboxStatus } from "@kuber/contracts/integrations";
import { extractPaymentAlert } from "@kuber/channels";
import type { ResolvedMailbox } from "@kuber/identity";
import type { Cell } from "./cell.ts";

/** One message as the connector sees it. */
export interface MailboxMessage { uid: number; from: string | null; date: Date | null; messageId: string | null; subject: string; text: string }

/** The few IMAP operations the connector uses (tests replace it). */
export interface MailboxSession {
  /** The folder's UIDVALIDITY (a change means UIDs were renumbered). */
  readonly uidValidity: string;
  /** UIDs above `afterUid` from any of `senders` (and on or after `since`), ascending. */
  search(senders: readonly string[], afterUid: number, since: Date | null): Promise<number[]>;
  fetch(uids: number[]): Promise<MailboxMessage[]>;
  close(): Promise<void>;
}
export type MailboxOpener = (m: ResolvedMailbox, o: { allowPrivate: boolean }) => Promise<MailboxSession>;

const ERROR_CODES: Record<string, string> = {
  AUTHENTICATIONFAILED: "The mailbox refused the login. Check the account and the app password (most providers need an app password, not the normal one).",
  NONEXISTENT: "That folder does not exist in the mailbox.",
};

/** Q-Kuber's own words for a failure: an IMAP server's response text can carry the login. */
export function mailboxFailure(e: unknown): string {
  const err = e as { authenticationFailed?: boolean; serverResponseCode?: string; code?: string; message?: string };
  if (err.authenticationFailed) return ERROR_CODES.AUTHENTICATIONFAILED!;
  if (err.serverResponseCode && ERROR_CODES[err.serverResponseCode]) return ERROR_CODES[err.serverResponseCode]!;
  if (err.code === "ENOTFOUND") return "The mailbox server could not be found. Check the host name.";
  if (err.code === "ECONNREFUSED" || err.code === "ETIMEDOUT" || err.code === "ECONNRESET") return "The mailbox server could not be reached. Check the host, port and security.";
  if (/certificate|self[- ]signed|TLS|SSL/i.test(err.message ?? "") || /CERT|TLS|SSL/.test(err.code ?? "")) return "The mailbox server's TLS certificate was not accepted.";
  if (err.code === "forbidden" || (e as { statusCode?: number }).statusCode === 403)
    return "The administrator who approved the mailbox can no longer capture into its book. An administrator who can should approve it again.";
  return "Reading the mailbox failed. Check the settings and try again.";
}

export const imapOpener: MailboxOpener = async (m, o) => {
  const client = new ImapFlow({
    host: m.host, port: m.port, secure: m.security === "tls",
    // STARTTLS is required for a workspace mailbox; only a development operator (private endpoints allowed) may read one without TLS.
    doSTARTTLS: m.security === "starttls" ? (o.allowPrivate ? undefined : true) : undefined,
    auth: { user: m.username, pass: m.password }, logger: false, disableAutoIdle: true, emitLogs: false,
    tls: { rejectUnauthorized: !o.allowPrivate, minVersion: "TLSv1.2" },
    connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  } as ConstructorParameters<typeof ImapFlow>[0]);
  await client.connect();
  try {
    const box = await client.mailboxOpen(m.folder, { readOnly: true });
    return {
      uidValidity: String(box.uidValidity),
      async search(senders, afterUid, since) {
        const from = senders.map((s) => ({ from: s }));
        const query: Record<string, unknown> = { uid: `${afterUid + 1}:*`, ...(from.length === 1 ? from[0] : { or: from }), ...(since ? { since } : {}) };
        const r = await client.search(query as never, { uid: true });
        // "N:*" always returns the highest UID even when it is below N.
        return (Array.isArray(r) ? r : []).filter((u) => u > afterUid).sort((a, b) => a - b);
      },
      async fetch(uids) {
        if (!uids.length) return [];
        const out: MailboxMessage[] = [];
        for await (const msg of client.fetch(uids, { uid: true, envelope: true, internalDate: true, source: { maxLength: 256 * 1024 } }, { uid: true })) {
          const parsed = msg.source ? await simpleParser(msg.source, { skipImageLinks: true, skipTextToHtml: true }) : null;
          const text = parsed?.text ?? (typeof parsed?.html === "string" ? parsed.html : "");
          const internal = msg.internalDate ? new Date(msg.internalDate) : null;
          out.push({ uid: msg.uid, from: msg.envelope?.from?.[0]?.address ?? null, date: msg.envelope?.date ?? internal,
            messageId: msg.envelope?.messageId ?? null, subject: msg.envelope?.subject ?? "", text: text.slice(0, 200_000) });
        }
        return out.sort((a, b) => a.uid - b.uid);
      },
      async close() { await client.logout().catch(() => client.close()); },
    };
  } catch (e) {
    await client.logout().catch(() => client.close());
    throw e;
  }
};

/** The calendar date in India of a message (statements and captures are dated by the Indian day). */
export function indianDate(d: Date): string {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

export interface MailboxRun { ok: boolean; detail: string; captured: number; skipped: number; duplicates: number; read: number }

interface StateRow { mailbox_key: string; uid_validity: string | null; last_uid: string; last_run_at: Date | null; last_ok: boolean | null; last_detail: string | null;
  captured: number; skipped: number; duplicates: number; total_captured: number }

export class MailboxConnector {
  private running = new Set<string>();
  constructor(private readonly cell: Cell, private readonly o: { open?: MailboxOpener; allowPrivate: () => boolean; now?: () => Date;
    resolve?: (host: string) => Promise<string[]> }) {}

  private now() { return this.o.now?.() ?? new Date(); }

  /** A mailbox is one server, account and folder: changing any of them starts reading afresh. */
  static key(m: Pick<ResolvedMailbox, "host" | "port" | "username" | "folder">) { return `${m.host}:${m.port}|${m.username.toLowerCase()}|${m.folder}`; }

  async status(tenant: string): Promise<MailboxStatus> {
    const [r] = await this.cell.store.tenantTx(tenant, (tx) => tx<StateRow[]>`SELECT * FROM channels.mailbox_state WHERE tenant_id = ${tenant}`);
    return { lastRunAt: r?.last_run_at?.toISOString() ?? null, ok: r?.last_ok ?? null, detail: r?.last_detail ?? null,
      captured: r?.captured ?? 0, skipped: r?.skipped ?? 0, duplicates: r?.duplicates ?? 0, totalCaptured: r?.total_captured ?? 0 };
  }

  private async hostProblem(host: string): Promise<string | null> {
    if (isMetadataHost(host)) return "that host is a cloud metadata service";
    if (this.o.allowPrivate()) return null;
    let addrs: string[];
    try { addrs = this.o.resolve ? await this.o.resolve(host) : (await lookup(host, { all: true })).map((a) => a.address); } catch { return `${host} could not be found`; }
    return addrs.some((a) => isPrivateHost(a) || isMetadataHost(a)) ? `${host} resolves to a private or local address, which Q-Kuber does not call` : null;
  }

  /** Log in, open the folder read-only and count the approved senders' recent mail. Reads no message. */
  async check(tenant: string): Promise<{ ok: boolean; detail: string }> {
    const m = await this.cell.identity.integrations.resolveMailbox(tenant);
    if (!m) return { ok: false, detail: "Save the mailbox settings first, then check them." };
    const bad = await this.hostProblem(m.host);
    if (bad) return { ok: false, detail: bad };
    try {
      await this.cell.identity.permit(tenant, m.approvedBy, "capture", { book: m.bookId });
      const s = await (this.o.open ?? imapOpener)(m, { allowPrivate: this.o.allowPrivate() });
      try {
        const since = new Date(this.now().getTime() - MAILBOX_LIMITS.lookbackDays * 86_400_000);
        const n = (await s.search(m.senders, 0, since)).length;
        return { ok: true, detail: `Connected to ${m.host} and opened "${m.folder}" read-only. ${n} message${n === 1 ? "" : "s"} from the approved senders in the last ${MAILBOX_LIMITS.lookbackDays} days.` };
      } finally { await s.close(); }
    } catch (e) { return { ok: false, detail: mailboxFailure(e) }; }
  }

  /** Read new mail from the approved senders once. Safe to call from several places: one run per workspace at a time. */
  async run(tenant: string): Promise<MailboxRun | null> {
    const m = await this.cell.identity.integrations.resolveMailbox(tenant);
    if (!m || !m.enabled) return null;
    if (this.running.has(tenant)) return null;
    this.running.add(tenant);
    try { return await this.read(tenant, m); } finally { this.running.delete(tenant); }
  }

  private async read(tenant: string, m: ResolvedMailbox): Promise<MailboxRun> {
    const key = MailboxConnector.key(m);
    const [prev] = await this.cell.store.tenantTx(tenant, (tx) => tx<StateRow[]>`SELECT * FROM channels.mailbox_state WHERE tenant_id = ${tenant}`);
    const same = prev?.mailbox_key === key;
    const run: MailboxRun = { ok: true, detail: "", captured: 0, skipped: 0, duplicates: 0, read: 0 };
    let uidValidity = same ? prev!.uid_validity : null, lastUid = same ? Number(prev!.last_uid) : 0;
    const bad = await this.hostProblem(m.host);
    if (bad) { run.ok = false; run.detail = bad; }
    else {
      try {
        await this.cell.identity.permit(tenant, m.approvedBy, "capture", { book: m.bookId });
        const s = await (this.o.open ?? imapOpener)(m, { allowPrivate: this.o.allowPrivate() });
        try {
          // A renumbered folder (UIDVALIDITY changed) is read again from the lookback window; already-captured mail is a duplicate.
          if (uidValidity !== s.uidValidity) { uidValidity = s.uidValidity; lastUid = 0; }
          const since = new Date(this.now().getTime() - MAILBOX_LIMITS.lookbackDays * 86_400_000);
          const uids = (await s.search(m.senders, lastUid, since)).slice(0, MAILBOX_LIMITS.perPoll);
          for (const msg of await s.fetch(uids)) {
            run.read++;
            lastUid = Math.max(lastUid, msg.uid);
            if (!senderAllowed(msg.from, m.senders)) { run.skipped++; continue; }
            const alert = extractPaymentAlert(msg.subject, msg.text.slice(0, MAILBOX_LIMITS.textChars * 4));
            if (!alert) { run.skipped++; continue; }
            const on = indianDate(msg.date ?? this.now());
            const ref = msg.messageId ?? `${s.uidValidity}:${msg.uid}`;
            const r = await this.cell.channels.submitMailAlert(tenant, m.bookId, alert, m.approvedBy, on, ref);
            if (!r) run.skipped++;
            else if (r.duplicate || r.accepted === 0) run.duplicates++;
            else run.captured++;
          }
          if (uids.length) lastUid = Math.max(lastUid, uids[uids.length - 1]!);
        } finally { await s.close(); }
        run.detail = run.read === 0 ? "No new mail from the approved senders."
          : `Read ${run.read} new message${run.read === 1 ? "" : "s"}: ${run.captured} captured provisionally, ${run.duplicates} already captured, ${run.skipped} not a completed payment.`;
      } catch (e) { run.ok = false; run.detail = mailboxFailure(e); }
    }
    await this.cell.store.tenantTx(tenant, (tx) => tx`
      INSERT INTO channels.mailbox_state (tenant_id, mailbox_key, uid_validity, last_uid, last_run_at, last_ok, last_detail, captured, skipped, duplicates, total_captured)
      VALUES (${tenant}, ${key}, ${uidValidity}, ${lastUid}, ${this.now()}, ${run.ok}, ${run.detail.slice(0, 300)}, ${run.captured}, ${run.skipped}, ${run.duplicates}, ${run.captured})
      ON CONFLICT (tenant_id) DO UPDATE SET mailbox_key = EXCLUDED.mailbox_key, uid_validity = EXCLUDED.uid_validity, last_uid = EXCLUDED.last_uid,
        last_run_at = EXCLUDED.last_run_at, last_ok = EXCLUDED.last_ok, last_detail = EXCLUDED.last_detail, captured = EXCLUDED.captured, skipped = EXCLUDED.skipped,
        duplicates = EXCLUDED.duplicates,
        total_captured = CASE WHEN channels.mailbox_state.mailbox_key = EXCLUDED.mailbox_key THEN channels.mailbox_state.total_captured + EXCLUDED.captured ELSE EXCLUDED.captured END`);
    return run;
  }

  /** Every workspace with an approved, enabled mailbox, one after another. */
  async runAll(): Promise<{ tenant: string; run: MailboxRun | null }[]> {
    const out = [];
    for (const tenant of await this.cell.mailboxTenants()) {
      try { out.push({ tenant, run: await this.run(tenant) }); } catch (e) { out.push({ tenant, run: { ok: false, detail: mailboxFailure(e), captured: 0, skipped: 0, duplicates: 0, read: 0 } }); }
    }
    return out;
  }
}
