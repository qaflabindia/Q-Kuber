import { z } from "zod";
import { BrandUpdate, IsoDate, PUBLICATION_FORMATS } from "@kuber/contracts";
import { readGuard } from "./agent-tools.ts";
import { publish, statementPublication } from "./report-publication.ts";
import type { Cell } from "./cell.ts";
import type { ToolSpec, Who } from "./tools.ts";

const NoArgs = z.strictObject({});
const PublishInput = z.strictObject({ from: IsoDate, to: IsoDate, format: z.enum(PUBLICATION_FORMATS) })
  .refine(q => q.from <= q.to, "Start must precede end");

export function reportWriterTools(cell: Cell, who: Who): ToolSpec[] {
  const guard = async (name: string) => {
    await readGuard(cell, who, name);
    if (await cell.identity.toolDisabled(who.tenant, name)) throw new Error("This workspace disabled the report writer tool");
  };
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: "input", unrepresentable: "any" });
  return [
    { name: "kuber_get_report_brand", title: "Read report branding", readOnly: true, inputSchema: schema(NoArgs),
      description: "Read the authenticated workspace's report branding, logo and profile version.",
      async run(args) {
        NoArgs.parse(args);
        await guard("kuber_get_report_brand");
        const data = await cell.identity.reportBrand(who.tenant);
        return { text: `Report brand for ${data.organisation}, version ${data.version}`, data };
      } },
    { name: "kuber_update_report_brand", title: "Update report branding", readOnly: false, inputSchema: schema(BrandUpdate),
      description: "Save only the changed brand fields, with the version returned by kuber_get_report_brand. Requires delegation in Organisation settings. Use null to clear the PNG logo.",
      async run(args) {
        await guard("kuber_update_report_brand");
        const data = await cell.identity.updateReportBrand(who.tenant, who.book, who.principal, args);
        return { text: `Report branding saved at version ${data.version}`, data };
      } },
    { name: "kuber_publish_statements", title: "Publish financial statements", readOnly: true, inputSchema: schema(PublishInput),
      description: "Create a branded financial statement document for the granted book and dates. Returns file bytes as base64, filename, media type and SHA-256.",
      async run(args) {
        await guard("kuber_publish_statements");
        const { from, to, format } = PublishInput.parse(args);
        const b = await cell.reporting.fin.statements(who.tenant, who.book, { from, to });
        const { content, ...file } = await publish(statementPublication(b), await cell.identity.reportBrand(who.tenant), format, `statements-${who.book}-${from}-${to}`);
        return { text: file.filename, data: { ...file, encoding: "base64", bytes: content.toString("base64") } };
      } },
  ];
}
