// Run inside the coding-tests Docker service: actual local model and isolated execution, synthetic ledger only.
if(process.env.KUBER_LIVE_LLM_APPROVED!=="1")throw Error("Live LLM tests/probes require explicit user approval for this run; set KUBER_LIVE_LLM_APPROVED=1 only after approval.");
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {Copilot} from '@kuber/core';
import {createGovernance} from './apps/core/src/copilot/governance/index.ts';
import {codingExecutorFromEnv} from './apps/core/src/capabilities/executor.ts';
import {baselineCentreComponents} from './apps/core/src/capabilities/baseline.ts';
import {centreCodingProfile} from './apps/core/src/capabilities/centre-profile.ts';
import {configureCentre,centreReport} from './apps/core/src/capabilities/centres.ts';
import {startCell,enrol} from './tests/helpers.ts';
const executor=codingExecutorFromEnv(),T='runtime-proof-'+randomUUID().slice(0,8),B='main',P='superuser:proof';
const health=await executor.health();assert.equal(health.status,'ok');
let qualification=0;for(const [kind,component] of baselineCentreComponents(T,B))for(const c of centreCodingProfile(kind,'qualification',randomUUID()).cases){const result=await executor.execute({tenant:T,book:B,digest:component.digest,entry:'component.cjs',input:c.input});assert.deepEqual(result.output,c.output);qualification++;}
const {cell,stop}=await startCell({value:'2026-10-27'},{codingExecutor:executor,baselineComponents:true});
try{
 await enrol(cell,T,[P]);await cell.gl.openBook(T,B,T,'freelancer',P);
 await configureCentre(cell,T,P,B,{kind:'cost',code:'SALES',name:'Sales division',owner:'Synthetic controller',parent:null,activeFrom:'2026-01-01',activeTo:null,revision:0,reason:'Verify bundled generated component',commandId:randomUUID()});
 await cell.gl.execute(T,B,{kind:'PostJournal',journalId:randomUUID(),txnDate:'2026-09-10',narration:'Synthetic bundled centre acceptance',lines:[{accountId:'BIZEXP',amount:'4000000',dimensions:{costCentre:'SALES'}},{accountId:'BANK',amount:'-4000000',dimensions:{}}]},{principal:P});
 const report=await centreReport(cell,T,P,B,'cost',{from:'2026-09-01',to:'2026-09-30'});assert.equal(report.totals.expense,'4000000');
 const agent=new Copilot(cell,null,null,()=> '2026-10-27',createGovernance(cell));
 const answer=await agent.ask({tenant:T,book:B,principal:P},'Inspect the actual coding runtime and report the installed Node, Python, Git and pnpm versions. Use the runtime inspection tool.',[],{mode:'administration'});
 assert.equal(answer.engine,'Kuber/local-administration');assert.ok(answer.trace.some(x=>x.tool==='kuber_dev_runtime'&&x.ok),JSON.stringify(answer));assert.notEqual(answer.outcome,'error',JSON.stringify(answer));
 const evidence={ranAt:new Date().toISOString(),syntheticOnly:true,sourceSubmittedToExternalProviders:false,qualificationCases:qualification,health,baselineReport:report,administration:{engine:answer.engine,outcome:answer.outcome,trace:answer.trace,reply:answer.reply}};
 writeFileSync('requirements/evidence/kuber-runtime-live-2026-10-27.json',JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify(evidence));
}finally{await stop();}
