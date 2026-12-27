/**
 * Workspace snapshots (ORG-13; Settings → Admin → Backups): take, check, restore, delete, and import a file in parts.
 * Taking, importing, deleting and restoring are confirmed with a passkey in the browser first; the core refuses
 * without a fresh step-up, and refuses a restore unless the typed phrase matches exactly.
 */
import { error, json } from "@sveltejs/kit";
import { ApiError, members } from "$lib/server/api";
import { stepUpAt } from "$lib/server/stepup";
import type { RequestHandler } from "./$types";

const ID = /^[0-9a-f-]{36}$/;

export const POST: RequestHandler = async ({ request, locals, cookies }) => {
  const s = locals.session;
  if (!s) throw error(401, "Sign in first.");
  const b = (await request.json().catch(() => ({}))) as { action?: string; id?: string; confirm?: string; upload?: string; seq?: number; data?: string; sha256?: string };
  const m = members({ ...s, stepUpAt: stepUpAt(cookies, s) });
  const id = typeof b.id === "string" && ID.test(b.id) ? b.id : "";
  try {
    switch (b.action) {
      case "list": return json(await m.snapshots());
      case "take": return json({ snapshot: await m.takeSnapshot() });
      case "check": if (!id) throw error(400, "Choose a snapshot."); return json(await m.snapshotCheck(id));
      case "restore": if (!id) throw error(400, "Choose a snapshot."); return json({ restore: await m.restoreSnapshot(id, String(b.confirm ?? "")) });
      case "remove": if (!id) throw error(400, "Choose a snapshot."); return json(await m.removeSnapshot(id));
      case "begin": return json(await m.beginSnapshotUpload());
      case "chunk": {
        if (typeof b.upload !== "string" || !ID.test(b.upload) || !Number.isInteger(b.seq) || typeof b.data !== "string") throw error(400, "A file part is missing.");
        return json(await m.putSnapshotChunk(b.upload, b.seq!, b.data));
      }
      case "finish": {
        if (typeof b.upload !== "string" || !ID.test(b.upload) || typeof b.sha256 !== "string") throw error(400, "The upload is incomplete.");
        return json({ snapshot: await m.finishSnapshotUpload(b.upload, b.sha256) });
      }
      default: throw error(400, "Unknown action.");
    }
  } catch (e) {
    if (e instanceof ApiError) throw error(e.status >= 500 ? 502 : e.status, e.message);
    throw e;
  }
};
