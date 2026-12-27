import {createHmac,createHash,randomUUID,timingSafeEqual} from 'node:crypto';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
/**
 * AGT-37: an executor failure the agent loop can act on. The local development model's output that Q-Kuber cannot use
 * (invalid JSON, an unknown tool) goes back to it as a correctable step; an unavailable model is a passing failure.
 */
function executorError(path:string,status:number,raw:unknown){
  const body=raw as {error?:unknown}|null;
  const code=typeof body?.error==='string'?body.error:'';
  const local=path==='/assist';
  const kind=local&&/invalid_reasoner/.test(code)?'rejected':status>=500||status===429?'unavailable':'rejected';
  const mapped=local&&/invalid_reasoner/.test(code)?'malformed_output':code||`executor_${status}`;
  const what=local&&/invalid_reasoner/.test(code)?"the local development model's answer was not a valid tool call or final answer":code||'request failed';
  return Object.assign(new Error(`Coding executor HTTP ${status}: ${what}`),{kind,detail:{status,code:mapped,local}});
}
export interface CodingJob {id:string;state:string;attempts?:number;attemptHistory?:unknown[];modelCalls?:number;events?:unknown[];error?:string;artifact?:{digest:string;commit:string;signature:string;checks:number}}
export interface CodingExecutor {
 web?(action:"search"|"fetch",request:Record<string,unknown>,signal?:AbortSignal):Promise<unknown>;
 workspace?(request:Record<string,unknown>,signal?:AbortSignal):Promise<{exitCode:number|null;output:string;operation?:string;state?:string}>;
 assist?(request:Record<string,unknown>,signal?:AbortSignal):Promise<{action:"tool";tool:string;args:Record<string,unknown>}|{action:"tools";calls:{tool:string;args:Record<string,unknown>}[]}|{action:"final";draft:string;status?:"complete"|"blocked"}>;
 health():Promise<{status:string;model:string;stack?:Record<string,string>;tools?:string[]}>;
 submit(body:Record<string,unknown>):Promise<CodingJob>;
 job(id:string):Promise<CodingJob>;
 retry(id:string,body:{tenant:string;book:string;requestId:string;contractHash:string;expectedAttempts:number}):Promise<CodingJob>;
 artifact(id:string):Promise<{digest:string;sourceTree:string;files:Record<string,string>;contractHash:string;tenant:string;book:string;requestId:string;commit:string;signature:string}>;
 execute(body:{tenant:string;book:string;digest:string;entry:string;input:unknown}):Promise<{output:unknown;digest:string}>;
}
export function codingExecutorFromEnv():CodingExecutor|null{
 const base=process.env.CODING_EXECUTOR_URL,secret=process.env.CODING_EXECUTOR_SECRET;if(!base||!secret)return null;
 const url=new URL(base);if(url.protocol!=='http:'||!['coding-executor','localhost','127.0.0.1'].includes(url.hostname))throw Error('Coding executor must be an instance-local service');
 const call=async<T>(method:string,path:string,body?:unknown,signal?:AbortSignal):Promise<T>=>{const raw=body===undefined?'':JSON.stringify(body),time=Date.now(),nonce=randomUUID(),signature=createHmac('sha256',secret).update(`${time}\n${nonce}\n${method}\n${path}\n${hash(raw)}`).digest('hex');const r=await fetch(base+path,{method,redirect:"error",headers:{'content-type':'application/json','x-kuber-coding':`${time}:${nonce}:${signature}`},...(raw?{body:raw}:{}),signal:AbortSignal.any([AbortSignal.timeout(path==='/assist'?310000:45000),...(signal?[signal]:[])])});if(!r.ok)throw executorError(path,r.status,await r.json().catch(()=>null));return r.json() as Promise<T>;};
 return {web:(action,request,signal)=>call('POST','/web/'+action,request,signal),workspace:(request,signal)=>call('POST','/workspace',request,signal),assist:(request,signal)=>call('POST','/assist',request,signal),health:()=>call('GET','/healthz'),submit:b=>call('POST','/jobs',b),retry:(id,b)=>call('POST','/jobs/'+id+'/retry',b),job:id=>call('GET','/jobs/'+id),artifact:async id=>{const artifact=await call<any>('GET','/artifacts/'+id);const {signature,...body}=artifact;const expected=createHmac('sha256',secret).update(JSON.stringify(body)).digest('hex');if(typeof signature!=='string'||signature.length!==64||!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))throw Error('Invalid component artifact signature');return artifact;},execute:b=>call('POST','/execute',b)};
}
export const codingJobId=(tenant:string,book:string,id:string)=>hash(`${tenant}|${book}|${id}`);
