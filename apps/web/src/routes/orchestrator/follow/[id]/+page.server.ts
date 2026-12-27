/**
 * AGT-29: a task's shared thread for the people on it who do not own it: a colleague who may approve
 * its plans, or a person in a role its work was handed to. The core decides who may see it.
 */
import {error,fail} from '@sveltejs/kit';
import {api,ApiError} from '$lib/server/api';
import type {Actions,PageServerLoad} from './$types';
export const load:PageServerLoad=async({locals,params})=>{
 try{return {thread:await api(locals.session!).taskThread(locals.session!.book!,params.id),id:params.id,viewer:locals.session!.principal as string};}
 catch(e){throw error(e instanceof ApiError?e.status:502,e instanceof ApiError?e.message:'Q-Kuber\'s ledger service isn\'t reachable.');}
};
export const actions:Actions={
 message:async({locals,request,params})=>{
  const text=String((await request.formData()).get('text')??'').trim();
  if(!text)return fail(400,{message:'Write a message first.'});
  try{const r=await api(locals.session!).postTaskMessage(locals.session!.book!,params.id,text);return {saved:true,message:r.answered?'Sent as your answer: the task continues with it.':'Sent. Q-Kuber reads it at its next step, or when the task runs again.'};}
  catch(e){return fail(e instanceof ApiError?e.status:400,{message:e instanceof Error?e.message:'Could not send the message'});}
 },
};
