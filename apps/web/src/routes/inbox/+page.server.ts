import {fail} from '@sveltejs/kit';
import {api,ApiError} from '$lib/server/api';
import type {Actions,PageServerLoad} from './$types';
export const load:PageServerLoad=async({locals})=>{
 const a=api(locals.session!),book=locals.session!.book!;
 const [inbox,notifications,installs]=await Promise.all([a.inbox(book),a.notifications(book,{limit:30}).catch(()=>null),a.capabilityInstalls().catch(()=>[])]);
 return {inbox,notifications,installs};
};
const message=(error:unknown,fallback:string)=>fail(error instanceof ApiError?error.status:400,{message:error instanceof Error?error.message:fallback});
export const actions:Actions={
 handoff:async({locals,request})=>{
  const form=await request.formData();
  const status=String(form.get('status'));
  if(status!=='done'&&status!=='declined')return fail(400,{message:'Choose done or declined.'});
  try{await api(locals.session!).decideHandOff(locals.session!.book!,String(form.get('id')),status,String(form.get('note')??'').trim());return {saved:true};}
  catch(error){return message(error,'Could not update the hand-off');}
 },
 install:async({locals,request})=>{
  const form=await request.formData();
  const action=String(form.get('action'));
  if(action!=='install'&&action!=='decline')return fail(400,{message:'Choose install or decline.'});
  const mode=String(form.get('mode')??'auto');
  try{const r=await api(locals.session!).decideCapabilityInstall(String(form.get('id')),{action,...(mode==='approve'||mode==='auto'?{mode}:{}),note:String(form.get('note')??'').trim()||undefined});
   return {saved:true,message:r.status==='installed'?`${r.name} is installed; Q-Kuber can use it from the next task.`:`Declined: ${r.name}.`};}
  catch(error){return message(error,'Could not decide the install');}
 },
 read:async({locals,request})=>{
  const id=String((await request.formData()).get('id')??'');
  if(!id)return fail(400,{message:'Choose a notification.'});
  try{await api(locals.session!).markNotificationRead(locals.session!.book!,id);return {saved:true};}
  catch(error){return message(error,'Could not mark the notification read');}
 },
 memory:async({locals,request})=>{
  const form=await request.formData();
  const action=String(form.get('action'));
  if(action!=='confirm'&&action!=='forget')return fail(400,{message:'Unknown memory action.'});
  try{await api(locals.session!).memoryAction(locals.session!.book!,String(form.get('id')),action);return {saved:true};}
  catch(error){return message(error,'Could not update memory');}
 },
};
