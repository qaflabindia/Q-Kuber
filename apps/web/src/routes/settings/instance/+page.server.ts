import {error,fail} from '@sveltejs/kit';
import {api,ApiError} from '$lib/server/api';
import {stepUpAt} from '$lib/server/stepup';
import type {PageServerLoad,Actions} from './$types';
export const load:PageServerLoad=async({locals})=>{
 try { return {state:await api(locals.session!).instance()}; }
 catch (e) {
  if(e instanceof ApiError) error(e.status,e.message);
  error(502,'Q-Kuber could not reach the instance service.');
 }
};
const problem=(e:unknown)=>fail(e instanceof ApiError?e.status:502,{message:e instanceof Error?e.message:'Instance operation failed.'});
export const actions:Actions={
 ask:async({locals,request})=>{const f=await request.formData(),text=String(f.get('text')??'').trim();if(!text||text.length>2000)return fail(400,{message:'Describe the instance task.'});try{return {answer:await api(locals.session!).ask('__instance__',text,[],undefined,'administration')};}catch(e){return problem(e);}},
 prepare:async({locals,request})=>{const f=await request.formData();try{await api(locals.session!).instancePrepare({operation:String(f.get('operation')),service:String(f.get('service')),command:String(f.get('command')??'').trim()||null,reason:String(f.get('reason'))});return {message:'Exact instance plan prepared for review.'};}catch(e){return problem(e);}},
 decide:async({locals,request,cookies})=>{const f=await request.formData(),decision=f.get('decision');if(!['approve','deny'].includes(String(decision)))return fail(400,{message:'Choose Approve or Deny.'});try{await api({...locals.session!,stepUpAt:stepUpAt(cookies,locals.session!)}).instanceDecide(String(f.get('requestId')),{planHash:String(f.get('planHash')),approve:decision==='approve'});return {message:decision==='approve'?'Approved operation dispatched. Its receipt shows the actual result.':'Operation denied.'};}catch(e){return problem(e);}},
};
