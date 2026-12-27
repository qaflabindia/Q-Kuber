import {afterAll,beforeAll,expect,it} from "vitest";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {uuid, journalIdForRequest, type Envelope} from "@kuber/contracts";
import type {Cell} from "@kuber/core";
import {POLICY_DIR,enrol,startCell} from "./helpers.ts";
const clock={value:"2026-10-27"};let cell:Cell,stop:()=>Promise<void>;
const root="superuser:policy-root",fin="controller:policy-fin",sec="system_owner:policy-sec";
const csv=readFileSync(join(POLICY_DIR,"..","samples","hdfc_2026_10.csv"),"utf8");
beforeAll(async()=>{({cell,stop}=await startCell(clock));});afterAll(async()=>stop());
async function setup(t:string,approvals=0){await enrol(cell,t,[root,fin,sec]);await cell.gl.openBook(t,"main",t,"freelancer",root);await cell.identity.policyRegistry.registerLibrary(t);
 for(const p of cell.policies.policies){if(approvals>=1)await cell.identity.policyRegistry.approve(t,fin,p.contentHash,"finance");if(approvals>=2)await cell.identity.policyRegistry.approve(t,sec,p.contentHash,"security");}}
async function knownAws(t:string){await cell.channels.submitStatement(t,"main",csv,root);await cell.settle();const draft=(await cell.agent.queue(t)).find(d=>d.proposal.narration.includes("AWS"))!;expect(draft).toBeDefined();await cell.agent.approveDraft(t,draft.draft_id,root);await cell.settle();}
const freshCsv="Date,Narration,Chq/Ref No,Withdrawal Amt,Deposit Amt,Closing Balance\n21/10/2026,UPI/DR/999999999999/AWS/aws@axisbank,999999999999,3500.00,,100000.00\n";
async function hold(t:string,hashes=cell.policies.policies.filter(p=>p.policyId==="POL-502").map(p=>p.contentHash),on=clock.value){return cell.store.tenantTx(t,tx=>cell.identity.policyExecutionHold(t,hashes,on,tx));}
it("requires two independent approvals for the exact tenant and policy versions",async()=>{await setup("policy-none");expect(await hold("policy-none")).toMatch(/Finance and Security/);await setup("policy-one",1);expect(await hold("policy-one")).toMatch(/Finance and Security/);await setup("policy-both",2);expect(await hold("policy-both")).toBeNull();expect(await hold("policy-other")).toMatch(/missing/);});
it("rejects missing provenance and inactive dates",async()=>{expect(await hold("policy-both",[])).toMatch(/exact policy/);expect(await hold("policy-both",["0".repeat(64)])).toMatch(/not installed/);expect(await hold("policy-both",undefined,"2028-01-01")).toMatch(/overdue/);expect(await hold("policy-both",undefined,"2020-01-01")).toMatch(/not effective/);});
it("unapproved ingestion queues review, records a hold and leaves deterministic reads available",async()=>{await knownAws("policy-none");await cell.channels.submitStatement("policy-none","main",freshCsv,root);await cell.settle();const events=await cell.store.readEvents({tenantId:"policy-none",types:["PostingRequested","PolicyDecisionMade","DraftQueued"]});expect(events.filter(e=>e.type==="PostingRequested"&&(e.data as {autonomy:string}).autonomy!=="human")).toHaveLength(0);expect(events.some(e=>e.type==="DraftQueued")).toBe(true);expect(events.some(e=>(e.data as {executionHold?:string}).executionHold?.includes("Finance and Security"))).toBe(true);expect(await cell.reporting.trialBalance("policy-none","main")).toBeDefined();});
it("approved ingestion may use its existing bounded autonomous path",async()=>{await knownAws("policy-both");await cell.channels.submitStatement("policy-both","main",freshCsv,root);await cell.settle();const requests=await cell.store.readEvents({tenantId:"policy-both",types:["PostingRequested"]});const autonomous=requests.filter(e=>(e.data as {autonomy:string}).autonomy!=="human");expect(autonomous.length).toBeGreaterThan(0);expect(autonomous.every(e=>(e.data as {policyHashes?:string[]}).policyHashes?.length)).toBe(true);expect((await cell.gl.state("policy-both","main")).seq).toBeGreaterThan(0);});
it("revoking a policy approver invalidates autonomous eligibility",async()=>{await cell.identity.revoke("policy-both",root,sec);expect(await hold("policy-both")).toMatch(/no longer holds/);});

it("autonomous Operations commits need exact approved versions; a human may review an unapproved plan",async()=>{
 const t="policy-ops";await setup(t);await enrol(cell,t,["agent:fixture"],["main"]);
 const input={narration:"Small service receipt",amount:"300",direction:"in",account:"FEES"};
 const p=await cell.ops.plan(t,"main","agent:fixture","record",input);
 expect(p.policy?.hashes?.length).toBeGreaterThan(0);
 await expect(cell.ops.commit(t,p.planId,"agent:fixture",p.hash)).rejects.toMatchObject({code:"policy_approval_required"});
 expect((await cell.ops.get(t,p.planId)).status).toBe("proposed");
 await cell.ops.commit(t,p.planId,root,p.hash);
 const q=await cell.ops.plan(t,"main","agent:fixture","record",{...input,narration:"Approved receipt"});
 for(const policy of cell.policies.policies){await cell.identity.policyRegistry.approve(t,fin,policy.contentHash,"finance");await cell.identity.policyRegistry.approve(t,sec,policy.contentHash,"security");}
 expect(await cell.ops.commit(t,q.planId,"agent:fixture",q.hash)).toMatchObject({status:"committed"});
 const receipt=(await cell.store.readStream(t,`${t}/plan/${q.planId}`)).find(e=>e.type==="PlanApproved")!;expect(receipt.data).toMatchObject({policy:{hashes:q.policy!.hashes}});
});
it("the ledger rechecks approval after a posting request was queued",async()=>{
 const events=await cell.store.readEvents({tenantId:"policy-both",types:["PostingRequested"]});
 const original=events.find(e=>(e.data as {autonomy:string}).autonomy!=="human")!;expect(original).toBeDefined();
 const requestId=uuid(),before=(await cell.gl.state("policy-both","main")).seq;
 const queued={...original,eventId:uuid(),data:{...original.data as object,requestId}} as Envelope;
 await cell.gl.handler(queued);await cell.settle();
 expect((await cell.gl.state("policy-both","main")).seq).toBe(before);
 const rejects=await cell.store.readEvents({tenantId:"policy-both",types:["PostingRejected"]});
 expect(rejects.some(e=>(e.data as {requestId:string;reason:string}).requestId===requestId&&(e.data as {reason:string}).reason.startsWith("policy_approval_required:"))).toBe(true);
});

it("direct autonomous ledger commands cannot omit exact policy provenance",async()=>{
 await expect(cell.gl.execute("policy-ops","main",{kind:"PostJournal",journalId:uuid(),txnDate:clock.value,narration:"Missing provenance",autonomy:"L3",lines:[{accountId:"BANK",amount:"100",dimensions:{}},{accountId:"FEES",amount:"-100",dimensions:{}}]},{principal:"agent:fixture"})).rejects.toMatchObject({code:"policy_approval_required"});
});

it("replaying an already-posted journal returns its receipt without requiring new authority",async()=>{
 const original=(await cell.store.readEvents({tenantId:"policy-both",types:["PostingRequested"]})).find(e=>(e.data as {autonomy:string}).autonomy!=="human")!;
 const d=original.data as {requestId:string;txnDate:string;narration:string;lines:{accountId:string;amount:string;dimensions:Record<string,string>}[]};
 const before=(await cell.gl.state("policy-both","main")).seq;
 expect(await cell.gl.execute("policy-both","main",{kind:"PostJournal",journalId:journalIdForRequest("policy-both",d.requestId),txnDate:d.txnDate,narration:d.narration,autonomy:"L3",lines:d.lines},{principal:"agent:fixture"})).toEqual([]);
 expect((await cell.gl.state("policy-both","main")).seq).toBe(before);
});
