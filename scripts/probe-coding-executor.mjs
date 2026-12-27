// Run inside coding-executor. Synthetic source only; no finance data, cloud key or release action.
if(process.env.KUBER_LIVE_LLM_APPROVED!=="1")throw Error("Live LLM tests/probes require explicit user approval for this run; set KUBER_LIVE_LLM_APPROVED=1 only after approval.");
import {assertion,hash} from './services/coding/common.mjs';
import {randomUUID} from 'node:crypto';
const secret=process.env.CODING_EXECUTOR_SECRET;
async function call(method,path,body){const raw=body?JSON.stringify(body):'';const r=await fetch('http://localhost:8090'+path,{method,headers:{'content-type':'application/json','x-kuber-coding':assertion(secret,method,path,raw)},...(raw?{body:raw}:{})});if(!r.ok)throw Error('executor HTTP '+r.status+' '+await r.text());return r.json();}
const specification='Implement component.cjs as a CommonJS function accepting ONE OBJECT argument {a,b} and returning their exact sum for integer inputs. The public interface is module.exports = ({a,b}) => result; never use two positional arguments. Example: {a:2,b:3} returns 5. Inspect the available files and toolchain; use terminal execution if useful. Do not change README.md or package.json. Run checks and fix failures before finishing. Return tool actions only.';
const id=hash('synthetic-local-coder-'+Date.now());
await call('POST','/jobs',{id,requestId:randomUUID(),tenant:'synthetic',book:'probe',contractHash:hash(specification),specification,outcome:'Correct integer addition',entry:'component.cjs',files:{'component.cjs':'module.exports = ({a,b}) => a-b;','README.md':specification,'package.json':'{"type":"commonjs"}'},writablePaths:['component.cjs'],cases:[{input:{a:2,b:3},output:5},{input:{a:-5,b:8},output:3},{input:{a:0,b:0},output:0}]});
console.log(JSON.stringify({id,status:'submitted',syntheticOnly:true}));
for(let i=0;i<450;i++){await new Promise(r=>setTimeout(r,2000));const j=await call('GET','/jobs/'+id);if(['validated','failed'].includes(j.state)){console.log(JSON.stringify({id,state:j.state,modelCalls:j.modelCalls,artifact:j.artifact,error:j.error,events:j.events,syntheticOnly:true,sourceSubmittedToProviders:false}));process.exit(j.state==='validated'?0:1);}}
throw Error('probe deadline');
