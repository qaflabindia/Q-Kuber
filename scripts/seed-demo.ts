/** Write only through the platform's domain services. The running Core relays and projects events via NATS. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { draftProfile, stableId, type Account, type Line } from "@kuber/contracts";
import { LocalFileKms } from "@kuber/crypto";
import { BILL_DIM } from "@kuber/gl";
import { financialYear } from "@kuber/ops";
import { GRNI, GST_INPUT } from "@kuber/purchasing";
import { INVENTORY, COGS } from "@kuber/stock";
import { Cell, requiredMigrationIds } from "../apps/core/src/cell.ts";
import { demoOptions, demoPeriods, gratuityWorking } from "./demo-fixture.ts";
import { seedDemoReview, type ReviewPeriod } from "./demo-review.ts";
import { DemoApprovals } from "./demo-approvals.ts";
import { createDemoPasskey, registrationResponse } from "./demo-passkey.ts";
import { cbor } from "../tests/helpers.ts";

const { from, to, seed } = demoOptions(process.argv.slice(2));
const periods = demoPeriods(from, to, seed);
const suffix = randomBytes(6).toString("hex");
const parent = `demo-aster-${suffix}`;
const subsidiary = `demo-aster-field-${suffix}`;
const owner = "superuser:maya";
const controller = "controller:arjun";
const treasurer = "treasurer:leela";
const auditor = "auditor:isha";
const warehouse = "staff:dev";
const book = "company";
const group = "aster";
const consolidationBook = "group";
const framework = "Ind AS";
const workspaceNames = { parent: "Aster Process Systems Pvt Ltd", subsidiary: "Aster Field Services Pvt Ltd" };
// The fixture models an existing group. Ledger entries on 'from' bring its opening balances
// into the demo window; ownership predates the window and does not require a stub-period pack.
const acquisitionDate = financialYear(from, 4).from;
const rupees = (value: number) => BigInt(value) * 100n;
const line = (accountId: string, amount: bigint, partyId?: string, icRef?: string): Line => ({
  accountId, amount: amount.toString(), dimensions: icRef ? { ic_ref: icRef } : {}, ...(partyId ? { partyId } : {}),
});

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Run the demo inside Kuber Core.`);
  return value;
};
const webOrigin = env("WEBAUTHN_ORIGIN").split(",")[0]!.trim();
const localOrigin = process.env.KUBER_DEMO_LOCAL_ORIGIN;
if (localOrigin && (!/^http:\/\/localhost:\d{1,5}$/.test(localOrigin) || localOrigin !== webOrigin
    || (process.env.WEBAUTHN_RP_ID ?? "localhost") !== "localhost")) {
  throw new Error("The local demo passkey requires Core and the browser to use the same localhost origin.");
}
console.error(`Seeding ${parent} and ${subsidiary} for ${from} through ${to}, seed ${seed}`);
const cell = await Cell.start({
  databaseUrl: env("DATABASE_URL"), systemDatabaseUrl: env("SYSTEM_DATABASE_URL"),
  cellId: env("CELL_ID"), kms: LocalFileKms.load(env("KUBER_MASTER_KEY_FILE")),
  policyDir: env("POLICY_DIR"), clock: () => to,
  ...(localOrigin ? { identity: { origins: [localOrigin] } } : {}),
});
const approvals = new DemoApprovals(cell, owner, env("CORE_AUTH_SECRET"), webOrigin);

const balances = new Map<string, Map<string, bigint>>();
const accounts = [
  ["PRODUCT", "Industrial equipment sales", "income", "PL.revenue"],
  ["SERVICE", "Maintenance and calibration revenue", "income", "PL.revenue"],
  ["RECHARGE", "Group engineering and IT services", "income", "PL.revenue"],
  ["SERVICEEXP", "Engineering and IT subcontracting", "expense", "PL.other_expenses"],
  ["WAGES", "Salaries and wages", "expense", "PL.employee_benefits"],
  ["RENT", "Warehouse and workshop rent", "expense", "PL.other_expenses"],
  ["GRATEXP", "Gratuity expense – first recognition", "expense", "PL.employee_benefits"],
  ["GRATPROV", "Employee gratuity obligation", "liability", "BS.provisions"],
] as const;

async function openCompany(tenant: string, entity: string) {
  for (const [principal, displayName] of [[owner, "Maya Sen"], [controller, "Arjun Rao"], [treasurer, "Leela Shah"], [auditor, "Isha Menon"], [warehouse, "Dev Kulkarni"]] as const) {
    await cell.identity.addMember(tenant, "operator:demo-seed", { principal, displayName });
  }
  const isParent = tenant === parent;
  const profile = draftProfile(isParent ? "trading" : "service", "IN", isParent ? workspaceNames.parent : workspaceNames.subsidiary);
  await cell.identity.setOrganisation(tenant, owner, {
    ...profile,
    reporting: { ...profile.reporting, framework, booksBeginOn: from },
    modules: [...profile.modules!, "group"],
  }, 0);
  await cell.gl.openBook(tenant, book, entity, "company", owner, { legalEntityId: entity, framework });
  for (const [accountId, name, nature, taxonomyTag] of accounts) {
    const account: Account = { accountId, name, nature, taxonomyTag, isControl: false, isGroupAccount: false, isContra: false, isCashLike: false, requiredDims: [] };
    await cell.gl.execute(tenant, book, { kind: "AddAccount", account }, { principal: owner });
  }
  balances.set(tenant, new Map());
}

function track(tenant: string, lines: Line[]) {
  const expected = balances.get(tenant)!;
  for (const row of lines) expected.set(row.accountId, (expected.get(row.accountId) ?? 0n) + BigInt(row.amount));
}

async function post(tenant: string, date: string, reference: string, narration: string, lines: Line[], voucherType = "journal") {
  assert.ok(date >= from && date <= to);
  let journalId: string;
  // Opening balances and the test suspense item use the fixture's ledger entry paths.
  if (voucherType === "opening" || lines.some((row) => row.accountId === "SUSPENSE")) {
    journalId = stableId("demo-journal", `${tenant}/${reference}`);
    await cell.gl.execute(tenant, book, { kind: "PostJournal", journalId, txnDate: date, narration, voucherType, lines }, { principal: controller });
  } else {
    const voucher = await plan(tenant, book, "journal", {
      voucherType, date, narration, reference,
      lines: lines.map((row) => {
        const amount = BigInt(row.amount);
        const absolute = amount < 0n ? -amount : amount;
        return { account: row.accountId, party: row.partyId, dimensions: row.dimensions,
          [amount > 0n ? "debit" : "credit"]: `${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}` };
      }),
    });
    assert.equal(voucher.journals.length, 1);
    journalId = voucher.journals[0]!.journalId;
  }
  track(tenant, lines);
  return journalId;
}

async function plan(tenant: string, targetBook: string, operation: string, input: unknown, maker = controller) {
  const p = await cell.ops.plan(tenant, targetBook, maker, operation, input);
  assert.ok(!p.blocked, `${operation}: ${JSON.stringify(p.checks.filter((c) => !c.ok))}`);
  await approvals.commit(tenant, p);
  return p;
}

async function groupData(operation: string) {
  const p = await cell.ops.plan(parent, consolidationBook, auditor, operation, { periodEnd: to });
  assert.ok(!p.blocked, `${operation}: ${JSON.stringify(p.checks.filter((c) => !c.ok))}`);
  return p.data;
}

async function certifyLocal(tenant: string) {
  const snapshot = await cell.reporting.certify(tenant, book, "trial-balance", { asOf: to }, owner, { freshness: "wait", timeoutMs: 90_000 });
  assert.equal(await cell.gl.verify(tenant, book, { full: true }), null);
  assert.equal((await cell.reporting.getSnapshot(tenant, snapshot.snapshotId))?.verified, true);
  const reported = new Map(snapshot.statement.rows.map((row) => [row.accountId, BigInt(row.amount) * (row.section === "Dr" ? 1n : -1n)]));
  assert.equal([...reported.values()].reduce((total, amount) => total + amount, 0n), 0n);
  for (const [account, amount] of balances.get(tenant)!) assert.equal(reported.get(account) ?? 0n, amount, `${tenant}/${account}`);
  await cell.reporting.certify(tenant, book, "profit-and-loss", { from, to }, owner);
  await cell.reporting.certify(tenant, book, "balance-sheet", { asOf: to }, owner);
  return snapshot.snapshotId;
}

try {
  await openCompany(parent, "aster-systems");
  await openCompany(subsidiary, "aster-field");
  await approvals.enrol(parent);
  await approvals.enrol(subsidiary);
  for (const [tenant, entityId, partyId, name, kind] of [
    [parent, "aster-systems", "rivergate", "Rivergate Process Works Pvt Ltd", "customer"],
    [parent, "aster-systems", "copperleaf", "Copperleaf Automation LLP", "customer"],
    [parent, "aster-systems", "bluepeak", "Bluepeak Cooling Systems Ltd", "customer"],
    [parent, "aster-systems", "vectra", "Vectra Sensor Components LLP", "vendor"],
    [parent, "aster-systems", "ic-field", "Aster Field Services Pvt Ltd", "customer"],
    [subsidiary, "aster-field", "ic-parent", "Aster Process Systems Pvt Ltd", "vendor"],
  ] as const) await cell.parties.register(tenant, controller, { entityId, partyId, name, kind, effectiveFrom: from, terms: { creditDays: 30 } });

  await post(parent, from, "SHARE-P", "Opening capital – 800,000 ordinary shares at ₹10 par", [
    line("BANK", rupees(8_000_000)), line("CAPITAL", -rupees(8_000_000)),
  ], "opening");
  await post(subsidiary, from, "SHARE-S", "Opening capital – 100,000 ordinary shares at ₹10 par", [
    line("BANK", rupees(1_000_000)), line("CAPITAL", -rupees(1_000_000)),
  ], "opening");
  await post(parent, from, "ACQ-FIELD", "Opening investment – 80% of Aster Field Services ordinary shares", [
    line("INVEST", rupees(800_000)), line("BANK", -rupees(800_000)),
  ], "opening");

  await cell.stock.setLocation(parent, book, controller, { locationId: "blr", name: "Bengaluru dispatch warehouse", active: true });
  const item = await cell.stock.setItem(parent, book, controller, {
    itemId: "ps-210", name: "PS-210 pressure sensor assembly", baseUnit: "each", units: [{ unit: "case", factor: "10" }],
    method: "fifo", inventoryAccount: INVENTORY, cogsAccount: COGS, batchTracked: false, category: "stock_in_trade", active: true,
  });
  await cell.sales.setSettings(parent, book, controller, {
    legalName: "Aster Process Systems Pvt Ltd", stateCode: "29", gstin: "29AAACK1234A1Z1",
    invoicePrefix: "APS", creditNotePrefix: "CN", einvoice: false, receivableAccount: "DEBTORS", revenueAccount: "PRODUCT", roundOff: false, hsnDigits: 4,
  });
  const shares = await cell.investments.setInstrument(parent, book, treasurer, {
    name: "Northstar Grid Components equity (synthetic)", isin: null, kind: "equity", classification: "fvtpl", term: "current",
    holder: "Aster Process Systems Pvt Ltd", custodian: "Demo Securities Custody", account: "DEMO-DMAT-01",
    priceSource: "Synthetic market close", closedOn: null, maxPriceAgeDays: 5,
  });
  await plan(parent, book, "buy_investment", {
    instrumentId: shares.instrumentId, quantity: "350", amount: "129500", date: from, bankAccountId: "BANK",
  }, treasurer);
  const expectedBank = balances.get(parent)!;
  expectedBank.set("BANK", expectedBank.get("BANK")! - rupees(129_500));

  let onHand = 0;
  let inventoryPaise = 0n;
  let heldSupplierPlan = "";
  let unpaidSales = 0n;
  const reviewPeriods: ReviewPeriod[] = [];
  for (const p of periods) {
    const ref = p.month.replace("-", "");
    const quantity = String(p.receipt);
    const purchasePrice = String(p.unitCost);
    const purchaseValue = rupees(p.receipt * p.unitCost);
    const order = await cell.purchasing.setOrder(parent, book, warehouse, {
      partyId: "vectra", number: `PO-${ref}`, date: p.first, currency: "INR", creditDays: 30,
      freight: "0", freightAccount: null, note: "Monthly sensor assembly replenishment",
      tolerance: { basis: "unit", priceBp: 100, priceAbs: "100", overReceiptBp: 0 },
      lines: [{ lineNo: 1, itemId: item.itemId, description: item.name, account: null, location: "blr", qty: quantity,
        unit: "each", price: purchasePrice, taxRateBp: 1800, varianceAccount: null }],
    });
    await cell.purchasing.decideOrder(parent, book, controller, order.poId, true, "Approved warehouse replenishment");
    await plan(parent, book, "receive_goods", { poId: order.poId, date: p.first, receiver: "Dispatch warehouse",
      evidence: `GRN-${ref}`, lines: [{ lineNo: 1, received: quantity, accepted: quantity }] });
    track(parent, [line(INVENTORY, purchaseValue), line(GRNI, -purchaseValue)]);
    const hold = p.last === to;
    const billedPrice = hold ? p.unitCost + 100 : p.unitCost;
    const billedTaxRupees = p.receipt * billedPrice * 18 / 100;
    const bill = await plan(parent, book, "match_supplier_invoice", {
      poId: order.poId, number: `VSC-${ref}`, date: p.last,
      lines: [{ lineNo: 1, qty: quantity, price: String(billedPrice), tax: billedTaxRupees.toFixed(2) }],
    });
    const match = bill.data as { posted: string; heldLines: number[] };
    if (hold) {
      assert.deepEqual(match.heldLines, [1]);
      assert.equal(match.posted, "0");
      heldSupplierPlan = bill.planId;
    } else {
      const tax = purchaseValue * 18n / 100n;
      const due = purchaseValue + tax;
      assert.equal(match.posted, due.toString());
      track(parent, [line(GRNI, purchaseValue), line(GST_INPUT, tax), line("CREDITORS", -due)]);
    }

    const keep = Math.ceil(p.receipt / 4);
    const issue = onHand + p.receipt - keep;
    const salesQty = [Math.floor(issue / 3), Math.floor(issue / 3), issue - 2 * Math.floor(issue / 3)];
    const closingInventory = rupees(keep * p.unitCost);
    const costOfSales = inventoryPaise + purchaseValue - closingInventory;
    track(parent, [line(INVENTORY, -costOfSales), line(COGS, costOfSales)]);
    for (const [i, party] of ["rivergate", "copperleaf", "bluepeak"].entries()) {
      const sold = salesQty[i]!;
      const netRupees = p.invoices[i]!;
      const price = Math.ceil(netRupees / sold);
      const net = rupees(netRupees);
      const tax = net * 18n / 100n;
      const due = net + tax;
      const paid = due * BigInt([100, 82, 55][i]!) / 100n;
      const interstate = i === 1;
      const invoice = await plan(parent, book, "issue_sales_invoice", {
        partyId: party, date: p.first, placeOfSupply: interstate ? "27" : "29", reference: `CUSTOMER-PO-${ref}-0${i + 1}`,
        lines: [{ itemId: item.itemId, description: item.name, hsn: "9026", qty: String(sold), price: String(price),
          discount: String(price * sold - netRupees), gstRate: "18", location: "blr" }],
      });
      const sales = invoice.data as { number: string; journalId: string; total: string };
      assert.equal(sales.total, due.toString());
      const taxLines = interstate ? [line("IGSTOUT", -tax)] : [line("CGSTOUT", -tax / 2n), line("SGSTOUT", -tax / 2n)];
      track(parent, [line("DEBTORS", due, party), line("PRODUCT", -net), ...taxLines]);
      await post(parent, p.last, `RCPT-${sales.number}`, `NEFT receipt against ${sales.number}`, [
        line("BANK", paid), { ...line("DEBTORS", -paid, party), dimensions: { [BILL_DIM]: sales.journalId } },
      ], "receipt");
      unpaidSales += due - paid;
    }
    await post(parent, p.last, `PAY-${ref}`, "Operations and engineering payroll", [line("WAGES", rupees(p.parentPayroll)), line("BANK", -rupees(p.parentPayroll))]);
    await post(parent, p.last, `RENT-${ref}`, "Warehouse lease and service charges", [line("RENT", rupees(p.rent)), line("BANK", -rupees(p.rent))]);
    await post(subsidiary, p.last, `SERVICE-${ref}`, "Quarterly maintenance contracts and site calibration receipts", [line("BANK", rupees(p.serviceRevenue)), line("SERVICE", -rupees(p.serviceRevenue))]);
    await post(subsidiary, p.last, `PAY-${ref}`, "Field technicians and dispatch payroll", [line("WAGES", rupees(p.subsidiaryPayroll)), line("BANK", -rupees(p.subsidiaryPayroll))]);

    const intercompany = `IC-${ref}`;
    await post(parent, p.last, intercompany, "Engineering and systems support recharge to Field Services", [
      line("DEBTORS", rupees(p.recharge), "ic-field", intercompany), line("RECHARGE", -rupees(p.recharge)),
    ]);
    await post(subsidiary, p.last, intercompany, "Engineering and systems support recharge from parent", [
      line("SERVICEEXP", rupees(p.recharge)), line("CREDITORS", -rupees(p.recharge), "ic-parent", intercompany),
    ]);

    onHand = keep;
    inventoryPaise = closingInventory;
    reviewPeriods.push({ month: p.month, first: p.first, last: p.last, supplierPlanId: bill.planId, supplierHeld: hold, salesOpenPaise: unpaidSales.toString() });
    assert.ok((await cell.stock.movement(parent, book, auditor, p.first, p.last)).items.every((x) => x.ties));
    console.error(`Posted activity through ${p.last}`);
  }

  await cell.investments.recordPrices(parent, book, treasurer, [{
    instrumentId: shares.instrumentId, date: to, price: "398.50", source: "Synthetic market close",
  }]);
  await plan(parent, book, "revalue_investments", { asOf: to, instrumentId: shares.instrumentId }, treasurer);
  const holdings = await cell.investments.view(parent, book, auditor, from, to);
  const holding = holdings.instruments.find((i) => i.instrumentId === shares.instrumentId);
  assert.equal(holding?.quantity, "350");
  assert.equal(holding?.carrying, "13947500");
  assert.equal(holding?.ties, true);
  const inventory = await cell.stock.view(parent, book, auditor, to);
  const sales = await cell.sales.view(parent, book, auditor, from, to);
  assert.equal(sales.invoices.length, periods.length * 3);
  assert.equal(sales.totals.open, unpaidSales.toString());
  assert.equal(inventory.ties, true);
  assert.equal(inventory.items[0]?.qty, String(onHand));
  assert.equal(inventory.totals.value, inventoryPaise.toString());

  const actuarial = gratuityWorking(to, seed);
  const gratuityJournal = await post(parent, to, "ACT-GRAT", "Recognise unfunded gratuity obligation – actuarial working ACT-GRAT", [
    line("GRATEXP", BigInt(actuarial.liabilityPaise)), line("GRATPROV", -BigInt(actuarial.liabilityPaise)),
  ]);
  const suspenseJournal = await post(parent, to, "RISK-001", "Unmatched bank debit – temporary suspense pending supplier evidence", [
    line("SUSPENSE", rupees(18_750)), line("BANK", -rupees(18_750)),
  ]);
  const snapshots = { parent: await certifyLocal(parent), subsidiary: await certifyLocal(subsidiary) };

  await cell.consolidation.defineGroup(parent, owner, { groupId: group, name: "Aster Process Systems Group", bookId: consolidationBook, parentEntityId: "aster-systems" });
  const groupPlan = (op: string, input: unknown) => plan(parent, consolidationBook, op, input);
  await groupPlan("group_structure", { entities: [
    { entityId: "aster-systems", name: "Aster Process Systems Pvt Ltd", bookId: book, linkedTenant: null, functionalCurrency: "INR" },
    { entityId: "aster-field", name: "Aster Field Services Pvt Ltd", bookId: null, linkedTenant: subsidiary, functionalCurrency: "INR" },
  ] });
  await groupPlan("group_ownership", { parentEntityId: "aster-systems", childEntityId: "aster-field", effectiveFrom: acquisitionDate,
    ownershipBp: 8000, votingBp: 8000, control: "control", method: "full", acquisition: {
      date: acquisitionDate, costPaise: rupees(800_000).toString(), investmentAccount: "INVEST",
      equity: [{ accountId: "CAPITAL", amountPaise: rupees(1_000_000).toString() }],
    } });
  await groupPlan("group_ic_link", { entityId: "aster-systems", partyId: "ic-field", counterpartyEntityId: "aster-field" });
  const { linkId } = await cell.consolidation.links.request(parent, owner, { subsidiaryTenant: subsidiary, groupId: group, entityId: "aster-field" });
  await cell.consolidation.links.accept(subsidiary, owner, linkId);
  const pack = await cell.consolidation.links.publish(subsidiary, owner, linkId, { bookId: book, periodEnd: to, icParties: { "ic-parent": "aster-systems" } });
  assert.equal((await cell.consolidation.links.open(parent, pack.packId)).available, true);
  const consolidation = await groupPlan("consolidate", { periodEnd: to });
  await groupPlan("certify_group", { periodEnd: to });
  assert.equal(await cell.gl.verify(parent, consolidationBook, { full: true }), null);
  const groupBalance = await groupData("group_balance_sheet") as { check: string; nci: string };
  const groupTrialBalance = await groupData("group_trial_balance") as { trialBalance: { accountId: string; consolidated: string }[]; excluded: unknown[] };
  const groupProfit = await groupData("group_pnl") as { profit: string; owners: string; nci: string };
  const subsidiaryProfit = periods.reduce((amount, p) => amount + rupees(p.serviceRevenue - p.subsidiaryPayroll - p.recharge), 0n);
  assert.equal(groupBalance.check, "0");
  assert.equal(groupProfit.nci, (subsidiaryProfit / 5n).toString());
  assert.equal(groupBalance.nci, (rupees(200_000) + subsidiaryProfit / 5n).toString());
  assert.equal(BigInt(groupProfit.owners) + BigInt(groupProfit.nci), BigInt(groupProfit.profit));
  assert.deepEqual(groupTrialBalance.excluded, []);
  assert.equal(groupTrialBalance.trialBalance.reduce((sum, row) => sum + BigInt(row.consolidated), 0n), 0n);
  assert.equal(groupTrialBalance.trialBalance.find((row) => row.accountId === "BS.trade_receivables")?.consolidated, unpaidSales.toString());
  const closes = await cell.consolidation.closes(parent, group);
  assert.equal(closes.filter((row) => row.period_end === to).length, 1);
  assert.equal((await cell.consolidation.reproduce(parent, closes[0]!.snapshot_id)).matches, true);

  // The Combined Reporting page shows the two certified source books before group eliminations.
  const inputs = await Promise.all([
    { tenant: parent, sourceId: "aster-systems", snapshotId: snapshots.parent },
    { tenant: subsidiary, sourceId: "aster-field", snapshotId: snapshots.subsidiary },
  ].map(async ({ tenant, sourceId, snapshotId }) => {
    const snapshot = await cell.reporting.getSnapshot(tenant, snapshotId);
    assert.ok(snapshot?.verified);
    return { kind: "entity" as const, sourceId, snapshotId, snapshotHash: snapshot.contentHash, periodEnd: to,
      balances: snapshot.statement.rows.map((row) => {
        assert.ok(row.accountId);
        return { accountId: row.accountId, amountPaise: (BigInt(row.amount) * (row.section === "Dr" ? 1n : -1n)).toString() };
      }) };
  }));
  const stepId = "combined-company-books";
  const combined = await cell.consolidation.recordReportingStep(parent, owner, { stepId, groupId: group, periodEnd: to, inputs });
  assert.equal((await cell.consolidation.reportingStep(parent, stepId))?.verified, true);
  assert.equal(combined.step.output.reduce((sum, row) => sum + BigInt(row.amountPaise), 0n), 0n);

  const evidenceDeadline = Date.now() + 90_000;
  const findSuspense = async () => (await cell.agent.suspense.list(parent, book, { status: "open", asOf: to }))
    .find((item) => item.journalId === suspenseJournal);
  let [evidence, suspense] = await Promise.all([cell.evidence.find(parent, suspenseJournal), findSuspense()]);
  while ((!evidence.length || !suspense) && Date.now() < evidenceDeadline) {
    await delay(500);
    [evidence, suspense] = await Promise.all([cell.evidence.find(parent, suspenseJournal), findSuspense()]);
  }
  const riskEvidence = evidence.find((record) => record.verified.recordHash && record.verified.citations);
  assert.ok(riskEvidence, "Expected hash-verified suspense audit evidence");
  assert.equal(suspense?.amount, rupees(18_750).toString(), "Expected native suspense case");
  await cell.reporting.trialBalance(parent, consolidationBook, to, { freshness: "wait", timeoutMs: 90_000 });

  const risks = [
    { id: "RISK-001", identifiedOn: to, category: "Cash and controls", owner: "Treasury", likelihood: 3, impact: 3,
      status: "open", description: "Unmatched ₹18,750 bank debit", response: "Obtain remittance advice before releasing suspense", journalId: suspenseJournal, evidenceId: riskEvidence.evidenceId },
    { id: "RISK-002", identifiedOn: to, category: "Credit", owner: "Credit control", likelihood: 3, impact: 4,
      status: "monitoring", description: "Partial customer settlements leave receivables outstanding", response: "Review ageing weekly and follow up with customer accounts payable" },
    { id: "RISK-003", identifiedOn: to, category: "Employee benefits", owner: "Financial control", likelihood: 2, impact: 4,
      status: "mitigating", description: "Unfunded gratuity is sensitive to wage inflation", response: "Review discount/salary sensitivities with the board", journalId: gratuityJournal },
    { id: "RISK-004", identifiedOn: to, category: "Purchasing", owner: "Procurement", likelihood: 3, impact: 2,
      status: "open", description: "Latest supplier invoice held for a price variance", response: "Confirm revised unit price with the buyer", planId: heldSupplierPlan },
  ].map((risk) => ({ ...risk, score: risk.likelihood * risk.impact }));
  const review = await seedDemoReview(cell, parent, book, owner, reviewPeriods);
  await approvals.revoke();
  const localPasskey = localOrigin ? createDemoPasskey() : undefined;
  if (localOrigin && localPasskey) {
    const { token } = await cell.identity.recover(parent, "operator:demo-seed", owner, {
      reason: "Register the local demo browser launcher's passkey", revokeExisting: false,
    });
    const options = await cell.identity.registrationOptions(parent, { enrolment: token });
    const response = registrationResponse(localPasskey, localOrigin, options.challenge, cbor);
    assert.equal((await cell.identity.register(parent, { enrolment: token, response })).principal, owner);
  }
  const enrolment = [];
  for (const tenant of [parent, subsidiary]) {
    for (const principal of [owner, controller, auditor]) {
      enrolment.push({ tenant, ...await cell.identity.recover(tenant, "operator:demo-seed", principal, {
        reason: "Initial passkey enrolment for a synthetic demonstration workspace", ttlHours: 72, revokeExisting: false,
      }) });
    }
  }
  console.log(JSON.stringify({
    company: "Aster Process Systems Group", workspaceNames,
    tenants: { parent, subsidiary }, books: { company: book, consolidated: consolidationBook }, group, framework, from, to, seed,
    shareCapital: { parentShares: 800_000, subsidiaryShares: 100_000, parentHeldSubsidiaryShares: 80_000, parRupees: 10, acquisitionDate },
    migrationIds: requiredMigrationIds(), snapshots, pack, groupClose: closes[0], consolidationRun: consolidation.data, combinedReporting: combined.record,
    checks: { groupBalance, groupTrialBalance, groupProfit, inventory: inventory.totals, listedEquity: holding, sales: sales.totals,
      suspenseAuditHash: riskEvidence.recordHash, bookChainsVerified: true },
    actuarial: { ...actuarial, journalId: gratuityJournal }, risks, review, enrolment, approvalProfile: "demo-webauthn",
    ...(localPasskey ? { localAccess: { origin: localOrigin, passkey: localPasskey } } : {}),
  }, null, 2));
  console.error(`Verified ${parent}/${consolidationBook}, linked pack, ledger balances, stock FIFO, share valuation, and audit evidence.`);
} catch (error) {
  console.error(`Seed stopped. Its isolated demo workspaces are ${parent} and ${subsidiary}. A new attempt generates a fresh pair.`);
  throw error;
} finally {
  try { await approvals.revoke(); } finally { await cell.close(); }
}
