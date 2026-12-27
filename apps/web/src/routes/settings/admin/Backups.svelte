<script lang="ts">
  import { useT } from "$lib/i18n";
  const tx = useT();
  /**
   * ORG-13 Backups: timestamped snapshots of everything this workspace owns. Take one, download it to this device,
   * import a downloaded file, and restore the workspace to one (point in time). Restore checks everything first,
   * takes a pre-restore snapshot, and needs the exact phrase plus a passkey.
   */
  import { invalidateAll } from "$app/navigation";
  import { confirmWithPasskey } from "$lib/stepup";
  import { date } from "$lib/format";

  type Snapshot = { snapshotId: string; kind: "manual" | "pre-restore" | "imported"; takenAt: string; takenBy: string; storedBy: string; createdAt: string;
    bytes: number; rows: number; tables: number; pinnedUntil: string | null; fileName: string; restorePhrase: string };
  type View = { snapshots: Snapshot[]; limits: { maxBytes: number; chunkBytes: number } };
  type Check = { ok: boolean; problems: string[]; phrase: string; removedEvents: number; reinsertedEvents: number; takenAt: string; takenBy: string;
    eventHead: { events: number }; tables: { name: string; rows: number }[]; excluded: Record<string, string> };

  let { view }: { view: View } = $props();
  let current = $state<View>({ snapshots: [], limits: { maxBytes: 0, chunkBytes: 0 } });
  $effect(() => { current = view; });

  let busy = $state<string | null>(null);
  let msg = $state<{ text: string; ok: boolean } | null>(null);
  let progress = $state<string | null>(null);
  let restoring = $state<{ snap: Snapshot; check: Check } | null>(null);
  let typed = $state("");
  let fileInput = $state<HTMLInputElement | null>(null);

  const KIND: Record<Snapshot["kind"], string> = { manual: "Snapshot", "pre-restore": "Before a restore", imported: "Imported" };
  const size = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;
  const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;
  const local = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const who = (p: string) => p.split(":")[1] ?? p;

  async function post<T>(body: Record<string, unknown>): Promise<T> {
    const res = await fetch("/settings/admin/backups", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => null);
    if (!res.ok) throw new Error((out as { message?: string } | null)?.message ?? "That did not work.");
    return out as T;
  }
  const fail = (e: unknown) => { msg = { text: e instanceof Error ? e.message : String(e), ok: false }; };
  async function passkey(key: string): Promise<boolean> {
    busy = key; msg = null;
    const refused = await confirmWithPasskey();
    if (refused) { busy = null; msg = { text: refused, ok: false }; return false; }
    return true;
  }
  async function refresh() { current = await post<View>({ action: "list" }); await invalidateAll(); }

  async function take() {
    if (!(await passkey("take"))) return;
    try { const r = await post<{ snapshot: Snapshot }>({ action: "take" }); msg = { text: `Snapshot taken: ${size(r.snapshot.bytes)}, ${r.snapshot.rows.toLocaleString()} rows.`, ok: true }; await refresh(); }
    catch (e) { fail(e); }
    busy = null;
  }

  async function download(s: Snapshot) {
    if (!(await passkey(`dl:${s.snapshotId}`))) return;
    const a = document.createElement("a");
    a.href = `/settings/admin/backups/${s.snapshotId}/file`; a.download = s.fileName;
    document.body.appendChild(a); a.click(); a.remove();
    msg = { text: `Downloading ${s.fileName}. Keep it somewhere safe: only this workspace can open it.`, ok: true };
    busy = null;
  }

  async function remove(s: Snapshot) {
    if (!confirm(`Delete the snapshot of ${utc(s.takenAt)}? A downloaded copy, if any, still works.`)) return;
    if (!(await passkey(`rm:${s.snapshotId}`))) return;
    try { await post({ action: "remove", id: s.snapshotId }); msg = { text: "Snapshot deleted.", ok: true }; await refresh(); }
    catch (e) { fail(e); }
    busy = null;
  }

  async function sha256Hex(buf: ArrayBuffer) {
    return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const b64 = (bytes: Uint8Array) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };

  /** Import: the file goes up in parts (each under the web tier's request limit); the core verifies it before keeping it. */
  async function pick(e: Event) {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (fileInput) fileInput.value = "";
    if (!file) return;
    msg = null;
    if (current.limits.maxBytes && file.size > current.limits.maxBytes) { msg = { text: `That file is larger than ${size(current.limits.maxBytes)}.`, ok: false }; return; }
    if (!(await passkey("import"))) return;
    try {
      const buf = await file.arrayBuffer(), bytes = new Uint8Array(buf);
      const begin = await post<{ uploadId: string; chunkBytes: number }>({ action: "begin" });
      const part = Math.min(begin.chunkBytes, 3 * 1024 * 1024);
      for (let i = 0, seq = 0; i < bytes.length; i += part, seq++) {
        progress = `Uploading ${Math.min(100, Math.round(((i + part) / bytes.length) * 100))}%`;
        await post({ action: "chunk", upload: begin.uploadId, seq, data: b64(bytes.subarray(i, i + part)) });
      }
      progress = "Checking the file…";
      const r = await post<{ snapshot: Snapshot }>({ action: "finish", upload: begin.uploadId, sha256: await sha256Hex(buf) });
      msg = { text: `Imported the snapshot of ${utc(r.snapshot.takenAt)}. It is listed below; restore it from there.`, ok: true };
      await refresh();
    } catch (e) { fail(e); }
    progress = null; busy = null;
  }

  async function openRestore(s: Snapshot) {
    busy = `chk:${s.snapshotId}`; msg = null; typed = "";
    try { restoring = { snap: s, check: await post<Check>({ action: "check", id: s.snapshotId }) }; }
    catch (e) { fail(e); }
    busy = null;
  }

  async function restore() {
    if (!restoring || typed.trim() !== restoring.check.phrase) return;
    const s = restoring.snap;
    if (!(await passkey("restore"))) return;
    progress = "Restoring…";
    try {
      const r = await post<{ restore: { removedEvents: number; reinsertedEvents: number; rows: number } }>({ action: "restore", id: s.snapshotId, confirm: typed.trim() });
      msg = { text: `Restored to ${utc(s.takenAt)}: ${r.restore.rows.toLocaleString()} rows, ${r.restore.removedEvents} later event(s) rolled back${r.restore.reinsertedEvents ? `, ${r.restore.reinsertedEvents} put back` : ""}. The state before the restore was kept as a snapshot.`, ok: true };
      restoring = null; typed = "";
      await refresh();
    } catch (e) { fail(e); }
    progress = null; busy = null;
  }
</script>

<section class="panel block sc" id="backups" aria-labelledby="backups-h" data-req="ORG-13">
  <div class="sc-head"><h2 id="backups-h">{tx("Backups")}</h2><span class="sc-tag">{tx("Snapshot, export and restore")}</span></div>
  <div class="sc-body">
    <p class="sc-lead">
      {tx("A snapshot is a timestamped copy of everything this workspace holds: books, reports, documents, settings and the agent's work. Download it to keep a copy off this server, and restore it to bring the workspace back to that moment. The file is compressed and encrypted with this workspace's own key, so only this workspace can open it. Members, passkeys, devices, stored keys, the licence and guest access are never in a snapshot, and a restore leaves them as they are now.")}
    </p>

    <div class="sc-actions start">
      <button type="button" class="btn primary" disabled={!!busy} onclick={take}>{busy === "take" ? "Taking a snapshot…" : "Take a snapshot"}</button>
      <input bind:this={fileInput} id="snapshot-file" type="file" accept=".kbs,application/x-tar" class="visually-hidden" onchange={pick} disabled={!!busy} />
      <label for="snapshot-file" class="btn" aria-disabled={!!busy}>{busy === "import" ? "Importing…" : "Import a file…"}</label>
      {#if progress}<span class="sc-detail" role="status">{progress}</span>{/if}
    </div>

    {#if current.snapshots.length}
      <ul class="snaps" aria-label={tx("Snapshots")}>
        {#each current.snapshots as s (s.snapshotId)}
          <li>
            <div class="s-main">
              <span class="s-time">{date(s.takenAt)} · {local(s.takenAt)}</span>
              <span class="sc-detail mono">{utc(s.takenAt)}</span>
            </div>
            <div class="s-meta">
              <span class="sc-detail">{KIND[s.kind]} · {size(s.bytes)} · {s.rows.toLocaleString()} rows</span>
              <span class="sc-detail faint" title={s.takenBy}>by {who(s.takenBy)}{s.pinnedUntil ? ` · kept until ${date(s.pinnedUntil)}` : ""}</span>
            </div>
            <div class="s-actions">
              <button type="button" class="btn sm" disabled={!!busy} onclick={() => download(s)}>{busy === `dl:${s.snapshotId}` ? "Waiting…" : "Download"}</button>
              <button type="button" class="btn sm" disabled={!!busy} onclick={() => openRestore(s)}>{busy === `chk:${s.snapshotId}` ? "Checking…" : "Restore…"}</button>
              <button type="button" class="btn sm quiet danger" disabled={!!busy || !!(s.pinnedUntil && s.pinnedUntil > new Date().toISOString())} onclick={() => remove(s)}>{tx("Delete")}</button>
            </div>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="sc-detail">{tx("No snapshots yet.")}</p>
    {/if}
    <p class="sc-detail">The newest {10} snapshots are kept; the one taken automatically before a restore is kept for 30 days.</p>

    {#if restoring}
      <div class="restore" role="region" aria-labelledby="restore-h">
        <h3 id="restore-h">Restore to {utc(restoring.snap.takenAt)}</h3>
        {#if restoring.check.ok}
          <p class="sc-detail">
            Everything this workspace recorded after this moment is undone: {restoring.check.removedEvents} event(s) will be rolled back{restoring.check.reinsertedEvents ? ` and ${restoring.check.reinsertedEvents} put back` : ""},
            and {restoring.check.tables.length} tables replaced with the snapshot's {restoring.check.tables.reduce((a, t) => a + t.rows, 0).toLocaleString()} rows.
            A snapshot of the workspace as it is now is taken first, so you can come back.
          </p>
          <p class="sc-detail">{tx("Checked: the file's seal and checksums, that it is this workspace's, that this version of Q-Kuber can read it, that its keys are still here, and that the workspace's history continues from it.")}</p>
          <div class="field">
            <label for="restore-phrase">Type <span class="mono">{restoring.check.phrase}</span> to confirm</label>
            <input id="restore-phrase" type="text" autocomplete="off" spellcheck="false" bind:value={typed} />
          </div>
          <div class="sc-actions">
            <button type="button" class="btn quiet" disabled={!!busy} onclick={() => { restoring = null; typed = ""; }}>{tx("Cancel")}</button>
            <button type="button" class="btn primary danger" disabled={!!busy || typed.trim() !== restoring.check.phrase} onclick={restore}>
              {busy === "restore" ? "Restoring…" : "Restore workspace"}</button>
          </div>
        {:else}
          <p class="sc-msg error" role="alert">{tx("This snapshot can't be restored here:")}</p>
          <ul class="problems">{#each restoring.check.problems as p (p)}<li>{p}</li>{/each}</ul>
          <div class="sc-actions"><button type="button" class="btn quiet" onclick={() => (restoring = null)}>{tx("Close")}</button></div>
        {/if}
      </div>
    {/if}

    {#if msg}<p class="sc-msg sc-full" class:error={!msg.ok} role={msg.ok ? "status" : "alert"}>{msg.text}</p>{/if}
  </div>
</section>

<style>
  .snaps { list-style: none; margin: 12px 0; padding: 0; display: grid; gap: 8px; }
  .snaps li { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr) auto; gap: 12px; align-items: center;
    padding: 10px 12px; border: 1px solid var(--line, rgba(0,0,0,.08)); border-radius: 10px; }
  .s-main, .s-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .s-time { font-weight: 600; }
  .s-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .start { justify-content: flex-start; align-items: center; flex-wrap: wrap; }
  .restore { border: 1px solid var(--danger, #b42318); border-radius: 10px; padding: 12px 14px; margin: 12px 0; display: grid; gap: 8px; }
  .restore h3 { margin: 0; font-size: 1rem; }
  .problems { margin: 0; padding-left: 18px; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 640px) { .snaps li { grid-template-columns: minmax(0, 1fr); } }
</style>
