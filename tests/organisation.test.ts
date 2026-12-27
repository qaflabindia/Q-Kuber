/**
 * Organisation settings and the seat licence: the shared catalogue (types, frameworks by territory,
 * finance modules and their dependencies), the sealed, versioned profile with role checks, and seat
 * enforcement when people are invited, added, redeem an invitation or change into a seat-taking role.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Cell } from "@kuber/core";
import { buildServer } from "@kuber/core";
import {
  FRAMEWORK_LABELS, FINANCE_MODULES, MODULE_IDS, ORG_TYPE_IDS, TYPE_DEFAULT_MODULES, draftProfile, frameworksFor, moduleEnabled, moduleProblems,
  OrganisationProfile, profileProblems, seatsFree, statementTitles, suggestFramework, withDependencies,
} from "@kuber/contracts";
import { FRAMEWORKS } from "../modules/reporting/src/fin/mapping.ts";
import { CORE_AUTH_SECRET, enrol, signedInject, startCell } from "./helpers.ts";

describe("organisation catalogue", () => {
  it("framework labels are the reporting layer's own labels", () => {
    expect([...FRAMEWORK_LABELS].sort()).toEqual(FRAMEWORKS.map((f) => f.label).sort());
  });

  it("territory decides the frameworks offered and the default", () => {
    expect(frameworksFor("IN")).toEqual(["AS (ICAI)", "Ind AS", "IFRS"]);
    expect(frameworksFor("gb")).toEqual(["UK GAAP", "IFRS"]);
    expect(suggestFramework("US")).toBe("US GAAP");
    expect(suggestFramework("SG")).toBe("IFRS");
  });

  it("every business type starts with cost accounting and profitability; the type adds what it implies", () => {
    for (const t of ["trading", "manufacturing", "service", "nonprofit", "government"] as const)
      expect(TYPE_DEFAULT_MODULES[t]).toEqual(expect.arrayContaining(["cost_accounting", "profitability"]));
    expect(TYPE_DEFAULT_MODULES.trading).toEqual(expect.arrayContaining(["trade", "stock"]));
    expect(TYPE_DEFAULT_MODULES.manufacturing).toEqual(expect.arrayContaining(["bill_of_materials", "stock"]));
    expect(TYPE_DEFAULT_MODULES.nonprofit).toContain("fund_accounting");
    // Each type's defaults satisfy their own dependencies.
    for (const t of ORG_TYPE_IDS) expect(moduleProblems(TYPE_DEFAULT_MODULES[t])).toEqual([]);
  });

  it("dependencies are added on request and reported, never fixed silently", () => {
    expect(withDependencies(["bill_of_materials"])).toEqual(["cost_accounting", "stock", "bill_of_materials"]);
    expect(withDependencies(["trade"])).toEqual(["stock", "trade"]);
    expect(moduleProblems(["trade"])).toEqual(["Trade needs Stock"]);
    expect(moduleProblems(["bogus"])).toEqual(["unknown module bogus"]);
    expect(FINANCE_MODULES.every((m) => m.needs.every((n) => (MODULE_IDS as readonly string[]).includes(n)))).toBe(true);
  });

  it("a workspace with no saved profile keeps every built module and none of the planned ones", () => {
    expect(moduleEnabled(null, "cost_accounting")).toBe(true);
    expect(moduleEnabled(null, "branches")).toBe(true);
    expect(moduleEnabled(null, "stock")).toBe(true);
    expect(moduleEnabled(null, "trade")).toBe(true);                 // sales invoicing built 3 November 2026
    expect(moduleEnabled(null, "bill_of_materials")).toBe(true);     // finished goods built 3 November 2026
    expect(FINANCE_MODULES.filter((m) => m.status === "planned")).toEqual([]);
    expect(moduleEnabled({ modules: ["trade"] }, "trade")).toBe(true);
    expect(moduleEnabled({ modules: [] }, "cost_accounting")).toBe(false);
  });

  it("checks Indian registration numbers and that each GSTIN carries the PAN", () => {
    const p = OrganisationProfile.parse({ ...draftProfile("trading", "IN", "Asha Traders Private Limited"),
      registration: { taxId: "AAACA1234A", tan: "BLRA12345B", companyNumber: "U51909KA2020PTC123456", gstins: [{ state: "Karnataka", gstin: "29AAACA1234A1Z5" }] } });
    expect(profileProblems(p)).toEqual([]);
    const bad = OrganisationProfile.parse({ ...draftProfile("trading", "IN", "Asha Traders"),
      registration: { taxId: "AAACA1234", gstins: [{ state: "Karnataka", gstin: "29AAACB9999B1Z5" }, { state: "Kerala", gstin: "32XX" }] } });
    expect(profileProblems(bad)).toEqual(expect.arrayContaining([
      "PAN must look like AAAPA1234A", "GSTIN 29AAACB9999B1Z5 does not carry the PAN AAACA1234", "GSTIN 32XX is not a valid GSTIN"]));
  });

  it("refuses a framework the territory does not offer", () => {
    const p = OrganisationProfile.parse({ ...draftProfile("service", "US", "Acme Inc"), reporting: { territory: "US", framework: "Ind AS", fiscalYearStartMonth: 1 } });
    expect(profileProblems(p)[0]).toMatch(/Ind AS is not offered for territory US/);
  });

  it("not-for-profit statements carry their own titles", () => {
    expect(statementTitles("nonprofit")).toEqual({ balanceSheet: "Statement of Affairs", profitAndLoss: "Income and Expenditure Account" });
    expect(statementTitles("trading").balanceSheet).toBe("Balance sheet");
  });
});

let cell: Cell, stop: () => Promise<void>, app: FastifyInstance, send: ReturnType<typeof signedInject>;
const T = "organisation-test";
const P = { root: "superuser:root", admin: "admin:asha", controller: "controller:cara", staff: "staff:pia" };

beforeAll(async () => {
  ({ cell, stop } = await startCell({ value: "2026-11-01" }));
  await enrol(cell, T, [P.root, P.admin, P.controller, P.staff]);
  app = buildServer(cell, { auth: { secret: CORE_AUTH_SECRET } });
  send = signedInject(app);
});
afterAll(async () => { await app.close(); await stop(); });

describe("organisation profile", () => {
  const profile = () => ({ ...draftProfile("manufacturing", "IN", "Kaveri Components Private Limited"),
    registration: { taxId: "AAACK1234K", gstins: [{ state: "Tamil Nadu", gstin: "33AAACK1234K1Z2" }] } });

  it("starts empty, then a controller saves it; it is sealed at rest and audited without registration numbers", async () => {
    expect(await cell.identity.organisation(T)).toBeNull();
    const saved = await cell.identity.setOrganisation(T, P.controller, profile(), 0);
    expect(saved.version).toBe(1);
    expect(saved.profile.modules).toEqual(expect.arrayContaining(["bill_of_materials", "stock", "cost_accounting"]));
    const [raw] = await cell.store.tenantTx(T, (tx) => tx<{ profile: string }[]>`SELECT profile FROM identity.organisation WHERE tenant_id = ${T}`);
    expect(raw!.profile).not.toContain("Kaveri");
    expect(raw!.profile).not.toContain("AAACK1234K");
    const events = await cell.store.readStream(T, `${T}/identity`);
    const e = events.filter((x) => x.type === "OrganisationProfileChanged").at(-1)!;
    expect(e.data).toMatchObject({ version: 1, orgType: "manufacturing", territory: "IN", framework: "AS (ICAI)", previous: null });
    expect(JSON.stringify(e.data)).not.toContain("AAACK1234K");
  });

  it("refuses a save over a newer version", async () => {
    await expect(cell.identity.setOrganisation(T, P.controller, profile(), 0)).rejects.toMatchObject({ code: "version_conflict" });
  });

  it("an admin may change contact details but not the type, framework or modules; staff may change nothing", async () => {
    const cur = (await cell.identity.organisation(T))!;
    const contact = { ...cur.profile, contact: { ...cur.profile.contact, phone: "+91 44 2345 6789" } };
    expect((await cell.identity.setOrganisation(T, P.admin, contact, cur.version)).version).toBe(2);
    await expect(cell.identity.setOrganisation(T, P.admin, { ...contact, modules: [...contact.modules, "fund_accounting"] }, 2))
      .rejects.toMatchObject({ code: "forbidden" });
    await expect(cell.identity.setOrganisation(T, P.staff, { ...contact, contact: { ...contact.contact, phone: "1" } }, 2))
      .rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses modules whose dependencies are off", async () => {
    const cur = (await cell.identity.organisation(T))!;
    await expect(cell.identity.setOrganisation(T, P.root, { ...cur.profile, modules: ["trade"] }, cur.version))
      .rejects.toMatchObject({ code: "bad_profile", message: expect.stringContaining("Trade needs Stock") });
  });

  it("over HTTP: every member reads it; saving goes through the same checks", async () => {
    const r = await send({ method: "GET", url: `/v1/tenants/${T}/organisation`, tenant: T, principal: P.staff });
    expect(r.statusCode).toBe(200);
    expect(r.json().organisation.profile.identity.legalName).toBe("Kaveri Components Private Limited");
    const cur = r.json().organisation;
    const put = await send({ method: "PUT", url: `/v1/tenants/${T}/organisation`, tenant: T, principal: P.root,
      payload: { profile: { ...cur.profile, modules: withDependencies([...cur.profile.modules, "fund_accounting"]) }, expectedVersion: cur.version } });
    expect(put.statusCode).toBe(200);
    expect(put.json().organisation.profile.modules).toContain("fund_accounting");
    const denied = await send({ method: "PUT", url: `/v1/tenants/${T}/organisation`, tenant: T, principal: P.admin,
      payload: { profile: { ...cur.profile, identity: { ...cur.profile.identity, orgType: "trading" } }, expectedVersion: put.json().organisation.version } });
    expect(denied.statusCode).toBe(403);
  });
});

describe("seat licence", () => {
  const L = "licence-test";
  beforeAll(async () => { await enrol(cell, L, ["superuser:root", "staff:one"]); });

  it("no licence row means no limit", async () => {
    const l = await cell.identity.licence(L);
    expect(l).toMatchObject({ seats: null, used: 2, reserved: 0 });
    expect(seatsFree(l)).toBeNull();
  });

  it("an open invitation reserves a seat; a full licence refuses the next invitation and the next member", async () => {
    await cell.identity.setLicence(L, "operator:test", { seats: 3, plan: "standard" });
    await cell.identity.invite(L, "superuser:root", { role: "staff", displayName: "Two" });
    const l = await cell.identity.licence(L);
    expect(l).toMatchObject({ seats: 3, used: 2, reserved: 1, plan: "standard" });
    expect(seatsFree(l)).toBe(0);
    await expect(cell.identity.invite(L, "superuser:root", { role: "controller", displayName: "Three" })).rejects.toMatchObject({ code: "licence_full", statusCode: 402 });
    await expect(cell.identity.addMember(L, "operator:test", { principal: "staff:extra" })).rejects.toMatchObject({ code: "licence_full" });
  });

  it("customers, suppliers, investors, guests and agents take no seat", async () => {
    await cell.identity.addMember(L, "operator:test", { principal: "investor:ira" });
    await cell.identity.addMember(L, "operator:test", { principal: "agent:copilot-x" });
    await cell.identity.invite(L, "superuser:root", { role: "guest", displayName: "Gita" });
    expect(await cell.identity.licence(L)).toMatchObject({ used: 2, reserved: 1 });
  });

  it("removing someone frees a seat", async () => {
    await cell.identity.revoke(L, "superuser:root", "staff:one");
    await cell.identity.invite(L, "superuser:root", { role: "controller", displayName: "Three" });
    expect(await cell.identity.licence(L)).toMatchObject({ used: 1, reserved: 2 });
  });

  it("an expired licence refuses new seats", async () => {
    await cell.identity.setLicence(L, "operator:test", { seats: 10, validUntil: "2026-10-31" });
    await expect(cell.identity.invite(L, "superuser:root", { role: "staff", displayName: "Late" })).rejects.toMatchObject({ code: "licence_expired" });
    const events = await cell.store.readStream(L, `${L}/identity`);
    expect(events.filter((e) => e.type === "LicenceSet").at(-1)!.data).toMatchObject({ seats: 10, validUntil: "2026-10-31", previous: { seats: 3 } });
  });

  it("is read over HTTP by member managers; there is no HTTP route to change it", async () => {
    await cell.identity.setLicence(L, "operator:test", { seats: 10 });
    const r = await send({ method: "GET", url: `/v1/tenants/${L}/licence`, tenant: L, principal: "superuser:root" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ seats: 10 });
    const put = await send({ method: "PUT", url: `/v1/tenants/${L}/licence`, tenant: L, principal: "superuser:root", payload: { seats: 999 } });
    expect(put.statusCode).toBeGreaterThanOrEqual(400);
    expect((await cell.identity.licence(L)).seats).toBe(10);
  });
});
