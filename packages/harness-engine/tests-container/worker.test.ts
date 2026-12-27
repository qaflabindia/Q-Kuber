import { test } from "node:test";
import assert from "node:assert/strict";
import { ContainerEvaluator } from "../src/container.ts";
const context = { key: "test", project: "test", signal: AbortSignal.timeout(30_000) };
test("container evaluates a valid candidate", async () => {
  const evaluator = new ContainerEvaluator([{ input: 2, output: 4 }], "src/operator.cjs", "node:22-bookworm-slim");
  const result = await evaluator.evaluate(context, { "src/operator.cjs": "module.exports=x=>x*2" });
  assert.equal(result.checks[0]?.outcome, "passed");
});
test("container has no host key and cannot write its root or source", async () => {
  const evaluator = new ContainerEvaluator([{ input: null, output: [65534, false, "EROFS", "EROFS"] }], "src/operator.cjs", "node:22-bookworm-slim");
  const result = await evaluator.evaluate(context, { "src/operator.cjs": `module.exports=()=>{const fs=require('fs');const write=p=>{try{fs.writeFileSync(p,'x');return 'writable'}catch(e){return e.code}};return [process.getuid(),Boolean(process.env.OPENAI_API_KEY||process.env.ANTHROPIC_API_KEY),write('/probe'),write('/workspace/src/probe')]}` });
  assert.equal(result.checks[0]?.outcome, "passed");
});
test("container cannot make an external network connection", async () => {
  const evaluator = new ContainerEvaluator([{ input: null, output: "blocked" }], "src/operator.cjs", "node:22-bookworm-slim");
  const result = await evaluator.evaluate(context, { "src/operator.cjs": `module.exports=()=>new Promise(resolve=>{const socket=require('net').connect({host:'1.1.1.1',port:443});socket.on('connect',()=>{socket.destroy();resolve('connected')});socket.on('error',e=>resolve(['ENETUNREACH','EHOSTUNREACH'].includes(e.code)?'blocked':e.code));socket.setTimeout(2000,()=>{socket.destroy();resolve('timeout')})})` });
  assert.equal(result.checks[0]?.outcome, "passed");
});
