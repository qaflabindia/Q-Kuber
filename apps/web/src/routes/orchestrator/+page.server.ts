import {fail} from '@sveltejs/kit';
import {randomUUID} from 'node:crypto';
import {api,ApiError} from '$lib/server/api';
import {stepUpAt} from '$lib/server/stepup';
import type {Actions,PageServerLoad} from './$types';
export const load:PageServerLoad=async({locals})=>{const a=api(locals.session!),book=locals.session!.book!;// Code changes are shown to instance operators only; anyone else gets null and sees no workbench.
 const [board,schedules,changes]=await Promise.all([a.orchestrator(book),a.schedules(book).catch(()=>[]),a.changes().catch(()=>null)]);return {board,schedules,changes,viewer:locals.session!.principal as string};};
export const actions:Actions={
 create:async({locals,request})=>{
  const form=await request.formData();
  try{
   await api(locals.session!).createTask(locals.session!.book!,{requestId:String(form.get('requestId')??randomUUID()),goal:String(form.get('goal')??''),project:String(form.get('project')??'').trim()||undefined,mode:String(form.get('mode')??'auto'),start:form.get('start')==='on'});
   return {saved:true};
  }catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not save task'});}
 },
 schedule:async({locals,request})=>{
  const form=await request.formData();
  const cadence=String(form.get('cadence')??'monthly');
  const day=Number(form.get('day')||0),due=String(form.get('due')??'').trim();
  try{
   await api(locals.session!).createSchedule(locals.session!.book!,{goal:String(form.get('goal')??''),cadence,mode:String(form.get('mode')??'finance'),leadDays:Number(form.get('leadDays')||0),
    ...(cadence==='once'?{due}:{day,...(due?{due}:{})})});
   return {scheduled:true};
  }catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not schedule'});}
 },
 scheduleDecide:async({locals,request})=>{
  const form=await request.formData();
  const action=String(form.get('action'));
  if(action!=='pause'&&action!=='resume'&&action!=='end')return fail(400,{message:'Unknown action'});
  try{await api(locals.session!).decideSchedule(locals.session!.book!,String(form.get('id')),action);return {saved:true};}
  catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not update the schedule'});}
 },
 change:async({locals,request,cookies})=>{
  const form=await request.formData();
  const action=String(form.get('action'));
  if(action!=='release'&&action!=='reject'&&action!=='withdraw')return fail(400,{message:'Unknown action'});
  const note=String(form.get('note')??'').trim()||undefined;
  try{
   // Release needs the passkey step-up the page just performed; reject and withdraw do not.
   await api(action==='release'?{...locals.session!,stepUpAt:stepUpAt(cookies,locals.session!)}:locals.session!).decideChange(String(form.get('id')),{action,note,...(action==='release'?{diffSha:String(form.get('diffSha'))}:{})});
   return {saved:true,message:action==='release'?'Change released. Download the patch and apply it through your deployment pipeline.':action==='reject'?'Change rejected.':'Change withdrawn.'};
  }catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not update the change'});}
 },
 message:async({locals,request})=>{
  const form=await request.formData();
  const text=String(form.get('text')??'').trim(),id=String(form.get('id')??'');
  if(!text)return fail(400,{message:'Write a message first.',thread:id});
  try{const r=await api(locals.session!).postTaskMessage(locals.session!.book!,id,text);return {saved:true,thread:id,message:r.answered?'Sent as your answer: the task continues with it.':'Sent. Q-Kuber reads it at its next step, or when the task runs again.'};}
  catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not send the message',thread:id});}
 },
 decide:async({locals,request})=>{
  const form=await request.formData();
  const action=String(form.get('action')??'');
  // An option button sends its text as the answer; otherwise the typed answer is used.
  const answer=action==='answer'?String(form.get('choice')??form.get('answer')??'').trim():undefined;
  if(action==='answer'&&!answer)return fail(400,{message:'Type an answer or choose an option.'});
  try{await api(locals.session!).decideTask(locals.session!.book!,String(form.get('id')),action,answer);return {saved:true};}
  catch(error){return fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:'Could not update task'});}
 },
};
