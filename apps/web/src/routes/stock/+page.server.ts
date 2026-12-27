import { fail } from "@sveltejs/kit";
import { stockApi } from "$lib/server/api";
import { paise, prepare, problem } from "$lib/server/subledger-page";
import type { Actions, PageServerLoad } from "./$types";

const ISO = /^\d{4}-\d{2}-\d{2}$/, QTY = /^\d+(\.\d{1,3})?$/;
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const rupees = (p: string) => (Number(BigInt(p)) / 100).toFixed(2);
/** Items typed by name or id: the id of the item whose id or name (any case) it is. */
async function resolver(api: ReturnType<typeof stockApi>, today: string) {
  const items = (await api.view(today).catch(() => null))?.items ?? [];
  return (x: string) => items.find((i) => i.itemId === x || i.name.toLowerCase() === x.toLowerCase())?.itemId ?? x;
}

/** FIN-INV-01..03: stock by item and location, valued and tied to the GL; movements as plans a person approves. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const s = locals.session!, a = stockApi(s, s.book!);
  const asked = url.searchParams.get("asOf") ?? "";
  const asOf = ISO.test(asked) ? asked : locals.accounting!.today;
  const from = locals.accounting!.from <= asOf ? locals.accounting!.from : asOf;
  const [view, movement] = await Promise.all([a.view(asOf).catch(() => null), a.movement(from, asOf).catch(() => null)]);
  return { asOf, from, view, movement, today: locals.accounting!.today };
};

export const actions: Actions = {
  item: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const units = str(f, "units").split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean).map((x) => { const [unit, factor] = x.split(/[:=]/).map((y) => y.trim()); return { unit: unit ?? "", factor: factor ?? "" }; });
    if (units.some((u) => !u.unit || !QTY.test(u.factor))) return fail(400, { code: "bad_units", message: "Other units as unit:base units in it, e.g. box:12." });
    try {
      await stockApi(s, s.book!).item({ name: str(f, "name"), baseUnit: str(f, "baseUnit"), units, method: str(f, "method") === "wavg" ? "wavg" : "fifo", batchTracked: str(f, "batch") === "yes",
        category: str(f, "category") || "stock_in_trade", ...(str(f, "itemId") ? { itemId: str(f, "itemId") } : {}) });
      return { done: "Item saved." };
    } catch (e) { return problem(e, "Could not save the item."); }
  },
  location: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    try { await stockApi(s, s.book!).location({ locationId: str(f, "locationId").toUpperCase(), name: str(f, "name"), active: true }); return { done: "Location saved." }; }
    catch (e) { return problem(e, "Could not save the location."); }
  },
  transfer: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    if (!QTY.test(str(f, "qty"))) return fail(400, { code: "bad_qty", message: "Enter the quantity." });
    try {
      await stockApi(s, s.book!).transfer({ itemId: str(f, "itemId"), qty: str(f, "qty"), unit: str(f, "unit") || null, from: str(f, "from"), to: str(f, "to"), batch: str(f, "batch") || null, date: str(f, "date"), reference: str(f, "reference") || null });
      return { done: "Transferred: quantity moved, value unchanged." };
    } catch (e) { return problem(e, "Could not transfer."); }
  },
  count: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    if (!QTY.test(str(f, "qty"))) return fail(400, { code: "bad_qty", message: "Enter the quantity counted." });
    try {
      const r = await stockApi(s, s.book!).count({ itemId: str(f, "itemId"), location: str(f, "location"), batch: str(f, "batch") || null, date: str(f, "date"), countedQty: str(f, "qty"), unit: str(f, "unit") || null, evidence: str(f, "evidence") });
      return prepare(locals, "post_count_variance", { countId: r.countId });
    } catch (e) { return problem(e, "Could not record the count."); }
  },
  receive: async ({ request, locals }) => {
    const f = await request.formData(), owned = str(f, "owned") !== "no", value = owned ? paise(f.get("value")) : "0";
    if (!QTY.test(str(f, "qty")) || value === null) return fail(400, { code: "bad_request", message: "Enter the quantity and the total cost in rupees." });
    return prepare(locals, "receive_stock", { itemId: str(f, "itemId"), qty: str(f, "qty"), ...(str(f, "unit") ? { unit: str(f, "unit") } : {}), location: str(f, "location"),
      ...(str(f, "batch") ? { batch: str(f, "batch") } : {}), date: str(f, "date") || undefined, ...(owned ? { value: rupees(value) } : {}), owned,
      ...(str(f, "partyId") ? { creditAccount: str(f, "creditAccount") || "CREDITORS", partyId: str(f, "partyId") } : {}), reference: str(f, "reference") || undefined });
  },
  issue: async ({ request, locals }) => {
    const f = await request.formData();
    if (!QTY.test(str(f, "qty"))) return fail(400, { code: "bad_qty", message: "Enter the quantity." });
    return prepare(locals, "issue_stock", { itemId: str(f, "itemId"), qty: str(f, "qty"), ...(str(f, "unit") ? { unit: str(f, "unit") } : {}), location: str(f, "location"),
      ...(str(f, "batch") ? { batch: str(f, "batch") } : {}), date: str(f, "date") || undefined, ...(str(f, "debitAccount") ? { debitAccount: str(f, "debitAccount") } : {}), reference: str(f, "reference") || undefined });
  },
  return: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "return_stock", { ofMove: str(f, "ofMove"), qty: str(f, "qty"), date: str(f, "date") || undefined, ...(str(f, "partyId") ? { partyId: str(f, "partyId") } : {}), reason: str(f, "reason") });
  },
  nrv: async ({ request, locals }) => {
    const f = await request.formData(), nrv = paise(f.get("nrv"));
    if (nrv === null) return fail(400, { code: "bad_amount", message: "Enter the net realisable value in rupees." });
    return prepare(locals, "write_down_stock", { itemId: str(f, "itemId"), nrv: rupees(nrv), date: str(f, "date") || undefined, reason: str(f, "reason") });
  },
  revalue: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "revalue_stock", { date: str(f, "date") || undefined });
  },
  /** Finished goods: a bill of materials ("item:qty" per line for components and by-products, by-products with ":nrv a unit"). */
  bom: async ({ request, locals }) => {
    const s = locals.session!, f = await request.formData();
    const rows = (k: string) => str(f, k).split(/[\n;]+/).map((x) => x.trim()).filter(Boolean).map((x) => x.split(/[:=,]/).map((y) => y.trim()));
    const id = await resolver(stockApi(s, s.book!), locals.accounting!.today);
    const components = rows("components").map(([itemId, qty]) => ({ itemId: id(itemId ?? ""), qty: qty ?? "" }));
    const byProducts = rows("byProducts").map(([itemId, qty, nrv]) => ({ itemId: id(itemId ?? ""), qty: qty ?? "", nrvPerUnit: nrv ?? "0" }));
    if (!components.length || [...components, ...byProducts].some((c) => !c.itemId || !QTY.test(c.qty)) || !QTY.test(str(f, "outputQty")))
      return fail(400, { code: "bad_bom", message: "Components one per line as item:quantity; by-products as item:quantity:value a unit." });
    try {
      await stockApi(s, s.book!).bom({ ...(str(f, "bomId") ? { bomId: str(f, "bomId") } : {}), outputItemId: str(f, "outputItemId"), outputQty: str(f, "outputQty"),
        effectiveFrom: str(f, "effectiveFrom") || locals.accounting!.today, components, byProducts, conversionCost: str(f, "conversionCost") || "0", note: str(f, "note") || null });
      return { done: "Bill of materials saved as a new version." };
    } catch (e) { return problem(e, "Could not save the bill of materials."); }
  },
  produce: async ({ request, locals }) => {
    const f = await request.formData();
    if (!QTY.test(str(f, "qty"))) return fail(400, { code: "bad_qty", message: "Enter the quantity made." });
    const id = await resolver(stockApi(locals.session!, locals.session!.book!), locals.accounting!.today);
    const actual = str(f, "actual").split(/[\n;]+/).map((x) => x.trim()).filter(Boolean).map((x) => { const [itemId, qty] = x.split(/[:=,]/).map((y) => y.trim()); return { itemId: id(itemId ?? ""), qty: qty ?? "" }; });
    if (actual.some((a) => !a.itemId || !QTY.test(a.qty))) return fail(400, { code: "bad_qty", message: "Actual usage one per line as item:quantity." });
    const conv = str(f, "conversionCost");
    return prepare(locals, "record_production", { bomId: str(f, "bomId"), qty: str(f, "qty"), location: str(f, "location"), ...(str(f, "componentLocation") ? { componentLocation: str(f, "componentLocation") } : {}),
      ...(str(f, "batch") ? { batch: str(f, "batch") } : {}), date: str(f, "date") || undefined, ...(actual.length ? { actual } : {}), ...(conv ? { conversionCost: conv } : {}), reference: str(f, "reference") || undefined });
  },
  postCount: async ({ request, locals }) => {
    const f = await request.formData();
    return prepare(locals, "post_count_variance", { countId: str(f, "countId") });
  },
};
