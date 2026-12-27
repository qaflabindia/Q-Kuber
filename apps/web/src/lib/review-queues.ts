/**
 * Review loads two queues from the core: ledger drafts (statement and card lines Q-Kuber could not post)
 * and document drafts (scanned bills, invoices and GRNs). A queue the core did not answer must never
 * read as empty (F15): the page names the queue that failed, keeps whatever the other queue returned,
 * and offers a retry.
 */
export type ReviewQueue = "drafts" | "documents";

export const QUEUE_LABEL: Record<ReviewQueue, string> = {
  drafts: "Statement and card entries",
  documents: "Scanned bills, invoices and GRNs",
};

/** Each queue's items, or null when that queue could not be loaded, plus the names of the failed queues. */
export async function loadQueues<D, F>(drafts: Promise<D[]>, documents: Promise<F[]>):
  Promise<{ drafts: D[]; documentDrafts: F[]; failed: ReviewQueue[] }> {
  const [d, f] = await Promise.allSettled([drafts, documents]);
  const failed: ReviewQueue[] = [];
  if (d.status === "rejected") failed.push("drafts");
  if (f.status === "rejected") failed.push("documents");
  return {
    drafts: d.status === "fulfilled" ? d.value : [],
    documentDrafts: f.status === "fulfilled" ? f.value : [],
    failed,
  };
}
