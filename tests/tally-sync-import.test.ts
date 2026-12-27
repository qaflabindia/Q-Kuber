/**
 * The import path keeps a Tally ledger's identity across files (FIN-MIG-01/02): the service settles each file
 * against the project's earlier ones, reports renames, and the inventory counts vouchers that do not post.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Cell } from "@kuber/core";
import { enrol, startCell } from "./helpers.ts";

const T = "tsync", B = "main", CTRL = "controller:asha";
const clock = { value: "2026-05-02" };
let cell: Cell, stop: () => Promise<void>;
beforeAll(async () => {
  ({ cell, stop } = await startCell(clock));
  await enrol(cell, T, [CTRL]);
  await cell.gl.openBook(T, B, "kaveri", "company", CTRL, { legalEntityId: "kaveri" });
});
afterAll(async () => { await stop?.(); });

const wrap = (body: string) => `<?xml version="1.0"?><ENVELOPE><BODY><IMPORTDATA><REQUESTDATA>${body}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
const led = (name: string, guid: string, parent: string, ob = "") => `<TALLYMESSAGE><LEDGER NAME="${name}"><GUID>${guid}</GUID><PARENT>${parent}</PARENT>${ob ? `<OPENINGBALANCE>${ob}</OPENINGBALANCE>` : ""}</LEDGER></TALLYMESSAGE>`;
const vch = (guid: string, type: string, party: string, flags = "") => `<TALLYMESSAGE><VOUCHER VCHTYPE="${type}"><GUID>${guid}</GUID><DATE>20260405</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${guid}</VOUCHERNUMBER>${flags}` +
  `<ALLLEDGERENTRIES.LIST><LEDGERNAME>${party}</LEDGERNAME><AMOUNT>-500.00</AMOUNT></ALLLEDGERENTRIES.LIST><ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>500.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;

describe("FIN-MIG-01 a renamed ledger and unposted vouchers through the import service", () => {
  it("a rename between two files is reported, keeps one account and party, and the inventory counts excluded vouchers by reason", async () => {
    const m = cell.migration;
    const p = await m.createProject(T, CTRL, { bookId: B, sourceSystem: "tally", cutoff: "2026-03-31", projectId: "ts1" });
    const up = (name: string, body: string) => m.importFile(T, CTRL, p.projectId, { name, content: wrap(body) });
    const first = await up("masters-1.xml", led("Sales", "g-s", "Sales Accounts") + led("Sharma Traders", "g-sh", "Sundry Debtors", "-5000.00"));
    expect(first.renames).toEqual([]);
    const second = await up("masters-2.xml", led("Sales", "g-s", "Sales Accounts") + led("Sharma and Sons", "g-sh", "Sundry Debtors") +
      vch("v1", "Sales", "Sharma and Sons") + vch("v2", "Journal", "Sharma Traders", "<ISOPTIONAL>Yes</ISOPTIONAL>") + vch("v3", "Memorandum", "Sharma and Sons") + vch("v4", "Sales", "Sharma Traders", "<ISCANCELLED>Yes</ISCANCELLED>"));
    expect(second.renames).toEqual([{ key: "Sharma Traders", from: "Sharma Traders", to: "Sharma and Sons" }]);

    const x = await m.extract(T, p.projectId);
    expect(x.accounts.filter((a) => a.guid === "g-sh")).toHaveLength(1);
    expect(x.parties.filter((q) => q.name.startsWith("Sharma"))).toEqual([expect.objectContaining({ key: "Sharma Traders", name: "Sharma and Sons" })]);
    expect(x.openingBalances.filter((b) => b.accountKey === "Sharma Traders")).toHaveLength(1);

    const inv = await m.inventory(T, p.projectId);
    const hist = inv.categories.find((c) => c.category === "history")!.detail as Record<string, unknown>;
    expect(hist).toMatchObject({ vouchers: 4, posting: 1, renames: 1 });
    expect(hist.excluded).toEqual({ optional: { count: 1, amount: "50000" }, memorandum: { count: 1, amount: "50000" }, cancelled: { count: 1, amount: "50000" } });
  });
});
