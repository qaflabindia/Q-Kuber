import { error, fail, redirect } from "@sveltejs/kit";
import { isIsoDate } from "@kuber/contracts";
import { api, ApiError, quantumApi } from "$lib/server/api";
import { paise, prepare } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!;
  if (!s.book) redirect(303, "/setup");
  const asked = url.searchParams.get("payOn") ?? "";
  const payOn = isIsoDate(asked) ? asked : undefined;
  const bankAccount = url.searchParams.get("bankAccount") ?? undefined;
  const most = (url.searchParams.get("limit") ?? "").trim();
  const limit = most ? paise(most) : null;
  try {
    const [run, accounts] = await Promise.all([
      quantumApi(s, s.book).paymentRun({ bankAccount, payOn, limit: limit ?? undefined }),
      api(s).accounts(s.book).catch(() => []),
    ]);
    const banks = accounts.filter((x) => x.nature === "asset" && x.is_cash_like).map((x) => ({ id: x.account_id, name: x.name }));
    return { run, banks, limit: limit ? most : "", badLimit: most !== "" && limit === null };
  } catch (e) {
    error(e instanceof ApiError ? e.status : 503, e instanceof ApiError ? e.message : "The payment run could not be loaded.");
  }
};

export const actions: Actions = {
  /** Hands the chosen bills to the ordinary payment proposal; another person approves it. */
  propose: async ({ request, locals }) => {
    const f = await request.formData();
    const itemIds = f.getAll("itemId").map(String).filter(Boolean);
    if (!itemIds.length) return fail(400, { message: "There is no bill to pay with this cash." });
    const limit = String(f.get("limit") ?? "");
    return prepare(locals, "payment_proposal", { bankAccount: String(f.get("bankAccount") ?? "BANK"), payOn: String(f.get("payOn") ?? "") || undefined, itemIds,
      ...(/^\d{1,15}$/.test(limit) && limit !== "0" ? { limit: (Number(BigInt(limit)) / 100).toFixed(2) } : {}) });
  },
};
