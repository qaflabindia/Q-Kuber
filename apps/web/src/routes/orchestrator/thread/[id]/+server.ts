import {error,json} from '@sveltejs/kit';
import {api,ApiError} from '$lib/server/api';
import type {RequestHandler} from './$types';
/** AGT-29: a task's shared thread, read by the task card when it is opened and after each post. */
export const GET:RequestHandler=async({locals,params})=>{
 try{return json(await api(locals.session!).taskThread(locals.session!.book!,params.id),{headers:{'cache-control':'no-store'}});}
 catch(e){throw error(e instanceof ApiError?e.status:502,e instanceof Error?e.message:'Could not load the thread');}
};
