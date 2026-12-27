import {beforeAll,afterAll,it,expect} from 'vitest';
import {buildServer,type Cell} from '@kuber/core';
import {startCell,enrol,signedInject,CORE_AUTH_SECRET} from './helpers.ts';
import {prepareInstanceAction,decideInstanceAction,instanceStatus} from '../apps/core/src/capabilities/instance.ts';
import {repositoryInspect,sourceFiles} from '../apps/core/src/capabilities/repository.ts';
import {baselineCentreComponents} from '../apps/core/src/capabilities/baseline.ts';
import {centreCodingProfile,centreReportOracle} from '../apps/core/src/capabilities/centre-profile.ts';
// Instance administration is the System Owner's (instance.manage), on the deployment's operator binding; a tenant Superuser has neither.
const T='instance-controls',P='system_owner:bound',Q='system_owner:other',S='superuser:tenant',C='controller:finance';
let calls=0,target='container-1';const receipts=new Map<string,any>();
const client={async inventory(){return {project:'kuber',services:[{service:'coding-executor',id:target,state:'running'}]};},async execute(body:any){if(!receipts.has(body.id)){calls++;receipts.set(body.id,{...body,state:'succeeded',exitCode:0,output:'v22.23.4'});}return receipts.get(body.id);},async inspect(_t:string,_p:string,id:string){return receipts.get(id);}};
let cell:Cell,stop:()=>Promise<void>;
beforeAll(async()=>{({cell,stop}=await startCell({value:'2026-10-27'},{instanceClient:client,instanceOperators:[{tenant:T,principal:P}],baselineComponents:true}));await enrol(cell,T,[P,Q,S,C]);await cell.gl.openBook(T,'main',T,'freelancer',S);});
afterAll(async()=>stop?.());
const proposal=()=>prepareInstanceAction(cell,T,P,{operation:'exec',service:'coding-executor',command:'node --version',reason:'Verify toolchain'});
it('requires both System Owner authority and an explicit deployment operator binding',async()=>{await expect(instanceStatus(cell,T,Q)).rejects.toMatchObject({code:'not_instance_operator'});await expect(instanceStatus(cell,T,C)).rejects.toMatchObject({statusCode:403});await expect(instanceStatus(cell,T,S)).rejects.toMatchObject({statusCode:403});expect(calls).toBe(0);});
it('prepares an exact target without executing it; denies without a passkey',async()=>{const p=await proposal();expect(p.containerId).toBe(target);expect(p.command).toBe('node --version');expect(calls).toBe(0);await decideInstanceAction(cell,T,P,p.requestId,p.planHash,false);await expect(decideInstanceAction(cell,T,P,p.requestId,p.planHash,true,Date.now())).rejects.toMatchObject({code:'instance_already_decided'});expect(calls).toBe(0);});
it('rejects missing or stale passkey confirmation and changed plan hashes',async()=>{const p=await proposal();await expect(decideInstanceAction(cell,T,P,p.requestId,p.planHash,true)).rejects.toMatchObject({code:'step_up_required'});await expect(decideInstanceAction(cell,T,P,p.requestId,p.planHash,true,Date.now()-3600000)).rejects.toMatchObject({code:'step_up_required'});await expect(decideInstanceAction(cell,T,P,p.requestId,'0'.repeat(64),true,Date.now())).rejects.toMatchObject({code:'instance_plan_changed'});expect(calls).toBe(0);});
it('executes an approved operation once and exposes the durable receipt',async()=>{const p=await proposal();const receipt=await decideInstanceAction(cell,T,P,p.requestId,p.planHash,true,Date.now());expect(receipt.state).toBe('succeeded');await decideInstanceAction(cell,T,P,p.requestId,p.planHash,true,Date.now());expect(calls).toBe(1);expect((await instanceStatus(cell,T,P)).requests.find(x=>x.requestId===p.requestId).receipt.output).toBe('v22.23.4');});
it('refuses a replaced container before dispatch',async()=>{const p=await proposal();target='container-2';await expect(decideInstanceAction(cell,T,P,p.requestId,p.planHash,true,Date.now())).rejects.toMatchObject({code:'instance_target_changed'});expect(calls).toBe(1);});
it('rejects services outside the instance and protects the controller',async()=>{await expect(prepareInstanceAction(cell,T,P,{operation:'restart',service:'foreign',reason:'Test boundary'})).rejects.toMatchObject({code:'service_not_found'});});
it('source inspection excludes secrets, private tests, oracles and traversal',async()=>{const files=await repositoryInspect(cell,T,P,{});expect(files.files).toContain('package.json');for(const path of ['../key.md','key.md','tests/centres-pipeline.test.ts','tests/finance-monitor-pipeline.test.ts','tests/fixtures/x.csv','eval/agent/README.md','apps/core/src/capabilities/centre-profile.ts'])await expect(repositoryInspect(cell,T,P,{path})).rejects.toThrow('scope');expect((await repositoryInspect(cell,T,P,{path:'package.json',limit:2})).lines).toHaveLength(2);});
it('ships integrity-checked, tenant and book scoped baseline components',async()=>{const one=baselineCentreComponents(T,'main'),two=baselineCentreComponents(T,'other');expect(one.size).toBe(2);expect(one.get('cost-centres')!.baseline).toBe(true);expect(one.get('cost-centres')!.digest).not.toBe(two.get('cost-centres')!.digest);const app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET}});try{const r=await signedInject(app)({method:'GET',url:`/v1/tenants/${T}/books/main/centres`,tenant:T,principal:S});expect(r.statusCode).toBe(200);expect(r.json().installed['cost-centres'].baseline).toBe(true);}finally{await app.close();}});
it('keeps qualification holdouts separate from portable public examples',()=>{const a=centreCodingProfile('cost-centres','spec','a'),b=centreCodingProfile('cost-centres','spec','b');expect(a.publicCases).toHaveLength(6);expect(a.cases).toHaveLength(30);expect(a.publicCases).toEqual(b.publicCases);expect(a.cases.slice(6)).not.toEqual(b.cases.slice(6));for(const c of a.cases)expect(c.output).toEqual(centreReportOracle(c.input));});
// laksh, 10 Dec 2026: Q-Kuber may read and seed the top-level test suites, their helpers and Python under apps/*/src, so a
// change can extend and run its tests; the synthetic oracles stay out of reach.
it('source scope covers test suites, test helpers and Python under apps/*/src',async()=>{
  const files=(await repositoryInspect(cell,T,P,{})).files as string[];
  expect(files).toEqual(expect.arrayContaining(['tests/roles.test.ts','tests/helpers.ts']));
  // Python under apps/*/src is in scope (the report writer's renderer): a missing file is a missing file, not out of scope.
  await expect(repositoryInspect(cell,T,P,{path:'apps/core/src/no-such-renderer.py'})).rejects.toThrow(/ENOENT|no such file/);
  await expect(repositoryInspect(cell,T,P,{path:'apps/core/src/no-such-renderer.sh'})).rejects.toThrow('scope');
  expect(files.filter((f)=>f.startsWith('tests/')&&(f.endsWith('-pipeline.test.ts')||f.split('/').length>2))).toEqual([]);
  expect((await repositoryInspect(cell,T,P,{path:'tests/helpers.ts',limit:1})).lines).toHaveLength(1);
  expect(sourceFiles(['tests/roles.test.ts']).files.map((f)=>f.path)).toContain('tests/roles.test.ts');
  expect(()=>sourceFiles(['tests/centres-pipeline.test.ts'])).toThrow('approved source scope');
});
