import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { DEVICE_AUTH_HEADER, signDeviceRequest } from "@kuber/auth/device";
import { canonical, sha256 } from "@kuber/contracts";
import { Conversations } from "../apps/core/src/agent/conversations.ts";
import type { Cell } from "../apps/core/src/cell.ts";

export type ReviewPeriod = {
  month: string; first: string; last: string; supplierPlanId: string; supplierHeld: boolean; salesOpenPaise: string;
};

export async function seedDemoReview(cell: Cell, tenant: string, book: string, owner: string, periods: ReviewPeriod[]) {
  const core = `https://core:${process.env.PORT ?? "8080"}`;
  const invitation = await cell.identity.invite(tenant, owner, {
    role: "staff", principal: "staff:mobile-review", displayName: "Aster field review handset", books: [book],
  });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const pairing = await fetch(`${core}/device/pair`, {
    method: "POST", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId: tenant, code: invitation.token, deviceName: "Aster audit simulator (software)", publicKey: point.toString("base64") }),
  });
  assert.equal(pairing.status, 200, "The mobile simulator paired through the live Core");
  const { deviceId, principal } = await pairing.json() as { deviceId: string; principal: string };
  assert.equal(principal, invitation.principal);

  const conversations = new Conversations(cell);
  const bookUrl = `/v1/tenants/${tenant}/books/${book}`;
  const mobileActivity = [];
  const monthly = [];
  try {
    for (const period of periods) {
      const conversationId = randomUUID();
      const plan = await cell.ops.get(tenant, period.supplierPlanId);
      assert.equal(plan.status, "committed");
      const planData = plan.data as { held: string; posted: string; journalId: string | null };
      const review = {
        month: period.month, from: period.first, through: period.last, conversationId,
        risks: [
          { id: "RISK-002", category: "Customer collections", owner: "Credit control", status: "monitoring", exposurePaise: period.salesOpenPaise,
            source: { book, ledgerAccount: "DEBTORS", asOf: period.last }, action: "Review partial payments against open customer invoices" },
          { id: "RISK-004", category: "Supplier invoice matching", owner: "Procurement", status: period.supplierHeld ? "open" : "cleared",
            exposurePaise: planData.held, source: { planId: plan.planId, journalId: planData.journalId },
            action: period.supplierHeld ? "Confirm the price change and obtain checker approval before release" : "File the matched order, receipt, and supplier invoice" },
        ],
      };
      const turns = [
        { question: `${period.month} finance controls | Review Aster's customer and supplier positions through ${period.last}`,
          reply: `Synthetic review note. External sales receivables carry forward at INR ${inrMinor(period.salesOpenPaise)}. Credit control is tracking partial payments.` },
        { question: "Did the supplier invoice pass the order, receipt and price checks?",
          reply: `Synthetic review note. ${plan.title}. Posted INR ${inrMinor(planData.posted)} and held INR ${inrMinor(planData.held)}. ${review.risks[1]!.action}.`,
          refs: { plans: [plan.planId], outcome: plan.status } },
        { question: "How can I tie the mobile review to the books?",
          reply: `Synthetic review note. Compare the signed mobile client's trial balance as of ${period.last} with the same-date company report. Use Purchasing to follow the plan reference.` },
        { question: "What should the next reviewer check?",
          reply: "Synthetic review note. Reconcile the closing debtor balance, review the supplier disposition, and open the journal evidence before signing off.",
          refs: { plans: [plan.planId], outcome: "review_recorded" } },
      ];
      for (const turn of turns) await conversations.append(tenant, book, owner, conversationId, turn);
      monthly.push(review);

      const path = `${bookUrl}/reports/trial-balance?asOf=${period.last}`;
      const assertion = await signDeviceRequest(deviceId, (payload) => sign("sha256", payload, privateKey), {
        method: "GET", path, tenant, principal,
      });
      const response = await fetch(`${core}${path}`, { headers: { [DEVICE_AUTH_HEADER]: assertion }, signal: AbortSignal.timeout(15_000) });
      assert.equal(response.status, 200, `Mobile trial balance for ${period.month}`);
      const body = await response.json() as { rows: { accountId?: string; section?: string; amount: string }[] };
      const statement = await cell.reporting.trialBalance(tenant, book, period.last, { freshness: "require" });
      assert.deepEqual(body.rows, statement.rows.map((row) => ({ ...row, amount: row.amount.toString() })), "Mobile/BFF report basis differs");
      mobileActivity.push({
        client: "paired software P-256 simulator", deviceId, principal, method: "GET", path,
        effectiveAsOf: period.last, capturedAt: new Date().toISOString(), httpStatus: response.status,
        responseRowsHash: sha256(canonical(body.rows)),
        rows: body.rows.length, totalDebitsPaise: statement.totals["Total debits"]!.toString(), totalCreditsPaise: statement.totals["Total credits"]!.toString(),
      });
    }
  } finally {
    await cell.identity.revokeDevice(tenant, owner, deviceId, { anyMember: true });
  }

  const identity = (await cell.store.readStream(tenant, `${tenant}/identity`))
    .filter((event) => (event.type === "DeviceRegistered" || event.type === "DeviceRevoked")
      && (event.data as { deviceId: string }).deviceId === deviceId)
    .map(({ eventId, type, streamVersion, recordedAt }) => ({ eventId, type, streamVersion, recordedAt }));
  assert.deepEqual(identity.map((event) => event.type), ["DeviceRegistered", "DeviceRevoked"]);
  return { monthly, mobileActivity, deviceLifecycle: identity };
}

function inrMinor(paise: string) {
  const amount = BigInt(paise);
  const absolute = amount < 0n ? -amount : amount;
  return `${amount < 0n ? "-" : ""}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
}
