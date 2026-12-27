import {createHash,createHmac,timingSafeEqual,randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync,renameSync,readFileSync,existsSync} from 'node:fs';
import {dirname} from 'node:path';
export const hash=s=>createHash('sha256').update(s).digest('hex');
export const mac=(secret,s)=>createHmac('sha256',secret).update(s).digest('hex');
export function atomic(path,data){mkdirSync(dirname(path),{recursive:true});const temp=path+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(data),{mode:0o600});renameSync(temp,path);}
export const json=(path,fallback)=>existsSync(path)?JSON.parse(readFileSync(path,'utf8')):fallback;
export function assertion(secret,method,path,body){const time=Date.now(),nonce=randomUUID();return `${time}:${nonce}:${mac(secret,`${time}\n${nonce}\n${method}\n${path}\n${hash(body)}`)}`;}
const seen=new Map();
export function verify(secret,header,method,path,body){const [time,nonce,signature]=String(header??'').split(':');if(!secret||!time||!nonce||!/^[a-f0-9]{64}$/.test(signature??'')||Math.abs(Date.now()-Number(time))>60000||seen.has(nonce))return false;const expected=mac(secret,`${time}\n${nonce}\n${method}\n${path}\n${hash(body)}`);if(!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))return false;seen.set(nonce,Number(time));for(const[n,t]of seen)if(Date.now()-t>60000)seen.delete(n);return true;}

export const stable=value=>JSON.stringify(order(value));
function order(v){if(Array.isArray(v))return v.map(order);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,order(v[k])]));return v;}

/** Explicit retry of one failed, approved attempt. Keep the original immutable input. */
export function retryJob(job, approval) {
 for (const field of ['tenant','book','requestId','contractHash']) {
  if (job[field] !== approval[field]) throw Error('retry_conflict');
 }
 if (job.cancelled || job.state === 'cancelled') throw Error('retry_cancelled');
 if (job.state !== 'failed') return job;
 if (!Number.isInteger(approval.expectedAttempts) || approval.expectedAttempts !== (job.attempts ?? 0)) throw Error('retry_conflict');
 const {error,startedAt,finishedAt,events,modelCalls,lastModelResponse,artifact,...retained}=job;
 return {...retained,state:'queued',events:[],modelCalls:0,
  attemptHistory:[...(job.attemptHistory??[]),{attempt:job.attempts??0,state:job.state,error,startedAt,finishedAt,events:events??[],modelCalls:modelCalls??0}]};
}
