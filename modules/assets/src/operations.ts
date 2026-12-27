/**
 * Fixed asset operations (FIN-FA-01/02), registered with the ops service by the cell:
 *
 *   capitalise_asset       write: the asset is available for use on approved evidence; its CWIP moves to cost and
 *                          depreciation may start (maker-checker)
 *   run_depreciation       write, period operation: every asset in use, month by month up to the period, one journal
 *                          per month; never twice for a month, never for CWIP
 *   impair_asset           write: an impairment loss (or, outside US GAAP, its reversal) on one asset (maker-checker)
 *   change_asset_estimate  write: useful life, residual value or method from a month on, prospectively (maker-checker)
 *   dispose_asset          write: sale, scrapping or retirement of all or part of an asset; removes its share of cost,
 *                          accumulated depreciation and impairment and posts the gain or loss (maker-checker)
 *   define_tax_block       write (FIN-FA-03): an Income-tax block with its rate, additional rate, cited source and the
 *                          written down value brought in; or new rates from a later year (maker-checker); nothing posted
 *   close_tax_year         write (FIN-FA-03): freeze a tax year's block schedule after 31 March; the next year opens on
 *                          its closing written down values (maker-checker); nothing posted
 *   provide_deferred_tax   write (FIN-FA-04): deferred tax on the difference between the books' carrying amount of the
 *                          block assets and their tax written down value at a closed tax year end (maker-checker)
 */
import { z } from "zod";
import { Id, IsoDate, parseAmount, stableId, type Account, type Line } from "@kuber/contracts";
import { validateJournal, type BookState } from "@kuber/gl";
import { OpsError, type Action, type Check, type Draft, type ExtensionHandler, type OpContext, type OpDef } from "@kuber/ops";
import { ACC_DEP, ACC_IMP, ASSET_DIM, CWIP, DEP_EXP, DEP_MONTH_DIM, FA_DIM, FA_GAIN, FA_LOSS, IMP_LOSS, PPE, assetLedgers, chargeFor, live, dueMonths, monthEnd, monthOf, prevMonth,
  startMonth, type AssetLedger, type AssetRecord } from "./register.ts";
import { AssetError, taxYearBlocks, type AssetService } from "./service.ts";
import { taxYearOf, yearEnd, yearLabel } from "./tax.ts";

export const ASSETS_EXT = "assets";
const acct = (accountId: string, name: string, nature: Account["nature"], taxonomyTag: string, o: Partial<Account> = {}): Account =>
  ({ accountId, name, nature, taxonomyTag, isGroupAccount: false, isContra: false, isControl: false, isCashLike: false, requiredDims: [], ...o });
export const ASSET_ACCOUNTS: Record<string, Account> = {
  [PPE]: acct(PPE, "Property, plant and equipment", "asset", "BS.ppe"),
  [CWIP]: acct(CWIP, "Capital work-in-progress", "asset", "BS.capital_wip"),
  [ACC_DEP]: acct(ACC_DEP, "Accumulated depreciation", "asset", "BS.accumulated_depreciation", { isContra: true }),
  [ACC_IMP]: acct(ACC_IMP, "Accumulated impairment", "asset", "BS.accumulated_depreciation", { isContra: true }),
  [DEP_EXP]: acct(DEP_EXP, "Depreciation", "expense", "PL.depreciation"),
  [IMP_LOSS]: acct(IMP_LOSS, "Impairment loss on fixed assets", "expense", "PL.other_expenses"),
  [FA_GAIN]: acct(FA_GAIN, "Gain on disposal of fixed assets", "income", "PL.other_income"),
  [FA_LOSS]: acct(FA_LOSS, "Loss on disposal of fixed assets", "expense", "PL.other_expenses"),
  DTL: acct("DTL", "Deferred tax liabilities", "liability", "BS.deferred_tax_liabilities"),
  DTA: acct("DTA", "Deferred tax assets", "asset", "BS.deferred_tax_assets"),
  DTEXP: acct("DTEXP", "Deferred tax", "expense", "PL.tax"),
};
/** Lines of the deferred tax on fixed assets carry dt=ppe, so other deferred tax (leave encashment, losses) is never touched. */
export const DT_DIM = "dt", DT_PPE = "ppe";
const rs = (v: bigint | string) => { const p = BigInt(v), n = p < 0n ? -p : p; return `${p < 0n ? "-" : ""}₹${(n / 100n).toLocaleString("en-IN")}.${String(n % 100n).padStart(2, "0")}`; };
const Rupees = (allowZero = false) => z.union([z.string(), z.number()]).transform((v, c) => {
  try { const p = parseAmount(String(v)); if (p < 0n || (!allowZero && p === 0n)) throw new Error(); return p; }
  catch { c.addIssue({ code: "custom", message: `not a${allowZero ? "n" : " positive"} amount: ${v}` }); return z.NEVER; }
});
const Month = z.string().regex(/^\d{4}-\d{2}$/);
const jid = (ctx: OpContext, seed: string) => stableId("ops-journal", `${ctx.tenant}/${ctx.book}/${ctx.state.seq}/${seed}`);
const postJ = (journalId: string, txnDate: string, narration: string, lines: Line[]): Action =>
  ({ type: "gl", command: { kind: "PostJournal", journalId, txnDate, narration, voucherType: "journal", lines, autonomy: "human", entry: "manual" } });
function withAccounts(s: BookState, ids: string[]) {
  const add = [...new Set(ids)].filter((id) => !s.accounts.has(id) && ASSET_ACCOUNTS[id]);
  if (!add.length) return { state: s, actions: [] as Action[] };
  const accounts = new Map(s.accounts);
  for (const id of add) accounts.set(id, ASSET_ACCOUNTS[id]!);
  return { state: { ...s, accounts }, actions: add.map((id) => ({ type: "gl", command: { kind: "AddAccount", account: ASSET_ACCOUNTS[id]! } }) as Action) };
}
function validates(s: BookState, date: string, lines: Line[], checks: Check[], label = "Ledger rules satisfied") {
  try { validateJournal(s, date, lines, "owner:approver"); checks.push({ label, ok: true, blocking: true }); }
  catch (e) { checks.push({ label, ok: false, blocking: true, detail: e instanceof Error ? e.message : String(e) }); }
}
const blocked = (c: Check[]) => c.some((x) => x.blocking && !x.ok);
const dims = (assetId: string, fa: string, extra: Record<string, string> = {}) => ({ [ASSET_DIM]: assetId, [FA_DIM]: fa, ...extra });
const share = (v: bigint, bp: number) => (v * BigInt(bp) + 5_000n) / 10_000n;
const links: [string, string][] = [["Fixed assets", "/assets"]];

async function load(svc: AssetService, ctx: OpContext, assetId: string) {
  const s = await svc.state(ctx.tenant, ctx.book);
  const a = s.assets.get(assetId);
  if (!a) throw new OpsError("no_asset", `${assetId} is not an asset in this book's register`, 404);
  const g = assetLedgers(ctx.state).ledgers.get(assetId);
  return { a, g, all: s.assets };
}
/** Depreciation still to post before `month` (blocking for a disposal, an impairment or a change in estimate). */
function depreciatedTo(a: AssetRecord, g: AssetLedger | undefined, month: string, checks: Check[]) {
  if (!a.available || !g) return;
  const due = dueMonths(a, g, prevMonth(month)).filter((m) => chargeFor(a, g, m).amount > 0n);
  checks.push({ label: `Depreciation posted to ${prevMonth(month)}`, ok: !due.length, blocking: true, detail: due.length ? `run depreciation for ${due[0]}${due.length > 1 ? ` to ${due.at(-1)}` : ""} first` : undefined });
}

/** A capitalisation or disposal changes the tax block schedule: refused once its tax year is closed (FIN-FA-03). */
async function taxYearOpen(svc: AssetService, ctx: OpContext, date: string, checks: Check[]) {
  const s = await svc.state(ctx.tenant, ctx.book), y = taxYearOf(date);
  if (s.closedYears.has(y)) checks.push({ label: "The tax year is open", ok: false, blocking: true, detail: `tax year ${yearLabel(y)} is closed: its block schedule is frozen` });
}

export function assetOperations(svc: AssetService): OpDef<any>[] {
  const CapInput = z.object({ assetId: Id, availableOn: IsoDate.describe("the date the asset is available for use (installed and capable of operating as intended)"),
    evidence: z.string().trim().min(3).max(1000).describe("the evidence of availability: commissioning report, installation certificate, acceptance") });
  const capitalise: OpDef<z.infer<typeof CapInput>> = {
    name: "capitalise_asset", title: "Capitalise an asset available for use", kind: "write", gate: "policy",
    personChecker: "availability for use is approved by a person other than its preparer",
    description: "Record that an asset is available for use, on evidence, and move its capital work-in-progress to its cost account. Depreciation starts in the month it is available when that is the 1st, else the month after. Capital work-in-progress is never depreciated. Approved by a person other than the preparer.",
    input: CapInput,
    async plan(ctx, i): Promise<Draft> {
      const { a, g } = await load(svc, ctx, i.assetId), checks: Check[] = [];
      checks.push({ label: "Not already available for use", ok: !a.available, blocking: true, detail: a.available ? `available since ${a.available.on}` : undefined });
      await taxYearOpen(svc, ctx, i.availableOn, checks);
      const cwip = g?.cwip ?? 0n, cost = g?.cost ?? 0n;
      checks.push({ label: "Costs are recorded against the asset", ok: cwip + cost > 0n, blocking: true, detail: `CWIP ${rs(cwip)}, cost ${rs(cost)}: post the purchase with dimension asset=${a.assetId}` });
      const lines: Line[] = [];
      for (const [acc, v] of g?.cwipAccounts ?? []) if (v !== 0n) lines.push({ accountId: acc, amount: (-v).toString(), dimensions: dims(a.assetId, "capitalise") });
      if (cwip !== 0n) lines.push({ accountId: a.costAccount, amount: cwip.toString(), dimensions: dims(a.assetId, "capitalise") });
      const { state, actions } = withAccounts(ctx.state, [a.costAccount]);
      if (lines.length) validates(state, i.availableOn, lines, checks);
      const journalId = lines.length ? jid(ctx, `capitalise/${a.assetId}`) : null;
      return { title: `Capitalise ${a.name}: available for use on ${i.availableOn}`, summary: `${rs(cwip + cost)} at cost; depreciation from ${startMonth(i.availableOn)}. Evidence: ${i.evidence}`,
        checks, amountPaise: cwip + cost,
        actions: blocked(checks) ? [] : [...actions, ...(journalId ? [postJ(journalId, i.availableOn, `Capitalise ${a.name} (from CWIP)`, lines)] : []),
          { type: "ext", module: ASSETS_EXT, kind: "available", payload: { assetId: a.assetId, availableOn: i.availableOn, evidence: i.evidence, journalId } }],
        data: { cwip: cwip.toString(), cost: (cwip + cost).toString(), startMonth: startMonth(i.availableOn) }, links };
    },
  };

  const DepInput = z.object({ period: Month.describe("depreciate every asset in use up to and including this month (YYYY-MM)"), assetIds: z.array(Id).max(5_000).optional() });
  const depreciate: OpDef<z.infer<typeof DepInput>> = {
    name: "run_depreciation", title: "Run depreciation", kind: "write", gate: "policy",
    description: "Depreciate every asset in use (or the named ones), month by month from the month after the last one depreciated up to the period, one journal per month dated its last day: straight line over the remaining life to the residual value, or written down value. Capital work-in-progress, assets not yet available, disposed assets and assets at their residual value are skipped with the reason. A month is never depreciated twice.",
    input: DepInput,
    async plan(ctx, i): Promise<Draft> {
      const s = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [];
      const { ledgers } = assetLedgers(ctx.state);
      const byMonth = new Map<string, { assetId: string; name: string; amount: bigint }[]>();
      const skipped: [string, string][] = [];
      for (const a of s.assets.values()) {
        if (i.assetIds && !i.assetIds.includes(a.assetId)) continue;
        const g0 = ledgers.get(a.assetId);
        if (!a.available) { skipped.push([a.name, "capital work-in-progress: not depreciated until available for use"]); continue; }
        if (!g0) { skipped.push([a.name, "no cost in the ledger"]); continue; }
        const g = { ...g0, months: new Set(g0.months) };
        let any = false;
        for (const m of dueMonths(a, g0, i.period)) {
          const c = chargeFor(a, g, m);
          if (c.amount <= 0n) { if (!any) skipped.push([a.name, c.reason ?? "nothing due"]); break; }
          any = true;
          byMonth.set(m, [...(byMonth.get(m) ?? []), { assetId: a.assetId, name: a.name, amount: c.amount }]);
          g.accDep += c.amount; g.months.add(m);
        }
        if (!any && !dueMonths(a, g0, i.period).length) skipped.push([a.name, g0.lastMonth ? `depreciated to ${g0.lastMonth}` : `starts ${startMonth(a.available.on)}`]);
      }
      const months = [...byMonth.keys()].sort();
      checks.push({ label: "Something to depreciate", ok: months.length > 0, blocking: true, detail: months.length ? `${months[0]} to ${months.at(-1)}` : `nothing due to ${i.period}` });
      const { state, actions } = withAccounts(ctx.state, [DEP_EXP, ACC_DEP]);
      const journals: Action[] = [];
      let total = 0n;
      for (const m of months) {
        const rows = byMonth.get(m)!, lines: Line[] = [];
        for (const r of rows) {
          lines.push({ accountId: DEP_EXP, amount: r.amount.toString(), dimensions: dims(r.assetId, "dep", { [DEP_MONTH_DIM]: m }) });
          lines.push({ accountId: ACC_DEP, amount: (-r.amount).toString(), dimensions: dims(r.assetId, "dep", { [DEP_MONTH_DIM]: m }) });
          total += r.amount;
        }
        validates(state, monthEnd(m), lines, checks, `Ledger rules satisfied for ${m}`);
        journals.push(postJ(jid(ctx, `dep/${m}/${rows.map((r) => r.assetId).join(",")}`), monthEnd(m), `Depreciation for ${m}`, lines));
      }
      return { title: `Depreciation to ${i.period}: ${rs(total)}`, summary: `${months.length} month(s), ${new Set([...byMonth.values()].flat().map((r) => r.assetId)).size} asset(s); ${skipped.length} skipped.`,
        checks, amountPaise: total, actions: blocked(checks) ? [] : [...actions, ...journals],
        sections: [{ title: "By month and asset", kind: "table", columns: ["Month", "Asset", "Depreciation"], money: [2],
          rows: months.flatMap((m) => byMonth.get(m)!.map((r) => [m, r.name, r.amount.toString()])) },
          ...(skipped.length ? [{ title: "Not depreciated", kind: "table" as const, columns: ["Asset", "Why"], rows: skipped }] : [])],
        data: { amount: total.toString(), months, skipped }, links };
    },
  };

  const ImpInput = z.object({ assetId: Id, amount: Rupees(), date: IsoDate.optional(), reversal: z.boolean().default(false),
    reason: z.string().trim().min(3).max(1000).describe("the impairment test: recoverable amount, how it was measured, and the indicator") });
  const impair: OpDef<z.infer<typeof ImpInput>> = {
    name: "impair_asset", title: "Impair a fixed asset (or reverse an impairment)", kind: "write", gate: "policy",
    personChecker: "an impairment is approved by a person other than its preparer",
    description: "Write an asset down to its recoverable amount (Ind AS 36 / IAS 36 / AS 28 / FRS 102 s.27 / ASC 360), or reverse an earlier impairment up to what was recognised (never under US GAAP, which prohibits reversal for assets held and used). Later depreciation spreads the new carrying amount over the remaining life. Approved by a person other than the preparer.",
    input: ImpInput,
    async plan(ctx, i): Promise<Draft> {
      const { a, g } = await load(svc, ctx, i.assetId), checks: Check[] = [], date = i.date ?? ctx.today;
      const carrying = (g?.cost ?? 0n) - (g?.accDep ?? 0n) - (g?.accImp ?? 0n), accImp = g?.accImp ?? 0n;
      if (i.reversal) {
        const usGaap = /us gaap/i.test(ctx.state.config.framework ?? "");
        checks.push({ label: "The framework allows reversing an impairment", ok: !usGaap, blocking: true, detail: usGaap ? "US GAAP (ASC 360-10-35-20) prohibits it for assets held and used" : undefined });
        checks.push({ label: "No more than the impairment recognised", ok: i.amount <= accImp, blocking: true, detail: `${rs(i.amount)} of ${rs(accImp)}` });
      } else checks.push({ label: "No more than the carrying amount", ok: i.amount <= carrying, blocking: true, detail: `${rs(i.amount)} of ${rs(carrying)}` });
      checks.push({ label: "The asset is held", ok: a.heldBp > 0 && (g?.cost ?? 0n) + (g?.cwip ?? 0n) > 0n, blocking: true });
      depreciatedTo(a, g, monthOf(date), checks);
      const sign = i.reversal ? -1n : 1n, kind = i.reversal ? "impair_reversal" : "impair";
      const lines: Line[] = [{ accountId: IMP_LOSS, amount: (i.amount * sign).toString(), dimensions: dims(a.assetId, kind) },
        { accountId: ACC_IMP, amount: (-i.amount * sign).toString(), dimensions: dims(a.assetId, kind) }];
      const { state, actions } = withAccounts(ctx.state, [IMP_LOSS, ACC_IMP]);
      validates(state, date, lines, checks);
      return { title: `${i.reversal ? "Reverse impairment of" : "Impair"} ${a.name} by ${rs(i.amount)}`, summary: `${i.reason}. Carrying amount ${rs(carrying)} → ${rs(carrying - i.amount * sign)}.`,
        checks, amountPaise: i.amount, actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `impair/${a.assetId}/${date}/${kind}`), date, `${i.reversal ? "Impairment reversed" : "Impairment"}: ${a.name}`, lines)],
        data: { amount: i.amount.toString(), carryingBefore: carrying.toString() }, links };
    },
  };

  const EstInput = z.object({ assetId: Id, effectiveFrom: Month.describe("the first month the new estimate applies to (prospective)"),
    remainingLifeMonths: z.number().int().positive().max(1200).describe("months of use remaining from effectiveFrom"),
    residualValue: Rupees(true).optional(), method: z.enum(["slm", "wdv"]).optional(), wdvRatePercent: z.number().positive().max(100).optional(), reason: z.string().trim().min(3).max(1000) });
  const estimate: OpDef<z.infer<typeof EstInput>> = {
    name: "change_asset_estimate", title: "Change an asset's useful life, residual value or method", kind: "write", gate: "policy",
    personChecker: "a change in estimate is approved by a person other than its preparer",
    description: "Change the remaining useful life, residual value or depreciation method from a month on, prospectively (a change in accounting estimate: Ind AS 8 / IAS 8 / AS 5 / FRS 102 s.10 / ASC 250). Months already depreciated are not restated; the carrying amount at that month is spread over the new remaining life. Approved by a person other than the preparer.",
    input: EstInput,
    async plan(ctx, i): Promise<Draft> {
      const { a, g } = await load(svc, ctx, i.assetId), checks: Check[] = [];
      const last = g?.lastMonth ?? null;
      checks.push({ label: "Prospective: after the last month depreciated", ok: !last || i.effectiveFrom > last, blocking: true, detail: last ? `depreciated to ${last}` : undefined });
      checks.push({ label: "The asset is held", ok: a.heldBp > 0, blocking: true });
      const method = i.method ?? a.method, residual = i.residualValue ?? BigInt(a.estimates.at(-1)?.residualValue ?? a.residualValue);
      const rateBp = i.wdvRatePercent !== undefined ? Math.round(i.wdvRatePercent * 100) : method === "wdv" ? (a.estimates.at(-1)?.wdvRateBp ?? a.wdvRateBp) : null;
      checks.push({ label: "A written-down-value rate, or a residual value to derive it from", ok: method !== "wdv" || !!rateBp || residual > 0n, blocking: true });
      const carrying = (g?.cost ?? 0n) - (g?.accDep ?? 0n) - (g?.accImp ?? 0n);
      checks.push({ label: "The residual value is within the carrying amount", ok: residual <= carrying || !a.available, blocking: true, detail: `${rs(residual)} against ${rs(carrying)}` });
      const payload = { assetId: a.assetId, effectiveFrom: i.effectiveFrom, method, remainingLifeMonths: i.remainingLifeMonths, residualValue: residual.toString(), wdvRateBp: rateBp ?? null, reason: i.reason };
      return { title: `Change in estimate for ${a.name} from ${i.effectiveFrom}`, summary: `${method.toUpperCase()}, ${i.remainingLifeMonths} months remaining, residual ${rs(residual)}. ${i.reason}`,
        checks, actions: blocked(checks) ? [] : [{ type: "ext", module: ASSETS_EXT, kind: "estimate", payload }],
        data: { ...payload, carrying: carrying.toString(), monthlyAfter: method === "slm" && carrying > residual ? ((carrying - residual) / BigInt(i.remainingLifeMonths)).toString() : null }, links };
    },
  };

  const DispInput = z.object({ assetId: Id, date: IsoDate.optional(), proceeds: Rupees(true).optional().describe("sale proceeds before tax; 0 for scrapping or retirement"),
    proceedsAccount: z.string().min(1).default("BANK").describe("where the proceeds go: a bank account or a receivable control account"), partyId: z.string().optional(),
    portionPercent: z.number().positive().max(100).default(100).describe("the part of the asset disposed of, as a percentage of what is held"), reason: z.string().trim().min(3).max(500) });
  const dispose: OpDef<z.infer<typeof DispInput>> = {
    name: "dispose_asset", title: "Dispose of or retire a fixed asset", kind: "write", gate: "policy",
    personChecker: "a disposal is approved by a person other than its preparer",
    description: "Sell, scrap or retire all or part of an asset. Removes its share of cost, accumulated depreciation and accumulated impairment, books the proceeds, and posts the difference as a gain or loss on disposal (before costs of disposal and tax). Depreciation must be posted to the month before. Approved by a person other than the preparer.",
    input: DispInput,
    async plan(ctx, i): Promise<Draft> {
      const { a, g } = await load(svc, ctx, i.assetId), checks: Check[] = [], date = i.date ?? ctx.today;
      const proceeds: bigint = i.proceeds ?? 0n;
      checks.push({ label: "The asset is held", ok: a.heldBp > 0, blocking: true });
      await taxYearOpen(svc, ctx, date, checks);
      checks.push({ label: "The asset is in use (capital work-in-progress is written off as an impairment)", ok: !!a.available, blocking: true });
      if (a.available) checks.push({ label: "Not before it was available for use", ok: date >= a.available.on, blocking: true });
      depreciatedTo(a, g, monthOf(date), checks);
      const bp = Math.round(i.portionPercent * 100), full = bp >= 10_000;
      const pick = (m: Map<string, bigint> | undefined) => [...(m ?? [])].filter(([, v]) => v !== 0n);
      const costLines = pick(g?.costAccounts).map(([acc, v]) => [acc, full ? v : share(v, bp)] as [string, bigint]);
      const cost = costLines.reduce((t, [, v]) => t + v, 0n);
      const accDep = full ? g?.accDep ?? 0n : share(g?.accDep ?? 0n, bp), accImp = full ? g?.accImp ?? 0n : share(g?.accImp ?? 0n, bp);
      const carrying = cost - accDep - accImp, gain = proceeds - carrying;
      const into = ctx.state.accounts.get(i.proceedsAccount);
      if (proceeds > 0n) checks.push({ label: `${i.proceedsAccount} can receive the proceeds`, ok: !!into && into.nature === "asset", blocking: true });
      if (into?.isControl && proceeds > 0n) checks.push({ label: "The buyer is named for a receivable", ok: !!i.partyId, blocking: true });
      const lines: Line[] = [];
      for (const [acc, v] of costLines) lines.push({ accountId: acc, amount: (-v).toString(), dimensions: dims(a.assetId, "disposal") });
      if (accDep) lines.push({ accountId: ACC_DEP, amount: accDep.toString(), dimensions: dims(a.assetId, "disposal") });
      if (accImp) lines.push({ accountId: ACC_IMP, amount: accImp.toString(), dimensions: dims(a.assetId, "disposal") });
      if (proceeds > 0n) lines.push({ accountId: i.proceedsAccount, amount: proceeds.toString(), ...(into?.isControl && i.partyId ? { partyId: i.partyId } : {}), dimensions: into?.isCashLike ? {} : { [ASSET_DIM]: a.assetId } });
      if (gain !== 0n) lines.push({ accountId: gain > 0n ? FA_GAIN : FA_LOSS, amount: (-gain).toString(), dimensions: dims(a.assetId, "disposal") });
      checks.push({ label: "There is cost to remove", ok: cost > 0n, blocking: true });
      const { state, actions } = withAccounts(ctx.state, [FA_GAIN, FA_LOSS, ACC_DEP, ACC_IMP].filter((x) => lines.some((l) => l.accountId === x)));
      if (cost > 0n) validates(state, date, lines, checks);
      const journalId = jid(ctx, `dispose/${a.assetId}/${date}/${bp}`);
      return { title: `${proceeds > 0n ? "Sell" : "Retire"} ${full ? "" : `${i.portionPercent}% of `}${a.name}: ${gain >= 0n ? "gain" : "loss"} ${rs(gain >= 0n ? gain : -gain)}`,
        summary: `Cost ${rs(cost)} less accumulated depreciation ${rs(accDep)}${accImp ? ` and impairment ${rs(accImp)}` : ""} = carrying amount ${rs(carrying)}; proceeds ${rs(proceeds)}. ${i.reason}`,
        checks, amountPaise: cost, actions: blocked(checks) ? [] : [...actions, postJ(journalId, date, `Disposal of ${a.name}: ${i.reason}`, lines),
          { type: "ext", module: ASSETS_EXT, kind: "disposed", payload: { assetId: a.assetId, on: date, portionBp: bp, proceeds: proceeds.toString(), journalId } }],
        data: { cost: cost.toString(), accDep: accDep.toString(), accImp: accImp.toString(), carrying: carrying.toString(), proceeds: proceeds.toString(), gain: gain.toString(), journalId },
        sections: [{ title: "Disposal", kind: "table", columns: ["", "Amount"], money: [1], rows: [["Cost removed", cost.toString()], ["Accumulated depreciation removed", accDep.toString()],
          ["Accumulated impairment removed", accImp.toString()], ["Carrying amount", carrying.toString()], ["Proceeds", proceeds.toString()], [gain >= 0n ? "Gain" : "Loss", (gain >= 0n ? gain : -gain).toString()]] }],
        links };
    },
  };
  return [capitalise, depreciate, impair, estimate, dispose, ...taxOperations(svc)];
}

export const assetExtension = (svc: AssetService): ExtensionHandler => async (tx, ctx, a) => {
  if (a.kind !== "available" && a.kind !== "estimate" && a.kind !== "disposed" && a.kind !== "block" && a.kind !== "tax_year") throw new Error(`unknown assets action ${a.kind}`);
  try { return await svc.record(tx, ctx, a.kind, a.payload as Record<string, unknown>); }
  catch (e) { if (e instanceof AssetError) throw new OpsError(e.code, `${e.message} (nothing was applied)`, e.status); throw e; }
};

const TaxYear = z.number().int().min(1990).max(2200).describe("the tax year by the calendar year it starts in: 2026 is 1 April 2026 to 31 March 2027");
const Percent = z.number().min(0).max(100);

function taxOperations(svc: AssetService): OpDef<any>[] {
  const BlockInput = z.object({ blockId: Id.optional(), name: z.string().trim().min(2).max(120).describe("e.g. Plant and machinery (general), Computers, Furniture and fittings, Buildings (residential)"),
    fromYear: TaxYear, ratePercent: Percent.describe("the block's rate under Appendix I to the Income-tax Rules, 1962"),
    additionalRatePercent: Percent.optional().describe("additional depreciation under s.32(1)(iia) on eligible new plant (20%, or 35% in notified backward areas); none if the company pays tax under s.115BAA/115BAB"),
    openingWdv: Rupees(true).optional().describe("the block's written down value at the start of fromYear, from the last return (first definition only)"),
    source: z.string().trim().min(3).max(500).describe("where the rate comes from, e.g. Income-tax Rules 1962, Appendix I, Part A, III(1)") });
  const defineBlock: OpDef<z.infer<typeof BlockInput>> = {
    name: "define_tax_block", title: "Define an Income-tax block of assets", kind: "write", gate: "policy",
    personChecker: "a tax block and its rate are approved by a person other than the preparer",
    description: "Define a block of assets under the Income-tax Act, 1961 (s.2(11)) with its depreciation rate, any additional depreciation rate (s.32(1)(iia)), the source of the rate, and the written down value brought in from the last return; or change an existing block's rates from a later tax year. Tax depreciation is a separate book: nothing is posted to the ledger. Approved by a person other than the preparer.",
    input: BlockInput,
    async plan(ctx, i): Promise<Draft> {
      const s = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [];
      const blockId = i.blockId ?? stableId("taxblock", `${ctx.tenant}/${ctx.book}/${i.name.toLowerCase()}`);
      const b = s.blocks.get(blockId), lastClosed = Math.max(-1, ...s.closedYears.keys());
      checks.push({ label: "From a tax year that is not closed", ok: i.fromYear > lastClosed, blocking: true, detail: lastClosed >= 0 ? `closed to ${yearLabel(lastClosed)}` : undefined });
      if (b) checks.push({ label: "A rate change starts no earlier than the block", ok: i.fromYear >= b.fromYear, blocking: true, detail: `the block starts in ${yearLabel(b.fromYear)}` });
      if (b && i.openingWdv !== undefined && i.openingWdv !== b.openingWdv) checks.push({ label: "The brought-in value is set only when the block is first defined", ok: false, blocking: true,
        detail: `it is ${rs(b.openingWdv)} from ${yearLabel(b.fromYear)}; later years open on the closed schedule` });
      const rateBp = Math.round(i.ratePercent * 100), addBp = i.additionalRatePercent ? Math.round(i.additionalRatePercent * 100) : null;
      const payload = { blockId, name: i.name, fromYear: i.fromYear, rateBp, additionalRateBp: addBp, openingWdv: (b ? b.openingWdv : i.openingWdv ?? 0n).toString(), source: i.source };
      return { title: `${b ? "Change" : "Define"} tax block ${i.name}: ${i.ratePercent}% from ${yearLabel(i.fromYear)}`,
        summary: `${addBp ? `Additional depreciation ${i.additionalRatePercent}% on eligible new plant. ` : ""}${b ? "" : `Written down value brought in ${rs(i.openingWdv ?? 0n)}. `}Source: ${i.source}.`,
        checks, actions: blocked(checks) ? [] : [{ type: "ext", module: ASSETS_EXT, kind: "block", payload }], data: payload, links: [["Fixed assets", "/assets?tab=tax"]] };
    },
  };

  const CloseInput = z.object({ year: TaxYear });
  const closeYear: OpDef<z.infer<typeof CloseInput>> = {
    name: "close_tax_year", title: "Close a tax year's depreciation schedule", kind: "write", gate: "policy",
    personChecker: "a tax depreciation schedule is approved by a person other than its preparer",
    description: "Freeze the Income-tax depreciation schedule of a tax year (April to March) after it has ended: per block, the opening written down value, additions at full and half rate (put to use for less than 180 days), sale proceeds, depreciation, additional depreciation and the half carried to the next year, short-term capital gain or loss under s.50, and the closing value the next year opens on. Every asset in use must be in a block. Nothing is posted. Approved by a person other than the preparer.",
    input: CloseInput,
    async plan(ctx, i): Promise<Draft> {
      const s = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [];
      checks.push({ label: "Not already closed", ok: !s.closedYears.has(i.year), blocking: true });
      checks.push({ label: "The tax year has ended", ok: ctx.today > yearEnd(i.year), blocking: true, detail: `it ends on ${yearEnd(i.year)}` });
      const rows = taxYearBlocks(ctx.state, s, i.year).filter((r) => !s.closedYears.get(i.year)?.blocks.some((c) => c.blockId === r.blockId));
      checks.push({ label: "There are blocks for the year", ok: rows.length > 0, blocking: true, detail: rows.length ? undefined : "define the blocks first (define_tax_block)" });
      for (const r of rows) for (const p of r.problems) checks.push({ label: `${r.name}: ready`, ok: false, blocking: true, detail: p });
      const to = yearEnd(i.year);
      const loose = [...s.assets.values()].filter((a) => a.available && a.available.on <= to && a.heldBp > 0 && !s.assignments.has(a.assetId));
      checks.push({ label: "Every asset in use is in a block", ok: !loose.length, blocking: true, detail: loose.length ? `${loose.slice(0, 5).map((a) => a.name).join(", ")}${loose.length > 5 ? ` and ${loose.length - 5} more` : ""}` : undefined });
      const dep = rows.reduce((t, r) => t + r.depreciation + r.additional, 0n), gain = rows.reduce((t, r) => t + r.shortTermGain, 0n), loss = rows.reduce((t, r) => t + r.shortTermLoss, 0n);
      const blocks = rows.map((r) => ({ blockId: r.blockId, rateBp: r.rateBp, additionalRateBp: r.additionalRateBp, opening: r.opening.toString(), additionsFull: r.additionsFull.toString(),
        additionsHalf: r.additionsHalf.toString(), deductions: r.deductions.toString(), depreciation: r.depreciation.toString(), additional: r.additional.toString(),
        additionalCarried: r.additionalCarried.toString(), closing: r.closing.toString(), shortTermGain: r.shortTermGain.toString(), shortTermLoss: r.shortTermLoss.toString(), ceased: r.ceased }));
      return { title: `Close tax depreciation for ${yearLabel(i.year)}: ${rs(dep)}`,
        summary: `${rows.length} block(s); depreciation ${rs(dep)}${gain ? `, short-term capital gain ${rs(gain)} (s.50)` : ""}${loss ? `, short-term capital loss ${rs(loss)} (s.50)` : ""}.`,
        checks, amountPaise: dep, actions: blocked(checks) ? [] : [{ type: "ext", module: ASSETS_EXT, kind: "tax_year", payload: { year: i.year, blocks } }],
        sections: [{ title: `Depreciation as per the Income-tax Act, ${yearLabel(i.year)}`, kind: "table",
          columns: ["Block", "Rate", "Opening WDV", "Additions ≥180 days", "Additions <180 days", "Deductions", "Depreciation", "Additional", "Closing WDV", "s.50 gain", "s.50 loss"], money: [2, 3, 4, 5, 6, 7, 8, 9, 10],
          rows: rows.map((r) => [r.name, `${r.rateBp / 100}%`, r.opening.toString(), r.additionsFull.toString(), r.additionsHalf.toString(), r.deductions.toString(), r.depreciation.toString(),
            r.additional.toString(), r.closing.toString(), r.shortTermGain.toString(), r.shortTermLoss.toString()]) }],
        data: { year: i.year, blocks }, links: [["Fixed assets", "/assets?tab=tax"]] };
    },
  };

  const DtInput = z.object({ year: TaxYear, ratePercent: z.number().positive().max(100).describe("the enacted (or substantively enacted) tax rate including surcharge and cess, e.g. 25.168"),
    rateSource: z.string().trim().min(3).max(300).describe("the basis of the rate, e.g. s.115BAA: 22% + 10% surcharge + 4% cess"),
    recoverability: z.string().trim().min(3).max(1000).optional().describe("for a deferred tax asset: the evidence of future taxable profit it will be recovered against") });
  const deferredTax: OpDef<z.infer<typeof DtInput>> = {
    name: "provide_deferred_tax", title: "Provide deferred tax on fixed assets", kind: "write", gate: "policy",
    personChecker: "deferred tax is approved by a person other than its preparer",
    description: "At a closed tax year end (31 March), compare the books' carrying amount of the assets in Income-tax blocks with their tax written down value and post the change in deferred tax at the given rate: a liability when the books carry more (Ind AS 12 / IAS 12 temporary difference, AS 22 timing difference, FRS 102 s.29, ASC 740). A net deferred tax asset is recognised only with stated evidence of future taxable profit. Only deferred tax on fixed assets (lines marked dt=ppe) is adjusted. Approved by a person other than the preparer.",
    input: DtInput,
    async plan(ctx, i): Promise<Draft> {
      const s = await svc.state(ctx.tenant, ctx.book), checks: Check[] = [], date = yearEnd(i.year), fw = ctx.state.config.framework ?? "";
      const known = ["Ind AS", "IFRS", "US GAAP", "UK GAAP"].includes(fw);
      const term = known ? "temporary difference" : "timing difference";
      const standard = fw === "Ind AS" ? "Ind AS 12" : fw === "IFRS" ? "IAS 12" : fw === "US GAAP" ? "ASC 740" : fw === "UK GAAP" ? "FRS 102 s.29" : "AS 22";
      checks.push({ label: `Tax year ${yearLabel(i.year)} is closed`, ok: s.closedYears.has(i.year), blocking: true, detail: s.closedYears.has(i.year) ? undefined : "close it first (close_tax_year)" });
      const closed = s.closedYears.get(i.year);
      const taxWdv = closed ? closed.blocks.reduce((t, b) => t + BigInt(b.closing), 0n) : 0n;
      // The books' side: assets in a block, put to use by the year end, at their carrying amount on that date.
      const { ledgers } = assetLedgers(ctx.state, date);
      let carrying = 0n;
      const pending: string[] = [];
      for (const a of s.assets.values()) {
        if (!s.assignments.has(a.assetId) || !a.available || a.available.on > date) continue;
        const g = ledgers.get(a.assetId);
        if (!g) continue;
        carrying += g.cost - g.accDep - g.accImp;
        if (dueMonths(a, g, monthOf(date)).some((m) => chargeFor(a, g, m).amount > 0n)) pending.push(a.name);
      }
      checks.push({ label: `Book depreciation posted to ${monthOf(date)}`, ok: !pending.length, blocking: true, detail: pending.length ? `run depreciation first: ${pending.slice(0, 5).join(", ")}` : undefined });
      const diff = carrying - taxWdv, ppm = BigInt(Math.round(i.ratePercent * 10_000));
      const required = (diff * ppm + (diff >= 0n ? 500_000n : -500_000n)) / 1_000_000n; // positive: a liability
      // What is on the books now (debit positive), from lines marked as deferred tax on fixed assets.
      const held = new Map<string, bigint>();
      for (const [, j] of live(ctx.state)) {
        if (j.txnDate > date) continue;
        for (const l of j.lines) if (l.dimensions?.[DT_DIM] === DT_PPE && (l.accountId === "DTL" || l.accountId === "DTA")) held.set(l.accountId, (held.get(l.accountId) ?? 0n) + BigInt(l.amount));
      }
      const existing = [...held.values()].reduce((t, v) => t + v, 0n); // debit positive: an asset
      const target = -required, change = target - existing; // debit positive
      if (target > 0n) checks.push({ label: "A deferred tax asset is supported by evidence of future taxable profit", ok: !!i.recoverability, blocking: true,
        detail: i.recoverability ? undefined : `${standard}: give the evidence it will be recovered` });
      checks.push({ label: "There is a change to post", ok: change !== 0n, blocking: true, detail: change === 0n ? `deferred tax already ${rs(existing)}` : undefined });
      const tag = { [DT_DIM]: DT_PPE };
      const lines: Line[] = [];
      for (const [acc, v] of held) if (v !== 0n) lines.push({ accountId: acc, amount: (-v).toString(), dimensions: tag });
      if (target !== 0n) lines.push({ accountId: target > 0n ? "DTA" : "DTL", amount: target.toString(), dimensions: tag });
      lines.push({ accountId: "DTEXP", amount: (-change).toString(), dimensions: tag });
      const net = new Map<string, bigint>();
      for (const l of lines) net.set(l.accountId, (net.get(l.accountId) ?? 0n) + BigInt(l.amount));
      const posted = [...net].filter(([, v]) => v !== 0n).map(([accountId, v]) => ({ accountId, amount: v.toString(), dimensions: tag }) as Line);
      const { state, actions } = withAccounts(ctx.state, posted.map((l) => l.accountId));
      if (change !== 0n) validates(state, date, posted, checks);
      const kind = required >= 0n ? "liability" : "asset";
      return { title: `Deferred tax on fixed assets at ${date}: ${rs(required >= 0n ? required : -required)} ${kind}`,
        summary: `Carrying amount ${rs(carrying)} less tax written down value ${rs(taxWdv)} = ${term} ${rs(diff)} at ${i.ratePercent}% (${i.rateSource}); ${standard}. Change ${change < 0n ? "charged" : "credited"} to profit or loss: ${rs(change < 0n ? -change : change)}.`,
        checks, amountPaise: change < 0n ? -change : change,
        actions: blocked(checks) ? [] : [...actions, postJ(jid(ctx, `deferred-tax/${i.year}/${required}`), date, `Deferred tax on fixed assets, ${yearLabel(i.year)} (${standard})`, posted)],
        sections: [{ title: "Deferred tax on fixed assets", kind: "table", columns: ["", "Amount"], money: [1], rows: [["Carrying amount in the books", carrying.toString()],
          ["Tax written down value", taxWdv.toString()], [`${term[0]!.toUpperCase()}${term.slice(1)}`, diff.toString()], [`Deferred tax ${kind} required`, (required >= 0n ? required : -required).toString()],
          ["Already provided (asset positive)", existing.toString()], ["Charge (credit) to profit or loss", (-change).toString()]] }],
        data: { year: i.year, carrying: carrying.toString(), taxWdv: taxWdv.toString(), difference: diff.toString(), required: required.toString(), existing: existing.toString(), change: change.toString(), standard, term },
        links: [["Fixed assets", "/assets?tab=tax"]] };
    },
  };
  return [defineBlock, closeYear, deferredTax];
}
