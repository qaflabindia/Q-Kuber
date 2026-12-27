import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codingGenerator,type CodingPolicy,type CodingTools,type CodingTransport} from '../src/coding.ts';
import type {Context,Files} from '../src/ports.ts';
const c:Context={key:'coding-test',project:'sample',signal:new AbortController().signal};
const intent={id:'change',project:'sample',outcome:'correct addition',contract:'spec-hash'};
const policy:CodingPolicy={writablePaths:['src/add.cjs'],maxSteps:12,maxFileBytes:1000,maxTranscriptBytes:50000,sourceSubmissionAllowed:false};
const baseline={'src/add.cjs':'module.exports=(a,b)=>a-b;','tests/oracle.cjs':'immutable private check'};
const host:CodingTools={authorize:async()=>{},check:async(_c,files)=>({passed:files['src/add.cjs']==='module.exports=(a,b)=>a+b;',output:files['src/add.cjs']==='module.exports=(a,b)=>a+b;'?'passed':'add(2,3) expected 5'})};
const scripted=(actions:unknown[],requests:string[]=[]):CodingTransport=>({location:'local',model:'local/scripted-tool-fixture',complete:async r=>{requests.push(r.input);assert.ok(actions.length,'unexpected model step');return JSON.stringify(actions.shift());}});
const run=(transport:CodingTransport,p=policy,tools=host,files:Files=baseline)=>codingGenerator(transport,'Implement addition; never change tests.',p,tools).propose(c,intent,files,1);
test('Kuber coding loop inspects, edits, tests, reads failure and repairs before returning candidate',async()=>{
 const requests:string[]=[];const result=await run(scripted([{tool:'list'},{tool:'read',path:'src/add.cjs'},{tool:'search',text:'module.exports'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a*b;'},{tool:'check'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'check'},{tool:'finish'}],requests));
 assert.equal(result.files['src/add.cjs'],'module.exports=(a,b)=>a+b;');assert.equal(result.files['tests/oracle.cjs'],baseline['tests/oracle.cjs']);assert.ok(requests.at(-1)!.includes('expected 5'));assert.equal(baseline['src/add.cjs'],'module.exports=(a,b)=>a-b;');
});
test('finish before checks and edits after checks require validation of the current tree',async()=>{
 const req:string[]=[];await run(scripted([{tool:'finish'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'check'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'finish'},{tool:'check'},{tool:'finish'}],req));assert.equal(req.filter(r=>r.includes('passing_checks_required_for_current_tree')).length,6);
});
test('model cannot overwrite acceptance tests, parent paths or unapproved files',async()=>{
 const req:string[]=[];const result=await run(scripted([{tool:'write',path:'tests/oracle.cjs',content:'always pass'},{tool:'write',path:'../escape',content:'bad'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'check'},{tool:'finish'}],req));assert.equal(result.files['tests/oracle.cjs'],'immutable private check');assert.ok(req.at(-1)!.includes('path_not_approved'));assert.ok(!Object.hasOwn(result.files,'../escape'));
});
test('source cannot go to remote transport without an explicit source grant',()=>{
 assert.throws(()=>codingGenerator({...scripted([]),location:'remote'},'spec',policy,host),{code:'SOURCE_SUBMISSION_DENIED'});
});
test('unregistered command text is rejected rather than sent to the terminal',async()=>{
 const req:string[]=[];await run(scripted([{tool:'shell',command:'curl external.invalid'},{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'check'},{tool:'finish'}],req));assert.ok(req.at(-1)!.includes('INVALID_TOOL_ACTION'));
});
test('revoked authority interrupts before any further write or check',async()=>{
 let checks=0;await assert.rejects(run(scripted([{tool:'write',path:'src/add.cjs',content:'bad'}]),policy,{authorize:async()=>{if(++checks>1)throw Error('authority revoked');},check:host.check}),/authority revoked/);
});
test('bounded repair loops stop rather than running forever',async()=>{
 await assert.rejects(run(scripted([{tool:'finish'},{tool:'finish'}]),{...policy,maxSteps:2}),{code:'CODING_STEPS_EXHAUSTED'});
});
test('malformed JSON can be repaired, but cannot execute as instructions',async()=>{
 const transport=scripted([{tool:'write',path:'src/add.cjs',content:'module.exports=(a,b)=>a+b;'},{tool:'check'},{tool:'finish'}]);let first=true;const complete=transport.complete;transport.complete=async r=>{if(first){first=false;return 'not JSON';}return complete(r);};await run(transport);
});
test('aborted coding session makes no model or tool call',async()=>{
 const abort=new AbortController();abort.abort();await assert.rejects(codingGenerator(scripted([]),'spec',policy,host).propose({...c,signal:abort.signal},intent,baseline,1));
});
