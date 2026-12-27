/**
 * Seed the synthetic Aster group: Aster Holdings Ltd (parent, with Kuber's consolidation book),
 * Aster Capital Markets Ltd (investment bank, 100%) and Aster Airways Ltd (airline, 76%), with ten
 * years of business from 1 April 2016, annual closes, and the group consolidated and certified by
 * Kuber at every year end.
 *
 *   node --import tsx scripts/seed-group-demo.ts [--from 2016-04-01] [--to 2026-10-31] [--seed 42] [--suffix hex]
 *
 * Runs inside Kuber Core (it needs the Core environment). The JSON report on stdout holds the three
 * workspace ids, the consolidation results and one-time passkey enrolment codes: keep it private.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { LocalFileKms } from "@kuber/crypto";
import { Cell } from "../apps/core/src/cell.ts";
import { GroupSeed } from "./group-demo/engine.ts";
import { Holding } from "./group-demo/holding.ts";
import { InvestmentBank } from "./group-demo/bank.ts";
import { Airline } from "./group-demo/airline.ts";

const { values } = parseArgs({ options: { from: { type: "string", default: "2016-04-01" }, to: { type: "string", default: "2026-10-31" },
  seed: { type: "string", default: "42" }, suffix: { type: "string" } } });
const from = values.from!, to = values.to!, seed = Number(values.seed), suffix = values.suffix ?? randomBytes(6).toString("hex");
if (!/^\d{4}-04-01$/.test(from)) throw new Error("--from must be 1 April of a year (the books begin with a fiscal year)");
if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || to <= from) throw new Error("--to must be a date after --from");
if (!/^[a-z0-9]{4,16}$/.test(suffix)) throw new Error("--suffix must be 4-16 lowercase letters or digits");

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Run the seed inside Kuber Core.`);
  return value;
};
const started = Date.now();
const cell = await Cell.start({
  databaseUrl: env("DATABASE_URL"), systemDatabaseUrl: env("SYSTEM_DATABASE_URL"),
  cellId: env("CELL_ID"), kms: LocalFileKms.load(env("KUBER_MASTER_KEY_FILE")),
  policyDir: env("POLICY_DIR"), clock: () => to,
});
try {
  const s = new GroupSeed(cell, { from, to, seed, suffix });
  console.error(`Seeding the Aster group (${Object.values(s.t).join(", ")}) from ${from} to ${to}, seed ${seed}`);
  await s.setup();
  const bank = new InvestmentBank(s), airline = new Airline(s);
  await s.run([new Holding(s, bank, airline), bank, airline]);
  const codes = await s.enrolmentCodes();
  process.stdout.write(`${JSON.stringify({
    tenants: s.t, window: { from, to }, seed, minutes: Math.round((Date.now() - started) / 60_000),
    consolidated: s.consolidated, stats: { journals: s.stats.journals, plans: s.stats.plans, skipped: s.stats.skipped.length, skippedSample: s.stats.skipped.slice(0, 20) },
    enrolment: codes,
  }, null, 2)}\n`);
} finally {
  await cell.close();
}
