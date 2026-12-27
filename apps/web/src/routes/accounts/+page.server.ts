import { fail } from "@sveltejs/kit";
import { api, ApiError, members } from "$lib/server/api";
import type { Actions, PageServerLoad } from "./$types";

const NATURES = ["asset", "liability", "equity", "income", "expense"] as const;
type Nature = typeof NATURES[number];

export const load: PageServerLoad = async ({ locals }) => {
  const s = locals.session!;
  const [accounts, me, centres] = await Promise.all([api(s).accounts(s.book!, locals.accounting!.to).catch(() => null), members(s).me().catch(() => null), api(s).centres(s.book!).catch(() => null)]);
  return { accounts, book: s.book!, asOf: locals.accounting!.to, canAdd: !!me?.permissions.includes("account.add"), centres };
};

export const actions: Actions = {
  create: async ({ request, locals }) => {
    const s = locals.session!;
    const f = await request.formData();
    const accountId = String(f.get("accountId") ?? "").trim();
    const name = String(f.get("name") ?? "").trim();
    const nature = String(f.get("nature") ?? "") as Nature;
    const type = String(f.get("type") ?? "posting");
    const parentId = String(f.get("parentId") ?? "").trim();
    const subledgerType = String(f.get("subledgerType") ?? "");
    const taxonomyTag = String(f.get("taxonomyTag") ?? "").trim();
    const effectiveTaxonomyTag = taxonomyTag || (subledgerType === "receivable" ? "BS.trade_receivables" : subledgerType === "payable" ? "BS.trade_payables" : "");
    const requireCostCentre = f.get("requireCostCentre") === "on";
    const requireProfitCentre = f.get("requireProfitCentre") === "on";
    const requiredDims = [...(requireCostCentre ? ["costCentre"] : []), ...(requireProfitCentre ? ["profitCentre"] : [])];
    const isGroupAccount = type === "group";
    const isContra = f.get("isContra") === "on";
    const isCashLike = f.get("isCashLike") === "on";
    if (!/^[A-Za-z0-9_.:@+-]{1,200}$/.test(accountId)) return fail(400, { message: "Account id may only use letters, numbers and . : @ + - _ (no spaces)." });
    if (!name) return fail(400, { message: "Enter the account name." });
    if (!(NATURES as readonly string[]).includes(nature)) return fail(400, { message: "Choose an account nature." });
    if (type !== "group" && type !== "posting") return fail(400, { message: "Choose a group or posting account." });
    if (subledgerType && !["receivable", "payable"].includes(subledgerType)) return fail(400, { message: "Choose a valid subledger type." });
    if (subledgerType === "receivable" && nature !== "asset") return fail(400, { message: "Receivables control accounts must be assets." });
    if (subledgerType === "payable" && nature !== "liability") return fail(400, { message: "Payables control accounts must be liabilities." });
    if (isGroupAccount && (isContra || isCashLike || subledgerType)) return fail(400, { message: "Groups cannot be marked contra, cash, or subledger control accounts." });
    if (requireCostCentre || requireProfitCentre) {
      const catalogue = await api(s).centres(s.book!).catch(() => null);
      if (!catalogue) return fail(409, { message: "Cannot confirm centre setup. Refresh the page and try again." });
      if (requireCostCentre && !catalogue.installed["cost-centres"]) return fail(409, { message: "Release the cost-centre component before requiring cost-centre allocation." });
      if (requireProfitCentre && !catalogue.installed["profit-centres"]) return fail(409, { message: "Release the profit-centre component before requiring profit-centre allocation." });
    }
    try {
      await api(s).createAccount(s.book!, { accountId, name, nature, ...(parentId ? { parentId } : {}), isGroupAccount, isContra,
        ...(subledgerType ? { subledgerType: subledgerType as "receivable" | "payable" } : {}),
        isControl: !!subledgerType, isCashLike, ...(effectiveTaxonomyTag ? { taxonomyTag: effectiveTaxonomyTag } : {}), requiredDims });
      return { ok: true, message: `${isGroupAccount ? "Group" : "Account"} ${name} (${accountId}) added.` };
    } catch (e) {
      const message = e instanceof ApiError ? e.message : "Q-Kuber's ledger service isn't reachable.";
      return fail(e instanceof ApiError ? (e.status >= 500 ? 502 : e.status) : 502, { message });
    }
  },
};
