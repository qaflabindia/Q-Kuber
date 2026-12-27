import {json} from '@sveltejs/kit';
import {api} from '$lib/server/api';
import type {RequestHandler} from './$types';
export const GET:RequestHandler=async({locals})=>json(await api(locals.session!).orchestrator(locals.session!.book!),{headers:{'cache-control':'no-store'}});
