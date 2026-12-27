/**
 * Saved-script discovery ranks across the whole book before limiting. Titles are sealed, so the database cannot score
 * them; limiting candidates first (alphabetically) hid a script whose key sorted after 200 others.
 */
import { describe, expect, it } from "vitest";
import { SavedScripts } from "../apps/core/src/agent/skill-runtime.ts";
import type { Cell } from "../apps/core/src/cell.ts";

/** agent.saved_scripts in memory, honouring the query's own key bound and LIMIT (as the database does). */
function book(scripts: { key: string; title: string }[]) {
  const sorted = [...scripts].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  let pages = 0;
  const tx = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (!/^\s*SELECT/.test(sql)) return [];
    pages++;
    const paged = /script_key > \?/.test(sql);
    const after = paged ? String(values[2]) : "";
    const limit = paged ? Number(values[3]) : Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? Infinity);
    return sorted.filter((s) => s.key > after).slice(0, limit).map((s) => ({ script_key: s.key, version: 1, title: JSON.stringify(s.title), body: null }));
  };
  const keys = { openJson: (b: string) => JSON.parse(b), sealJson: (v: unknown) => JSON.stringify(v) };
  const cell = { store: { tenantTx: async (_t: string, fn: (t: typeof tx) => unknown) => fn(tx), keys: async () => keys } } as unknown as Cell;
  return { store: new SavedScripts(cell), pages: () => pages };
}
const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `a-report-${String(i).padStart(4, "0")}`, title: `Routine report ${i}` }));

describe("saved-script search ranks the whole book", () => {
  it("finds a script by a distinctive title word after 200 alphabetically earlier keys", async () => {
    const b = book([...filler(250), { key: "zz-fx-check", title: "Reconcile the tenant's quinquennial depreciation schedule" }]);
    expect((await b.store.similar("t1", "company", "quinquennial depreciation")).map((x) => x.key)).toEqual(["zz-fx-check"]);
  });

  it("keeps the best matches across pages, best first, then by key", async () => {
    const b = book([
      ...filler(450),
      { key: "b-cash-usd", title: "Cash in USD" },
      { key: "y-cash-usd-ecb", title: "Cash balance in USD at the ECB rate" },
      { key: "z-cash-usd-ecb-2", title: "Cash balance in USD at the ECB rate" },
    ]);
    const got = await b.store.similar("t1", "company", "cash balance usd ecb rate", 2, 200);
    expect(got.map((x) => [x.key, x.score])).toEqual([["y-cash-usd-ecb", 5], ["z-cash-usd-ecb-2", 5]]);
    expect(b.pages()).toBe(3);                                                   // 453 keys in pages of 200
    const one = book([...filler(450), { key: "y-cash-usd-ecb", title: "Cash balance in USD at the ECB rate" }]);
    await one.store.similar("t1", "company", "cash balance usd ecb rate", 2);
    expect(one.pages()).toBe(1);                                                 // the default page of 500
  });

  it("returns nothing for no words or no match, without failing", async () => {
    const b = book(filler(10));
    expect(await b.store.similar("t1", "company", "a an")).toEqual([]);
    expect(await b.store.similar("t1", "company", "payroll")).toEqual([]);
  });
});
