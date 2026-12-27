import { Account, ALL_EVENTS, Id, IsoDate, PartyKind, PartyTerms, TaxStatus } from "@kuber/contracts";
import { decide } from "@kuber/gl";
import type { Draft, ExtensionHandler, OpDef } from "@kuber/ops";
import { z } from "zod";
import { AssetRegistration } from "../asset-routes.ts";
import { StockItemInput } from "../stock-routes.ts";
import type { Cell } from "../cell.ts";

const PartyRegistration = z.strictObject({
  partyId: Id, entityId: Id, kind: PartyKind, name: z.string().trim().min(1).max(200),
  effectiveFrom: IsoDate, terms: PartyTerms.optional(), taxStatus: TaxStatus.optional(),
});
const PartyProposal = PartyRegistration.omit({ entityId: true });
const AssetFields = ALL_EVENTS.AssetRegistered.omit({ bookId: true, assetId: true }).extend({ assetId: Id });

function draft(title: string, actions: Draft["actions"], fields: Record<string, unknown>): Draft {
  return {
    title, summary: "Master creation staged for approval.", actions,
    sections: [{ title: "Master details", kind: "kv",
      rows: Object.entries(fields).filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, value === null ? "None" : typeof value === "object" ? JSON.stringify(value) : String(value)]) }],
  };
}

export function masterOperations(cell: Cell): OpDef<any>[] {
  return [
    {
      name: "prepare_account", kind: "write", gate: "human", title: "Stage an account or account group",
      description: "Stage creation of a chart account or a non-posting account group. Ask for the account ID, name and nature. Use isGroupAccount for a group. Set a parent, statement mapping or required dimension only when the user specifies it.",
      input: Account.strict(),
      async plan(ctx, account: z.output<typeof Account>) {
        const person = ctx.onBehalfOf ?? ctx.principal;
        await cell.identity.authorize(ctx.tenant, person, "account.add", { book: ctx.book });
        const command = { kind: "AddAccount" as const, account };
        decide(ctx.state, command, person);
        return draft(account.isGroupAccount ? "Review account group" : "Review account", [{ type: "gl", command }], account);
      },
    },
    {
      name: "prepare_stock_item", kind: "write", gate: "human", title: "Stage a stock item",
      description: "Stage a new stock item with its item code, name, unit, valuation method and stock category. Confirm missing required details. This creates no opening stock or transaction.",
      input: StockItemInput.extend({ itemId: Id }).strict(),
      async plan(ctx, fields: z.output<typeof StockItemInput>) {
        await cell.stock.setItem(ctx.tenant, ctx.book, ctx.onBehalfOf ?? ctx.principal, fields,
          { state: ctx.state, dryRun: true, createOnly: true });
        return draft("Review stock item", [{ type: "ext", module: "masters", kind: "stock", payload: fields }], fields);
      },
    },
    {
      name: "prepare_party", kind: "write", gate: "human", title: "Stage a supplier or customer",
      description: "Stage a supplier, customer or both for the current book's legal entity. Ask for the party code, name, kind and effective date. Party registration does not take payment details.",
      input: PartyProposal,
      async plan(ctx, input: z.output<typeof PartyProposal>) {
        const fields = PartyRegistration.parse({ ...input, entityId: ctx.state.entityId });
        await cell.parties.register(ctx.tenant, ctx.onBehalfOf ?? ctx.principal, fields, { dryRun: true });
        return draft("Review party master", [{ type: "ext", module: "masters", kind: "party", payload: fields }], fields);
      },
    },
    {
      name: "prepare_asset", kind: "write", gate: "human", title: "Stage a fixed asset master",
      description: "Stage a fixed asset or asset component with its ID, name, class, useful life and depreciation parameters. Registration does not capitalise the asset, create a journal or start depreciation.",
      input: AssetRegistration.extend({ assetId: Id }).strict(),
      async plan(ctx, input: z.output<typeof AssetRegistration>) {
        const { wdvRatePercent, ...rest } = input;
        const fields = AssetFields.parse({ ...rest, wdvRateBp: wdvRatePercent ? Math.round(wdvRatePercent * 100) : null });
        await cell.assets.register(ctx.tenant, ctx.book, ctx.onBehalfOf ?? ctx.principal, fields, { state: ctx.state, dryRun: true });
        return draft("Review fixed asset", [{ type: "ext", module: "masters", kind: "asset", payload: fields }],
          { ...fields, residualValue: `${fields.residualValue} paise` });
      },
    },
  ];
}

export function masterExtension(cell: Cell): ExtensionHandler {
  return async (tx, ctx, action) => {
    const person = ctx.approvedBy ?? ctx.principal;
    const options = { tx, state: ctx.state, commandId: ctx.planId };
    switch (action.kind) {
      case "stock": {
        const fields = StockItemInput.parse(action.payload);
        const item = await cell.stock.setItem(ctx.tenant, ctx.book, person, fields, { ...options, createOnly: true });
        return `Created stock item ${item.itemId}`;
      }
      case "party": {
        const fields = PartyRegistration.parse(action.payload);
        if (fields.entityId !== ctx.state.entityId) throw new Error("The plan's legal entity no longer matches the book");
        await cell.parties.register(ctx.tenant, person, fields, options);
        return `Registered party ${fields.partyId}`;
      }
      case "asset": {
        const fields = AssetFields.parse(action.payload);
        const asset = await cell.assets.register(ctx.tenant, ctx.book, person, fields, options);
        return `Registered asset ${asset.assetId}`;
      }
      default: throw new Error("Unknown master registration action");
    }
  };
}
