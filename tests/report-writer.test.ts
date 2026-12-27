import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer, parseGrants } from "@kuber/core";
import { DEFAULT_REPORT_BRAND, draftProfile, PUBLICATION_FORMATS, PAYROLL_FIELDS } from "@kuber/contracts";
import { enrol, startCell, signedInject, CORE_AUTH_SECRET } from "./helpers.ts";
import { importedSchedule } from "../apps/core/src/statutory-publications.ts";
import { Layout } from "../apps/core/src/accounting-registers.ts";

const T = "report-writer", B = "main", owner = "superuser:publisher", writer = "agent:publication";
const token = "test-publication-grant-000000000";
const range = {from:"2026-07-01",to:"2026-07-31"};
const base = `/v1/tenants/${T}/books/${B}`;
let fixture: Awaited<ReturnType<typeof startCell>>;
let app: ReturnType<typeof buildServer>, client: Client;
let send: ReturnType<typeof signedInject>;
beforeAll(async () => {
  fixture = await startCell({value:range.to});
  const {cell}=fixture;
  await enrol(cell,T,[owner]);
  await cell.gl.openBook(T,B,T,"freelancer",owner);
  for(const [date,n,amount] of [["2026-06-30","opening","10525"],["2026-07-12","receipt","2300"]] as const)
    await cell.gl.execute(T,B,{kind:"PostJournal",journalId:n,txnDate:date,narration:"Receipt & settlement",lines:[
      {accountId:"BANK",amount,dimensions:{}},{accountId:"OPENING",amount:"-"+amount,dimensions:{}}]}, {principal:owner});
  await cell.settle();
  await cell.identity.setOrganisation(T,owner,{...draftProfile("service","IN","Publication Fixture"),reportBrandEditor:writer},0);
  app = buildServer(cell,{auth:{secret:CORE_AUTH_SECRET},mcpGrants:parseGrants(JSON.stringify({[token]:{tenant:T,book:B,principal:writer}}))});
  send=signedInject(app);
  const url=await app.listen({host:"127.0.0.1",port:0});
  client=new Client({name:"report-writer-test",version:"1"});
  await client.connect(new StreamableHTTPClientTransport(new URL(url+"/mcp"),{requestInit:{headers:{authorization:"Bearer "+token}}}));
});
afterAll(async()=>{ await client?.close(); await app?.close(); await fixture?.stop(); });

describe("tenant report writer",()=>{
  it("exposes a scoped, versioned MCP brand editor and preserves branding on legacy profile saves",async()=>{
    const names=(await client.listTools()).tools.map(t=>t.name);
    expect(names).toEqual(expect.arrayContaining(["kuber_get_report_brand","kuber_update_report_brand","kuber_publish_statements"]));
    const read=await client.callTool({name:"kuber_get_report_brand",arguments:{}});
    expect(read.structuredContent).toMatchObject({version:1,brand:DEFAULT_REPORT_BRAND});
    const update={name:"kuber_update_report_brand",arguments:{expectedVersion:1,changes:{footer:"Internal review",style:"compact"}}};
    expect((await client.callTool(update)).structuredContent).toMatchObject({version:2,brand:{footer:"Internal review"}});
    expect((await client.callTool(update)).isError).toBe(true);
    const identity=fixture.cell.identity;
    const profile=draftProfile("service","IN","Publication Fixture Ltd");
    const saved=await identity.setOrganisation(T,owner,profile,2);
    expect(saved.profile.reportBrand?.style).toBe("compact");
    expect(saved.profile.reportBrandEditor).toBe(writer);
    const forbidden={expectedVersion:3,changes:{footer:"Wrong writer"}};
    await expect(identity.updateReportBrand(T,"other",writer,forbidden)).rejects.toThrow();
    await expect(identity.updateReportBrand("other",B,writer,forbidden)).rejects.toThrow();
    await expect(identity.updateReportBrand(T,B,"agent:other",forbidden)).rejects.toThrow();
    const published=await client.callTool({name:"kuber_publish_statements",arguments:{...range,format:"md"}});
    expect(published.structuredContent).toMatchObject({encoding:"base64",filename:expect.stringContaining(".md")});
    await identity.setOrganisation(T,owner,{...saved.profile,reportBrandEditor:null},3);
    expect((await client.callTool({...update,arguments:{...forbidden,expectedVersion:4}})).isError).toBe(true);
  });

  it.each(PUBLICATION_FORMATS)("exports a reconciled bank book as %s with the byte hash",async format=>{
    const res=await send({method:"POST",url:base+"/report-writer/export",tenant:T,principal:owner,
      payload:{...range,kind:"bank",format,columns:["Balance","Debit","Document"]}});
    expect(res.statusCode,res.statusCode===200 ? "" : res.body).toBe(200);
    expect(createHash("sha256").update(res.rawPayload).digest("hex")).toBe(res.headers["x-content-sha256"]);
    if(format==="docx") expect(res.rawPayload.subarray(0,2).toString()).toBe("PK");
    else if(format==="pdf") expect(res.rawPayload.subarray(0,5).toString()).toBe("%PDF-");
    else {expect(res.body).toContain("128.25 Dr");expect(res.body).toContain("105.25 Dr");expect(res.body).toContain("Publication Fixture");}
  });

  it("exports both stored GST version totals and current working figures",async()=>{
    await fixture.cell.tax.prepareReturn(T,B,owner,"GSTR-1","2026-07");
    const res=await send({method:"POST",url:base+"/report-writer/export",tenant:T,principal:owner,
      payload:{...range,period:"2026-07",kind:"GSTR-1",format:"html"}});
    expect(res.statusCode).toBe(200);expect(res.body).toContain("Recorded return v1 · prepared");
    expect(res.body).toContain("Current books");expect(res.body).not.toContain("Acknowledgement ");
  });
  it("renders prepared tax and payroll schedules, rejects duplicate members and days outside the wage month",()=>{
    for(const [kind,line] of [["epfo","100000000001,Example,1000,900,800,900,80,60,35,2"],["esi","1000000001,Example,20,1000,7.50,32.50,"],["itr","Business income,Depreciation,-150.20,Asset schedule A"]] as const){
      const q=Layout.parse({...range,kind,format:"md",reference:"Reviewed payroll or tax schedule A",period:kind==="itr"?"AY 2026–27":"2026-02",schedule:PAYROLL_FIELDS[kind].join(",")+"\n"+line});
      expect(importedSchedule(q).at(-1)?.rows).toHaveLength(1);
      if(kind!=="itr") expect(()=>importedSchedule({...q,schedule:q.schedule+"\n"+line})).toThrow(/duplicate/i);
      if(kind==="esi") expect(()=>importedSchedule({...q,schedule:q.schedule.replace("Example,20","Example,30")})).toThrow(/days/i);
    }
  });
});
