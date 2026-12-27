import {error,fail} from '@sveltejs/kit';
import {api,members,ApiError} from '$lib/server/api';
import type {Actions,PageServerLoad} from './$types';
const validBook=(s:string)=>/^[A-Za-z0-9_.:@+-]{1,200}$/.test(s);
export const load:PageServerLoad=async({locals,url})=>{
 const s=locals.session!,me=await members(s).me();
 if(!me.permissions.includes('settings.manage'))throw error(403,'Your role cannot approve component development.');
 const book=url.searchParams.get('book')??s.book??'';
 if(book&&!validBook(book))throw error(400,'Enter a valid book identifier.');
 const status=book?await api(s).development(book):null;const artifacts:Record<string,{files:Record<string,string>;digest:string;commit:string}>={};for(const r of status?.requests??[])if(r.status==='validated'||r.status==='active')try{artifacts[r.requestId]=await api(s).developmentArtifact(book,r.requestId);}catch{}return {book,status,artifacts};
};
export const actions:Actions={
 ask:async({locals,request})=>{
  const form=await request.formData(),book=String(form.get('book')??''),text=String(form.get('text')??'');
  if(!validBook(book)||!text.trim()||text.length>2000)return fail(400,{message:'Choose a book and enter a component request.'});
  try{return {answer:await api(locals.session!).ask(book,text,[],undefined,"administration")};}
  catch(e){return fail(e instanceof ApiError?e.status:502,{message:e instanceof Error?e.message:'The request could not be saved.'});}
 }
};
