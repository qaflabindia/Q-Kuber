/** Independent synthetic oracle: source capture -> ledger -> monitor -> variance -> dated drill -> evidence -> restart. */
import {afterAll,beforeAll,expect,it} from 'vitest';
import type {FastifyInstance} from 'fastify';
import {readFileSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {MemoryKms} from '@kuber/crypto';
import {Cell,buildServer} from '@kuber/core';
import {uuid} from '@kuber/contracts';
import {comparativePeriod} from '../apps/core/src/finance-review.ts';
import {CORE_AUTH_SECRET,POLICY_DIR,enrol,signedInject,startCell} from './helpers.ts';
const T='finance-pipeline',B='main',P='superuser:finance',clock={value:'2026-10-27'},kms=new MemoryKms();
let cell:Cell,app:FastifyInstance,db:Awaited<ReturnType<typeof startCell>>['db'];
let send:ReturnType<typeof signedInject>;
const proofs:string[]=[];
const root=`/v1/tenants/${T}/books/${B}`;
const query='from=2026-09-01&to=2026-09-30';
const api=(path:string,principal=P)=>send({method:'GET',url:path,tenant:T,principal});
beforeAll(async()=>{
 const f=await startCell(clock,{kms});cell=f.cell;db=f.db;
 await enrol(cell,T,[P,'investor:read-published','admin:no-financial-read']);
 await cell.gl.openBook(T,B,T,'freelancer',P);
 await cell.gl.execute(T,B,{kind:'PostJournal',journalId:uuid(),txnDate:'2026-08-01',narration:'Synthetic opening funds',voucherType:'opening',lines:[{accountId:'BANK',amount:'10000000',dimensions:{}},{accountId:'OPENING',amount:'-10000000',dimensions:{}}]},{principal:P});
 for(const [date,text] of [['2026-08-12','Paid 40000 to AWS for subscription via bank'],['2026-09-12','Paid 55000 to AWS for subscription via bank'],['2026-09-18','Received 1 lakh from Acme for invoice 17 via bank']])await cell.channels.submitChat(T,B,text!,P,date!);
 await cell.settle();app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET},clock:()=>clock.value});send=signedInject(app);
});
afterAll(async()=>{await app?.close();await cell?.close();await db?.drop();if(proofs.length===6)writeFileSync('requirements/evidence/finance-monitor-pipeline-2026-10-27.json',JSON.stringify({syntheticOnly:true,liveModelCalls:0,verifiedQuestionIds:['BUS-01','BUS-02','BUS-03'],verifiedPipelineChecks:proofs,catalogueHash:createHash('sha256').update(readFileSync('capabilities/finance/questions.json')).digest('hex'),scope:'Posted cash/income/expense monitor, comparative account analysis, ledger/evidence drill, scope denial and restart replay only; remaining target scenarios are not certified by this run.'},null,2)+'\n');});
it('uses calendar comparison for a full month and an explicitly labelled equal-length comparison otherwise',()=>{
 expect(comparativePeriod({from:'2026-09-01',to:'2026-09-30'})).toEqual({from:'2026-08-01',to:'2026-08-31',label:'Previous calendar month'});
 expect(comparativePeriod({from:'2026-09-10',to:'2026-09-15'})).toEqual({from:'2026-09-04',to:'2026-09-09',label:'Preceding equal-length period'});
 expect(comparativePeriod({from:'2024-03-01',to:'2024-03-31'}).to).toBe('2024-02-29');
});
it('BUS-01 captures source instructions and produces independent expected cash and period movements',async()=>{
 const response=await api(root+'/finance/review?'+query);expect(response.statusCode,response.body).toBe(200);const data=response.json();
 expect(data.metrics).toEqual(expect.arrayContaining([expect.objectContaining({id:'cash',current:'10500000',prior:'6000000',change:'4500000'}),expect.objectContaining({id:'income',current:'10000000'}),expect.objectContaining({id:'expenses',current:'5500000',prior:'4000000',change:'1500000'}),expect.objectContaining({id:'surplus',current:'4500000'})]));
 expect((await cell.store.readEvents({tenantId:T,types:['TransactionExtracted','JournalPosted']})).length).toBeGreaterThan(3);
 proofs.push('source_capture_to_posted_ledger_to_monitor');
});
it('BUS-02 accounts reconcile exactly to the expense variance and the rules agent grounds its answer',async()=>{
 const data=(await api(root+'/finance/review?'+query)).json();
 expect(data.expenses).toEqual([expect.objectContaining({accountId:'BIZEXP',current:'5500000',prior:'4000000',change:'1500000',href:'/ledger/BIZEXP?'+query})]);
 const answer=await send({method:'POST',url:root+'/copilot',tenant:T,principal:P,payload:{text:'Expenses September 2026'}});
 expect(answer.statusCode,answer.body).toBe(200);expect(answer.json().reply).toContain('55,000');
 expect(answer.json().engine).toMatch(/rules/);proofs.push('account_variance_reconciles_and_agent_is_grounded');
});
it('BUS-03 drills through selected movements and opening balances to immutable evidence',async()=>{
 const balances=await api(root+'/accounts/BIZEXP/period-balances?'+query);expect(balances.json()).toMatchObject({opening:'4000000',closing:'9500000',debits:'5500000'});
 const lines=(await api(root+'/accounts/BIZEXP/lines?'+query+'&envelope=true')).json();expect(lines.items).toHaveLength(1);expect(lines.items[0]).toMatchObject({amount:'5500000',running:'9500000'});
 const evidence=await api(`/v1/tenants/${T}/evidence?q=${encodeURIComponent(lines.items[0].journal_id)}`);expect(evidence.statusCode).toBe(200);expect(evidence.json().length).toBeGreaterThan(0);
 proofs.push('dated_ledger_opening_and_source_approval_evidence');
});
it('denies investor and administrative access to private books and rejects malformed periods',async()=>{
 for(const p of ['investor:read-published','admin:no-financial-read'])expect((await api(root+'/finance/review?'+query,p)).statusCode).toBe(403);
 for(const q of ['from=2026-09-30&to=2026-09-01','from=2026-02-30&to=2026-03-31'])expect((await api(root+'/finance/review?'+q)).statusCode).toBe(400);
 proofs.push('scope_and_period_denials_before_financial_output');
});
it('later postings cannot contaminate the selected recognition period',async()=>{
 await cell.channels.submitChat(T,B,'Paid 100 to AWS for subscription via bank',P,'2026-10-01');await cell.settle();
 const data=(await api(root+'/finance/review?'+query)).json();expect(data.metrics.find((m:{id:string})=>m.id==='expenses').current).toBe('5500000');expect(data.metrics.find((m:{id:string})=>m.id==='cash').current).toBe('10500000');
 proofs.push('recognition_cutoff_is_preserved');
});
it('restarts the complete cell and safely replays intake without a duplicate financial effect',async()=>{
 const before=(await api(root+'/finance/review?'+query)).json();await app.close();await cell.close();
 cell=await Cell.start({databaseUrl:db.url,systemDatabaseUrl:db.systemUrl,policyDir:POLICY_DIR,kms,clock:()=>clock.value});app=buildServer(cell,{auth:{secret:CORE_AUTH_SECRET},clock:()=>clock.value});send=signedInject(app);
 await cell.channels.submitChat(T,B,'Paid 55000 to AWS for subscription via bank',P,'2026-09-12');await cell.settle();const after=(await api(root+'/finance/review?'+query)).json();expect(after.metrics).toEqual(before.metrics);expect(after.ledgerSeq).toBe(before.ledgerSeq);
 proofs.push('cell_restart_and_idempotent_intake_recovery');
});
