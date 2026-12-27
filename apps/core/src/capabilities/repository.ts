import {readdirSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve,relative} from 'node:path';
import type {Cell} from '../cell.ts';
import {authorizeInstance} from './instance.ts';
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const rootFiles=new Set(['package.json','pnpm-workspace.yaml','Dockerfile','docker-compose.yml','tsconfig.json']);
/**
 * Tests Q-Kuber may read and seed, so a change can extend and run them (laksh, 10 Dec 2026): the top-level suites and their
 * helpers. The synthetic oracles (*-pipeline suites), fixtures, live and integration suites and eval/ stay out of reach.
 */
const TEST_FILE=/^tests\/[\w.-]+\.test\.ts$/, TEST_HELPERS=new Set(['tests/helpers.ts','tests/global-setup.ts']);
const testAllowed=(path:string)=>(TEST_FILE.test(path)&&!/-pipeline\.test\.ts$/.test(path))||TEST_HELPERS.has(path);
function allowed(path:string){return !path.split('/').some((p,i)=>p==='..'||p.startsWith('.')||/^(Secret|keys?|node_modules|eval|requirements)$/i.test(p)||(i>0&&/^tests$/i.test(p)))&&(rootFiles.has(path)||testAllowed(path)||/^(apps\/[^/]+\/src|modules\/[^/]+\/src|packages\/[^/]+\/src|services\/coding)\/.+\.(ts|svelte|json|mjs|md)$/.test(path)||/^(services\/agent-mw\/agentmw|apps\/[^/]+\/src)\/.+\.py$/.test(path))&&!path.endsWith('/centre-profile.ts');}
/**
 * Source files for a sandbox working copy, at their repository paths: each entry is a file or a folder, within the
 * same approved scope as source reading (no oracle tests, secrets or data). The root manifests come too, so the copy has
 * the workspace layout. Supervised run DG1 (19 Nov 2026): with an empty sandbox the agent rebuilt logic standalone
 * and proposed sandbox paths that cannot apply to Q-Kuber.
 */
export const SEED_MAX_FILES=400, SEED_MAX_BYTES=3_000_000;
export function sourceFiles(entries:string[]):{files:{path:string;content:string}[];bytes:number}{
 const all=listFiles(),want=new Set<string>();
 for(const raw of entries){const e=raw.trim().replace(/^\.?\/+/,'').replace(/\/+$/,'');if(!e)continue;
  const hit=all.filter(p=>p===e||p.startsWith(e+'/'));if(!hit.length)throw Error(`Nothing in the approved source scope matches ${e}`);hit.forEach(p=>want.add(p));}
 for(const m of rootFiles)if(all.includes(m))want.add(m);
 const files:{path:string;content:string}[]=[];let bytes=0;
 for(const path of [...want].sort()){const content=readFileSync(resolve(root,path),'utf8');bytes+=Buffer.byteLength(content);files.push({path,content});}
 if(files.length>SEED_MAX_FILES||bytes>SEED_MAX_BYTES)throw Error(`That is ${files.length} files, ${bytes} bytes; name the files or narrower folders you will change and depend on (at most ${SEED_MAX_FILES} files, ${SEED_MAX_BYTES} bytes)`);
 return {files,bytes};
}
export async function repositoryInspect(cell:Cell,tenant:string,principal:string,input:{path?:string;fromLine?:number;limit?:number;query?:string}){
 await authorizeInstance(cell,tenant,principal);
 // Search the source for a literal string (case-insensitive) within the same approved scope: without it the agent read files
 // one by one and searched its empty sandbox instead (supervised run DL2, 19 Nov 2026).
 if(input.query?.trim()){const q=input.query.trim().toLowerCase().slice(0,200),under=input.path?.replace(/\/+$/,'')??'',matches:{path:string;line:number;text:string}[]=[];let filesWithMatches=0;
  for(const path of listFiles()){if(under&&!path.startsWith(under+'/')&&path!==under)continue;const lines=readFileSync(resolve(root,path),'utf8').split('\n');let hit=false;
   for(let i=0;i<lines.length;i++)if(lines[i]!.toLowerCase().includes(q)){hit=true;if(matches.length<80)matches.push({path,line:i+1,text:lines[i]!.trim().slice(0,240)});}
   if(hit)filesWithMatches++;}
  return {query:input.query,filesWithMatches,matches,truncated:matches.length>=80};}
 if(input.path){if(!allowed(input.path))throw Error('Path is outside the approved source inspection scope');const target=realpathSync(resolve(root,input.path));if(relative(root,target).startsWith('..'))throw Error('Source path escapes the repository');const lines=readFileSync(target,'utf8').split('\n'),from=Math.max(1,input.fromLine??1),limit=Math.max(1,Math.min(input.limit??120,200));return {path:input.path,totalLines:lines.length,fromLine:from,lines:lines.slice(from-1,from-1+limit).map((text,i)=>({line:from+i,text})),complete:from-1+limit>=lines.length};}
 return {files:listFiles(),sourceSubmissionAllowed:false,scope:'Instance-local source inspection; protected test oracles, secrets and data stores excluded.'};
}
function listFiles(){
 const files:string[]=[];function walk(dir:string,prefix=''){for(const name of readdirSync(dir)){if(name.startsWith('.')||['node_modules','eval','requirements','agent','review','samples','Secret'].includes(name)||(prefix==='tests/'&&statSync(resolve(dir,name)).isDirectory()))continue;const path=prefix+name,full=resolve(dir,name);if(statSync(full).isDirectory()){if(path.split('/').length<7)walk(full,path+'/');}else if(allowed(path))files.push(path);}}
 walk(root);return files.sort();
}
