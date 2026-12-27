import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {codingGenerator} from '../src/coding.ts';
const fixture=JSON.parse(readFileSync(new URL('../capabilities/coding/tests.yaml',import.meta.url),'utf8'));
for(const example of fixture.cases)test(`portable coding contract: ${example.id}`,async()=>{
 const actions=structuredClone(example.actions);let checks=0;
 const generator=codingGenerator({location:'local',model:'portable-fixture',complete:async()=>JSON.stringify(actions.shift())},'Write correct in source.cjs.',{writablePaths:['source.cjs'],maxSteps:10,maxFileBytes:1000,maxTranscriptBytes:30000,sourceSubmissionAllowed:false},{authorize:async()=>{},check:async(_c,files)=>{checks++;return {passed:files['source.cjs']==='correct',output:'contract result'};}});
 const result=await generator.propose({key:example.id,project:'fixture',signal:new AbortController().signal},{id:example.id,project:'fixture',outcome:'correct',contract:'frozen'},{'source.cjs':'initial','public-test.cjs':'immutable'},1);
 assert.equal(result.files['source.cjs'],example.expected.source);assert.equal(checks,example.expected.checks);assert.equal(result.files['public-test.cjs'],'immutable');
});
