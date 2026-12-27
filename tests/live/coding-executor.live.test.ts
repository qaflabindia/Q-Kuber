/** Actual Docker-local LLM -> isolated terminal/tests -> Git -> release -> centre configuration -> ledger report. */
import {describe,it,beforeAll,afterAll,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {buildServer,type Cell} from '@kuber/core';
import {codingExecutorFromEnv} from '../../apps/core/src/capabilities/executor.ts';
import {CORE_AUTH_SECRET,enrol,signedInject,startCell} from '../helpers.ts';
const enabled=process.env.KUBER_CODING_INTEGRATION==='1'&&process.env.KUBER_LIVE_LLM_APPROVED==='1';
const suite=enabled?describe:describe.skip;
suite('live Docker Q-Kuber development pipeline',()=>{
 let cell:Cell,stop:()=>Promise<void>,app:ReturnType<typeof buildServer>,send:ReturnType<typeof signedInject>;
 const T='coding-live-'+randomUUID().slice(0,8),B='main',P='superuser:root',A='admin:config';
 const proofs:any[]=[];
 const ask=(text:string,principal=A)=>send({method:'POST',tenant:T,principal,url:`/v1/tenants/${T}/books/${B}/copilot`,payload:{text}});
 const api=(path:string,method:'GET'|'POST'='GET',payload?:unknown,principal=P)=>send({method,tenant:T,principal,url:`/v1/tenants/${T}/books/${B}${path}`,payload});
 beforeAll(async()=>{const executor=codingExecutorFromEnv();if(!executor)throw Error('Configure CODING_EXECUTOR_URL and its secret');expect((await executor.health()).status).toBe('ok');({cell,stop}=await startCell({value:'2026-10-27'},{codingExecutor:executor}));await enrol(cell,T,[P,A]);await cell.gl.openBook(T,B,T,'freelancer',P);app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET}});send=signedInject(app);},60000);
 afterAll(async()=>{await app?.close();await stop?.();});
 it('Q-Kuber installs both components through the live model, configures and validates dated financial output, then rolls back without losing history',async()=>{
  for(const kind of ['cost','profit']){
   expect((await ask(`Prepare Q-Kuber component ${kind}-centres`)).statusCode).toBe(200);
   let status=(await api('/agent/development')).json(),request=status.requests.find((r:any)=>r.capabilityId===kind+'-centres');
   const approved=await ask(`Approve Q-Kuber development ${request.requestId} ${request.contractHash}`);expect(approved.statusCode,approved.body).toBe(200);
   const deadline=Date.now()+600000;let state='';
   while(Date.now()<deadline){status=(await api('/agent/development')).json();request=status.requests.find((r:any)=>r.requestId===request.requestId);if(request.status!==state){state=request.status;console.log(JSON.stringify({component:kind,state,job:request.job?.id,calls:request.job?.modelCalls}));}if(['validated','failed','cancelled'].includes(state))break;await new Promise(r=>setTimeout(r,1500));}
   expect(request.status,JSON.stringify(request.job)).toBe('validated');expect(request.job.modelCalls).toBeGreaterThan(0);expect(request.job.events.some((e:any)=>e.stage==='terminal'&&e.exitCode===0)).toBe(true);
   const release=await ask(`Release Q-Kuber component ${request.requestId} ${request.job.artifact.digest}`);expect(release.statusCode,release.body).toBe(200);
   const configured=await api('/centres','POST',{kind,code:'SALES',name:'Sales division',owner:'Finance controller',parent:null,activeFrom:'2026-01-01',activeTo:null,revision:0,reason:'Live synthetic acceptance',commandId:randomUUID()},A);expect(configured.statusCode,configured.body).toBe(200);
   proofs.push({kind,requestId:request.requestId,jobId:request.job.id,modelCalls:request.job.modelCalls,artifact:request.job.artifact,terminal:request.job.events.filter((e:any)=>e.stage==='terminal'),checks:request.job.events.filter((e:any)=>e.stage==='check')});
  }
  const post=async(date:string,account:string,amount:string,dims:Record<string,string>)=>cell.gl.execute(T,B,{kind:'PostJournal',journalId:randomUUID(),txnDate:date,narration:'Synthetic live centre acceptance',lines:[{accountId:account,amount,dimensions:dims},{accountId:'BANK',amount:(-BigInt(amount)).toString(),dimensions:{}}]},{principal:P});
  await post('2026-09-10','BIZEXP','4000000',{costCentre:'SALES',profitCentre:'SALES'});await post('2026-09-11','BIZEXP','1500000',{});await post('2026-09-12','FEES','-10000000',{profitCentre:'SALES'});await post('2026-10-01','BIZEXP','999999',{costCentre:'SALES',profitCentre:'SALES'});
  await expect(post('2026-09-15','BIZEXP','100',{costCentre:'UNKNOWN'})).rejects.toMatchObject({code:'centre_unknown'});
  const cost=await api('/centres/report?kind=cost&from=2026-09-01&to=2026-09-30'),profit=await api('/centres/report?kind=profit&from=2026-09-01&to=2026-09-30');expect(cost.statusCode,cost.body).toBe(200);expect(profit.statusCode,profit.body).toBe(200);expect(cost.json().totals).toEqual({income:'0',expense:'5500000',surplus:'-5500000'});expect(profit.json().totals).toEqual({income:'10000000',expense:'5500000',surplus:'4500000'});expect(profit.json().details).toHaveLength(3);
  const ledgerSeq=(await cell.gl.state(T,B)).seq,p=proofs[0];expect((await ask(`Rollback Q-Kuber component ${p.requestId} ${p.artifact.digest}`)).statusCode).toBe(200);expect((await cell.gl.state(T,B)).seq).toBe(ledgerSeq);expect((await api('/centres')).json().items).toHaveLength(2);
  writeFileSync('requirements/evidence/kuber-live-coding-centres-2026-10-27.json',JSON.stringify({ranAt:new Date().toISOString(),syntheticOnly:true,modelLocation:'Docker-local',sourceSubmittedToExternalProviders:false,proofs,costReport:cost.json(),profitReport:profit.json(),rollback:{passed:true,ledgerSeqPreserved:ledgerSeq,centreHistoryPreserved:true}},null,2)+'\n');
 },1500000);
});
