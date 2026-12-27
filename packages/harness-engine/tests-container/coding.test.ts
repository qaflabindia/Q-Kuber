import {test} from 'node:test';
import assert from 'node:assert/strict';
import {codingGenerator,ContainerEvaluator} from '../src/index.ts';
const c={key:'coding-container',project:'sample',signal:AbortSignal.timeout(20000)};
test('interactive coding repairs a failed candidate against real isolated execution',async()=>{
 const worker=new ContainerEvaluator([{input:{a:2,b:3},output:5},{input:{a:-1,b:4},output:3}],'add.cjs','node:22-bookworm-slim');
 const actions=[{tool:'read',path:'add.cjs'},{tool:'write',path:'add.cjs',content:'module.exports=({a,b})=>a*b;'},{tool:'check'},{tool:'write',path:'add.cjs',content:'module.exports=({a,b})=>a+b;'},{tool:'check'},{tool:'finish'}];
 const outcomes:boolean[]=[];
 const generator=codingGenerator({location:'local',model:'scripted-action-fixture',complete:async()=>JSON.stringify(actions.shift())},'Add the two supplied numbers.',{writablePaths:['add.cjs'],maxSteps:8,maxFileBytes:1000,maxTranscriptBytes:20000,sourceSubmissionAllowed:false},{authorize:async()=>{},check:async(c,files)=>{const r=await worker.evaluate(c,files),passed=r.checks.every(r=>r.outcome==='passed');outcomes.push(passed);return {passed,output:passed?'contract passed':'contract failed'};}});
 const candidate=await generator.propose(c,{id:'addition',project:'sample',outcome:'addition',contract:'independent-oracle'},{'add.cjs':'module.exports=({a,b})=>a-b;'},1);
 assert.deepEqual(outcomes,[false,true]);assert.equal(candidate.files['add.cjs'],'module.exports=({a,b})=>a+b;');
});
