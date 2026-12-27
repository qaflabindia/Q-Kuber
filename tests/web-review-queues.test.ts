/**
 * Review must never say "All clear" when a queue failed to load (F15): it names the failed queue,
 * keeps the entries that did load, and offers a retry.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";
import { loadQueues, QUEUE_LABEL } from "../apps/web/src/lib/review-queues.ts";

const web = (p: string) => readFileSync(join(ROOT, "apps", "web", "src", p), "utf8");
const down = () => Promise.reject(Object.assign(new Error("Service Unavailable"), { status: 503 }));

describe("Review queues: a failed queue is never shown as empty", () => {
  it("names the document queue when it returns 503 and the ledger queue is empty", async () => {
    const r = await loadQueues(Promise.resolve([]), down());
    expect(r).toEqual({ drafts: [], documentDrafts: [], failed: ["documents"] });
  });

  it("keeps the entries that loaded when the other queue fails", async () => {
    const r = await loadQueues(down(), Promise.resolve([{ draftId: "dd-1" }]));
    expect(r.documentDrafts).toEqual([{ draftId: "dd-1" }]);
    expect(r.failed).toEqual(["drafts"]);
    const both = await loadQueues(down(), down());
    expect(both.failed).toEqual(["drafts", "documents"]);
  });

  it("reports nothing failed when both queues answer", async () => {
    expect((await loadQueues(Promise.resolve([1]), Promise.resolve([]))).failed).toEqual([]);
    expect(Object.keys(QUEUE_LABEL).sort()).toEqual(["documents", "drafts"]);
  });

  it("the loader uses the helper, with no catch that turns a failure into an empty list", () => {
    const load = web("routes/review/+page.server.ts");
    expect(load).toContain("loadQueues(a.drafts(book), a.documentDrafts(book))");
    expect(load).not.toMatch(/documentDrafts\(book\)\.catch/);
  });

  it("the page hides 'All clear' and 'Nothing needs you' while a queue failed, and offers a retry", () => {
    const page = web("routes/review/+page.svelte");
    expect(page).toContain(': data.failed.length ? "Couldn\'t load the review queue" : "All clear"');
    expect(page).toContain("{#if !data.drafts.length && !data.documentDrafts.length && !data.failed.length}");
    expect(page).toMatch(/role="alert"/);
    expect(page).toContain("onclick={retry}");
    expect(page).toContain("invalidateAll");
  });
});
