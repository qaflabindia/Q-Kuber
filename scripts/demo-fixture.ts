import { parseArgs } from "node:util";
import { isIsoDate } from "@kuber/contracts";

const dayMs = 86_400_000;

export function demoOptions(args: string[]) {
  const { values } = parseArgs({ args, options: {
    from: { type: "string" }, to: { type: "string" }, seed: { type: "string", default: "42" },
  } });
  const { from, to, seed } = values;
  if (!from || !to || !isIsoDate(from) || !isIsoDate(to) || from < "1900-01-01" || from > to) {
    throw new Error("Supply real ISO calendar dates in order, starting in 1900 or later.");
  }
  if ((Date.parse(to) - Date.parse(from)) / dayMs > 1095) throw new Error("A demo can cover up to 1,096 days.");
  if (!/^\d{1,10}$/.test(seed) || Number(seed) > 0xffff_ffff) throw new Error("Seed must be an unsigned 32-bit integer.");
  return { from, to, seed: Number(seed) };
}

export function demoPeriods(from: string, to: string, seed: number) {
  const rng = seededRandom(seed);
  const periods = [];
  let first = from;
  while (first <= to) {
    const year = Number(first.slice(0, 4));
    const month = Number(first.slice(5, 7));
    const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const last = monthEnd < to ? monthEnd : to;
    const days = 1 + (Date.parse(last) - Date.parse(first)) / dayMs;
    const fraction = days / Number(monthEnd.slice(8));
    const seasonal = month >= 9 && month <= 11 ? 1.18 : 1;
    periods.push({
      month: first.slice(0, 7), first, last,
      invoices: [0, 1, 2].map((i) => Math.round((185_000 + i * 51_000 + rng(76_000)) * fraction * seasonal)),
      serviceRevenue: Math.round((420_000 + rng(74_000)) * fraction),
      parentPayroll: Math.round(286_000 * fraction), subsidiaryPayroll: Math.round(212_000 * fraction),
      rent: Math.round(62_000 * fraction), recharge: Math.round(46_000 * fraction),
      receipt: Math.max(10, Math.round((108 + rng(25)) * fraction * seasonal)),
      unitCost: 1_390 + rng(175),
    });
    if (last === to) break;
    first = new Date(Date.parse(last) + dayMs).toISOString().slice(0, 10);
  }
  return periods;
}

function seededRandom(seed: number) {
  let state = seed;
  return (max: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(state * max / 2 ** 32);
  };
}

/** Simplified projected unit credit demo for unfunded Indian gratuity. Cohorts contain no personal data. */
export function gratuityWorking(asOf: string, seed: number) {
  const rng = seededRandom(seed ^ 0x71f5);
  const assumptions = { discountRate: 0.072, salaryGrowth: 0.06, retirementAge: 60, annualMortality: 0.0015,
    vestingYears: 5, daysPerYear: 15, salaryDivisor: 26, benefitCapRupees: 2_000_000 };
  const cohorts = [
    { grade: "Assembly and logistics", count: 12, age: 29, service: 3, monthlyBasic: 24_000 + rng(4_000), turnover: 0.095 },
    { grade: "Design and field engineering", count: 7, age: 38, service: 8, monthlyBasic: 46_000 + rng(10_000), turnover: 0.055 },
    { grade: "Plant and finance leads", count: 3, age: 52, service: 15, monthlyBasic: 78_000 + rng(12_000), turnover: 0.025 },
  ];
  const project = (c: typeof cohorts[number], rate: number, growth: number) => {
    const remaining = assumptions.retirementAge - c.age;
    let aliveAndEmployed = 1;
    let liability = 0;
    for (let year = 1; year <= remaining; year++) {
      const service = c.service + year;
      const death = aliveAndEmployed * assumptions.annualMortality;
      const withdraw = (aliveAndEmployed - death) * c.turnover;
      aliveAndEmployed -= death + withdraw;
      const paymentProbability = death + (service >= assumptions.vestingYears ? withdraw : 0) + (year === remaining ? aliveAndEmployed : 0);
      const salary = c.monthlyBasic * (1 + growth) ** year;
      const projected = Math.min(assumptions.benefitCapRupees, salary * assumptions.daysPerYear / assumptions.salaryDivisor * service);
      liability += c.count * paymentProbability * projected * (c.service / service) / (1 + rate) ** year;
    }
    return Math.round(liability * 100);
  };
  const { discountRate, salaryGrowth } = assumptions;
  const total = (rate: number, growth: number) => cohorts.reduce((sum, c) => sum + project(c, rate, growth), 0);
  return { asOf, currency: "INR", standard: "Ind AS 19", method: "Illustrative projected unit credit using synthetic cohorts",
    assumptions, cohorts: cohorts.map((c) => ({ ...c, liabilityPaise: project(c, discountRate, salaryGrowth) })),
    liabilityPaise: total(discountRate, salaryGrowth),
    sensitivitiesPaise: { discountDown50bp: total(discountRate - 0.005, salaryGrowth), discountUp50bp: total(discountRate + 0.005, salaryGrowth),
      salaryDown50bp: total(discountRate, salaryGrowth - 0.005), salaryUp50bp: total(discountRate, salaryGrowth + 0.005) } };
}
