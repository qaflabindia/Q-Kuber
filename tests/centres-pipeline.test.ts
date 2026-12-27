import {beforeAll,afterAll,it,expect} from 'vitest';
import {randomUUID,createHash} from 'node:crypto';
import {buildServer,Copilot,type Cell,type Reasoner} from '@kuber/core';
import type {CodingExecutor,CodingJob} from '../apps/core/src/capabilities/executor.ts';
import {centreReportOracle} from '../apps/core/src/capabilities/centre-profile.ts';
import {kuberTools} from '../apps/core/src/tools.ts';
import {CORE_AUTH_SECRET,enrol,signedInject,startCell} from './helpers.ts';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
/** Control-flow fixture only. Live model/source execution has its own Docker integration test. */
class FixtureExecutor implements CodingExecutor {
 jobs=new Map<string,CodingJob>();artifacts=new Map<string,any>();reject=false;runtimeWrong=false;
 async health(){return {status:'ok',model:'fixture/not-live',stack:{node:'fixture'},tools:['read','write','exec','check']};}
 async submit(b:any){if(this.jobs.has(b.id))return this.jobs.get(b.id)!;const digest=hash(b.id),artifact={digest,sourceTree:hash('source'),files:{'component.cjs':'fixture source'},contractHash:b.contractHash,tenant:b.tenant,book:b.book,requestId:b.requestId,commit:hash(b.id).slice(0,40),signature:hash(b.id+'signature')};this.artifacts.set(digest,artifact);const job={id:b.id,state:'validated',modelCalls:0,artifact:{digest,commit:artifact.commit,signature:artifact.signature,checks:b.cases.length}};this.jobs.set(b.id,job);return job;}
 async job(id:string){const j=this.jobs.get(id);if(!j)throw Error('not found');return j;}
 async retry():Promise<CodingJob>{throw Error('No failed attempts in this control-flow fixture');}
 async artifact(id:string){const a=this.artifacts.get(id);if(!a)throw Error('not found');return a;}
 async execute(b:any){return {digest:b.digest,output:this.reject||this.runtimeWrong?{rows:[],totals:{income:'9',expense:'9',surplus:'0'}}:centreReportOracle(b.input)};}
}
const executor=new FixtureExecutor();let cell:Cell,stop:()=>Promise<void>,app:ReturnType<typeof buildServer>,send:ReturnType<typeof signedInject>;
const T='centre-pipeline',B='main',P='superuser:root',A='admin:config',S='staff:staff';
const ask=(text:string,principal=P)=>send({method:'POST',tenant:T,principal,url:`/v1/tenants/${T}/books/${B}/copilot`,payload:{text}});
const api=(path:string,method:'GET'|'POST'='GET',payload?:unknown,principal=P)=>send({method,tenant:T,principal,url:`/v1/tenants/${T}/books/${B}${path}`,payload});
const centre=(kind='cost',code='SALES',over:Record<string,unknown>={})=>({kind,code,name:code+' team',owner:'Finance owner',parent:null,activeFrom:'2026-01-01',activeTo:null,revision:0,reason:'Responsibility reporting',commandId:randomUUID(),...over});
const post=(date:string,amount:string,dims:Record<string,string>={},income=false)=>cell.gl.execute(T,B,{kind:'PostJournal',journalId:randomUUID(),txnDate:date,narration:'Synthetic centre entry',lines:[{accountId:income?'FEES':'BIZEXP',amount:income?(-BigInt(amount)).toString():amount,dimensions:dims},{accountId:'BANK',amount:income?amount:(-BigInt(amount)).toString(),dimensions:{}}]},{principal:P});
let cost:any,profit:any;
async function prepare(kind:'cost'|'profit'){
 await ask(`Prepare Q-Kuber component ${kind}-centres`,A);let d=(await api('/agent/development')).json();const r=d.requests.filter((r:any)=>r.capabilityId===kind+'-centres').at(-1);const approve=await ask(`Approve Q-Kuber development ${r.requestId} ${r.contractHash}`,A);expect(approve.statusCode).toBe(200);d=(await api('/agent/development')).json();return d.requests.find((x:any)=>x.requestId===r.requestId);
}
beforeAll(async()=>{({cell,stop}=await startCell({value:'2026-10-27'},{codingExecutor:executor}));await enrol(cell,T,[P,A,S]);await cell.gl.openBook(T,B,T,'freelancer',P);app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET}});send=signedInject(app);});
afterAll(async()=>{await app?.close();await stop?.();});
it('cannot configure an uninstalled component',async()=>{expect((await api('/centres','POST',centre())).statusCode).toBe(409);});
it('approval submits one idempotent coding job and exposes the exact tested artifact',async()=>{cost=await prepare('cost');expect(cost.status).toBe('validated');expect(executor.jobs.size).toBe(1);const a=await api(`/agent/development/${cost.requestId}/artifact`);expect(a.statusCode).toBe(200);expect(a.json().digest).toBe(cost.job.artifact.digest);await ask(`Approve Q-Kuber development ${cost.requestId} ${cost.contractHash}`,A);expect(executor.jobs.size).toBe(1);});
it('failed independent finance validation prevents activation',async()=>{executor.reject=true;expect((await ask(`Release Q-Kuber component ${cost.requestId} ${cost.job.artifact.digest}`,A)).statusCode).toBe(409);expect((await api('/centres')).json().installed['cost-centres']).toBeUndefined();executor.reject=false;});
it('admin can release verified code and configure centres without reading balances',async()=>{expect((await ask(`Release Q-Kuber component ${cost.requestId} ${cost.job.artifact.digest}`,A)).statusCode).toBe(200);expect((await api('/centres','POST',centre(),A)).statusCode).toBe(200);expect((await ask('Show trial balance',A)).statusCode).toBe(403);});
it('configuration is idempotent, revision fenced and history sealed',async()=>{const body=centre('cost','HQ');const first=await api('/centres','POST',body,A);expect(first.statusCode).toBe(200);expect((await api('/centres','POST',body,A)).json().revision).toBe(1);expect((await api('/centres','POST',{...body,name:'Other'},A)).statusCode).toBe(409);expect((await api('/centres','POST',centre('cost','HQ'),A)).statusCode).toBe(409);});
it('rejects missing parents, cycles and invalid date hierarchies',async()=>{expect((await api('/centres','POST',centre('cost','CHILD',{parent:'MISSING'}))).statusCode).toBe(422);expect((await api('/centres','POST',centre('cost','CHILD',{parent:'HQ'}))).statusCode).toBe(200);expect((await api('/centres','POST',centre('cost','HQ',{parent:'CHILD',revision:1}))).statusCode).toBe(422);expect((await api('/centres','POST',centre('cost','HQ',{activeTo:'2026-06-30',revision:1}))).statusCode).toBe(422);});
it('staff cannot configure; direct GL rejects unknown, inactive and alias dimensions',async()=>{expect((await api('/centres','POST',centre('cost','NO'),S)).statusCode).toBe(403);await expect(post('2026-09-10','100',{costCentre:'UNKNOWN'})).rejects.toMatchObject({code:'centre_unknown'});await expect(post('2025-12-31','100',{costCentre:'SALES'})).rejects.toMatchObject({code:'centre_inactive'});await expect(post('2026-09-10','100',{costCenter:'SALES'})).rejects.toMatchObject({code:'centre_dimension_alias'});});
it('posts scoped centre amounts and preserves unassigned reconciliation and period cutoff',async()=>{await post('2026-09-10','4000000',{costCentre:'SALES'});await post('2026-09-11','1500000');await post('2026-10-01','999999',{costCentre:'SALES'});const r=await api('/centres/report?kind=cost&from=2026-09-01&to=2026-09-30');expect(r.statusCode).toBe(200);expect(r.json().totals).toEqual({income:'0',expense:'5500000',surplus:'-5500000'});expect(r.json().rows).toEqual(expect.arrayContaining([expect.objectContaining({centre:'SALES',expense:'4000000'}),expect.objectContaining({centre:'UNASSIGNED',expense:'1500000'})]));expect(r.json().details).toHaveLength(2);const tool=kuberTools(cell,{tenant:T,book:B,principal:P}).find(x=>x.name==='kuber_centre_report')!;expect((await tool.run({kind:'cost',from:'2026-09-01',to:'2026-09-30'})).completeness).toMatchObject({complete:true,returned:2});expect(r.json().details[0].href).toContain('focus=');});
it('cannot change centre dates to invalidate posted history',async()=>{expect((await api('/centres','POST',centre('cost','SALES',{revision:1,activeTo:'2026-08-31'}))).statusCode).toBe(409);});
it('installs profit centre operator by reusing verified local code and reports exact profit',async()=>{profit=await prepare('profit');expect((await ask(`Release Q-Kuber component ${profit.requestId} ${profit.job.artifact.digest}`,A)).statusCode).toBe(200);expect((await api('/centres','POST',centre('profit','SERVICES'),A)).statusCode).toBe(200);await post('2026-09-12','10000000',{profitCentre:'SERVICES'},true);await post('2026-09-13','2000000',{profitCentre:'SERVICES'});const r=(await api('/centres/report?kind=profit&from=2026-09-01&to=2026-09-30')).json();expect(r.totals).toEqual({income:'10000000',expense:'7500000',surplus:'2500000'});expect(r.rows.find((x:any)=>x.centre==='SERVICES')).toMatchObject({income:'10000000',expense:'2000000',surplus:'8000000'});});
it('runtime divergence fails closed rather than publishing unreconciled figures',async()=>{executor.runtimeWrong=true;expect((await api('/centres/report?kind=cost&from=2026-09-01&to=2026-09-30')).statusCode).toBe(409);executor.runtimeWrong=false;});
it.each(['cost','profit'])('stages a %s centre in pending plans until a person approves', async kind => {
  const code = kind === 'cost' ? 'AGENT-COST' : 'AGENT-PROFIT';
  const tool = kuberTools(cell, {tenant:T, book:B, principal:'agent:copilot', onBehalfOf:P})
    .find(x => x.name === 'kuber_prepare_centre')!;
  const {commandId: _, ...input} = centre(kind, code);
  const proposal = (await tool.run(input)).plan!;
  expect(proposal).toMatchObject({op:'prepare_centre', status:'proposed', gate:'human', needsPerson:true, requestedBy:P, journals:[]});
  expect((await cell.ops.pending(T,B)).some(p => p.planId === proposal.planId)).toBe(true);
  expect((await api('/centres')).json().items.some((x:any) => x.code === code)).toBe(false);
  await expect(cell.ops.commit(T, proposal.planId, 'agent:copilot', proposal.hash)).rejects.toThrow();
  await expect(cell.ops.commit(T, proposal.planId, P, proposal.hash)).resolves.toMatchObject({status:'committed'});
  expect((await api('/centres')).json().items).toContainEqual(expect.objectContaining({code, kind, revision:1}));
});
it("routes a legitimate centre creation request in chat to a staged master", async () => {
  const { commandId: _, ...input } = centre("cost", "CHAT-CENTRE");
  const reasoner: Reasoner = {
    name: "test:centre-staging",
    async nextStep(req) {
      expect(req.mandate).toContain("A request to use an existing centre does not request a new centre master");
      if (req.steps.some(step => step.tool === "kuber_prepare_centre"))
        return { action: "final", draft: "The cost centre is staged for approval.", status: "complete" };
      if (req.tools.some(tool => tool.name === "kuber_prepare_centre"))
        return { action: "tool", tool: "kuber_prepare_centre", args: input };
      return { action: "tool", tool: "kuber_find_tools", args: { query: "kuber_prepare_centre" } };
    },
    async compose() { return { reply: "The cost centre is staged for approval." }; },
  };
  const pilot = new Copilot(cell, reasoner, null, () => "2026-10-27");
  const answer = await pilot.ask({ tenant: T, book: B, principal: P },
    "Create a cost centre CHAT-CENTRE named CHAT-CENTRE team, owned by Finance owner, effective 2026-01-01 for responsibility reporting.");
  expect(answer.cards).toContainEqual(expect.objectContaining({ op: "prepare_centre", status: "proposed" }));
  expect((await api('/centres')).json().items.some((x:any) => x.code === "CHAT-CENTRE")).toBe(false);
});
it("stages accounts, account groups, items, suppliers, customers and assets without posting journals", async () => {
  const count = (await cell.gl.state(T, B)).journals.size;
  const tools = kuberTools(cell, { tenant: T, book: B, principal: "agent:copilot", onBehalfOf: P });
  const review = async (name: string, input: Record<string, unknown>, exists: () => Promise<boolean>) => {
    const { plan } = await tools.find(tool => tool.name === name)!.run(input);
    expect(plan).toMatchObject({ status: "proposed", needsPerson: true, journals: [] });
    expect(await exists()).toBe(false);
    expect(await cell.ops.commit(T, plan!.planId, P, plan!.hash)).toMatchObject({ status: "committed" });
    expect(await exists()).toBe(true);
  };
  const account = (id: string) => async () => (await cell.gl.state(T, B)).accounts.has(id);
  await review("kuber_prepare_account", { accountId: "STAGE-GROUP", name: "Staged expense group", nature: "expense", isGroupAccount: true }, account("STAGE-GROUP"));
  await review("kuber_prepare_account", { accountId: "STAGE-ACCT", name: "Staged expense account", nature: "expense", parentId: "STAGE-GROUP" }, account("STAGE-ACCT"));
  await review("kuber_prepare_stock_item", { itemId: "STAGE-ITEM", name: "Staged washers", baseUnit: "each", method: "fifo" },
    async () => (await cell.stock.state(T, B)).items.has("STAGE-ITEM"));
  for (const kind of ["vendor", "customer"]) {
    const partyId = `STAGE-${kind}`;
    await review("kuber_prepare_party", { partyId, name: `Staged ${kind}`, kind, effectiveFrom: "2026-01-01" },
      async () => !!await cell.parties.get(T, partyId));
  }
  await review("kuber_prepare_asset", { assetId: "STAGE-ASSET", name: "Staged workbench", assetClass: "Equipment", usefulLifeMonths: 60, residualValue: "125.50" },
    async () => (await cell.assets.state(T, B)).assets.has("STAGE-ASSET"));
  expect((await cell.assets.state(T, B)).assets.get("STAGE-ASSET")?.residualValue).toBe("12550");
  expect((await cell.gl.state(T, B)).journals.size).toBe(count);
});
it('rollback removes the installed feature without deleting centre or journal history',async()=>{const before=(await cell.gl.state(T,B)).seq;expect((await ask(`Rollback Q-Kuber component ${cost.requestId} ${cost.job.artifact.digest}`,A)).statusCode).toBe(200);expect((await api('/centres')).json().items.some((x:any)=>x.code==='SALES')).toBe(true);expect((await api('/centres')).json().installed['cost-centres']).toBeUndefined();expect((await cell.gl.state(T,B)).seq).toBe(before);await expect(post('2026-09-01','100',{costCentre:'UNKNOWN'})).rejects.toMatchObject({code:'centre_unknown'});});
