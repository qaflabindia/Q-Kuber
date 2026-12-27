/** Networkless command worker. Candidate processes have per-job OS identities and no instance secrets. */
import {readdirSync,mkdirSync,writeFileSync,readFileSync,existsSync,lstatSync,chownSync,chmodSync,rmSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {atomic,json} from './common.mjs';
import {workspaceDirectory,fileCommand,claimRequest} from './workspace.mjs';
import {pluginAction} from './plugins.mjs';
const plugins=process.env.KUBER_PLUGINS??'/plugins';
const root=process.env.CODING_QUEUE??'/queue';mkdirSync(root,{recursive:true});
function filesAt(dir,prefix='',out={}){for(const name of readdirSync(dir)){if(['.git','.home','.cache','.npm','.local','.config','.pnpm-store','node_modules'].includes(name))continue;const rel=prefix+name,path=join(dir,name),s=lstatSync(path);if(s.isSymbolicLink())throw Error('symlink_not_allowed');if(s.isDirectory())filesAt(path,rel+'/',out);else if(s.isFile()){if(s.size>1000000)throw Error('file_too_large');out[rel]=readFileSync(path,'utf8');}if(Object.keys(out).length>5000)throw Error('too_many_files');}return out;}
function own(dir,uid){chownSync(dir,uid,uid);for(const name of readdirSync(dir)){const p=join(dir,name);if(lstatSync(p).isDirectory())own(p,uid);else chownSync(p,uid,uid);}}
async function execute(dir,request){
 const persistent=request.mode==='workspace';
 const location=workspaceDirectory(root,persistent?request.workspace:dir.split('/').pop().replaceAll('-','').padEnd(64,'0'));
 const uid=location.uid;
 const workspace=location.directory;const fresh=!existsSync(workspace);mkdirSync(workspace,{recursive:true,mode:0o700});
 for(const[path,content]of Object.entries(request.files??{})){if(path.startsWith('/')||path.split('/').some(x=>!x||x==='.'||x==='..')||path.includes('\\')||typeof content!=='string')throw Error('bad_path');const target=join(workspace,path);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,content,{mode:0o644});}
 if(fresh){mkdirSync(join(workspace,'.home'),{mode:0o700});own(workspace,uid);}chmodSync(dir,0o711);
 // Plugin store requests are file copies done by this worker, never a job: job users cannot read the store.
 if(persistent&&String(request.action).startsWith('plugin-')){try{return {exitCode:0,output:JSON.stringify(pluginAction(plugins,workspace,uid,request))};}catch(error){return {exitCode:1,output:JSON.stringify({error:String(error.message)})};}}
 const command=persistent&&request.action!=='bash'?['python3','-c',fileCommand]:request.mode==='evaluate'?['node','-e',`const f=require('./'+process.argv[1]);let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',async()=>{try{const out=[];for(const x of JSON.parse(s))out.push(await f(x));process.stdout.write(JSON.stringify(out));}catch{process.exit(1)}});`,request.entry]:['/bin/bash','-c',request.command];
 const result=await new Promise(resolve=>{const child=spawn(command[0],command.slice(1),{cwd:workspace,uid,gid:uid,env:{PATH:'/opt/kuber-tools/bin:/opt/kuber-tools/python/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',HOME:join(workspace,'.home'),XDG_CACHE_HOME:join(workspace,'.home/.cache'),TMPDIR:join(workspace,'.home'),NODE_PATH:'/opt/playwright/node_modules',PLAYWRIGHT_BROWSERS_PATH:'/opt/playwright-browsers',CARGO_HOME:join(workspace,'.home/.cargo')},detached:true,stdio:['pipe','pipe','pipe']});let output='',size=0;const stop=()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}};const timer=setTimeout(stop,Math.min(request.timeoutMs??15000,persistent?600000:30000));for(const stream of[child.stdout,child.stderr])stream.on('data',c=>{size+=c.length;if(size>256000)stop();else output+=c;});child.on('error',()=>{});child.on('close',code=>{clearTimeout(timer);stop();resolve({exitCode:code??-1,output:output.slice(0,256000)});});child.stdin.on('error',()=>{});child.stdin.end(persistent&&request.action!=='bash'?JSON.stringify(request):request.mode==='evaluate'?JSON.stringify(request.inputs):'');});
 const response={...result,...(request.mode==='command'?{files:filesAt(workspace)}:{})};
 if(!persistent)rmSync(workspace,{recursive:true,force:true});
 return response;
}
const concurrency=Number(process.env.CODING_SANDBOX_CONCURRENCY??4);
if(!Number.isInteger(concurrency)||concurrency<1||concurrency>32)throw Error('invalid_sandbox_concurrency');
const active=new Set(),projects=new Set();
setInterval(()=>atomic(join(root,"heartbeat.json"),{at:Date.now()}),1000).unref();
async function processRequest(id,request){
 const dir=join(root,id);
 try{atomic(join(dir,'result.json'),await execute(dir,request));}
 catch(error){atomic(join(dir,'result.json'),{exitCode:-1,output:String(error.message)});}
 finally{
  active.delete(id);
  if(request.mode==='workspace')projects.delete(request.workspace);
  else {
   const location=workspaceDirectory(root,id.replaceAll('-','').padEnd(64,'0'));
   rmSync(location.directory,{recursive:true,force:true});
  }
 }
}
for(;;){
 for(const id of readdirSync(root)){
  if(active.size>=concurrency)break;
  if(!/^[a-f0-9-]{36}$/.test(id)||active.has(id))continue;
  const dir=join(root,id),request=json(join(dir,'request.json'));
  if(!request||json(join(dir,'result.json'))||(request.mode==='workspace'&&projects.has(request.workspace)))continue;
  if(!claimRequest(dir)){atomic(join(dir,'result.json'),{exitCode:-1,output:'A previous sandbox worker claimed this command without confirming its result. Review the workspace before submitting new work.'});continue;}
  active.add(id);
  if(request.mode==='workspace')projects.add(request.workspace);
  void processRequest(id,request).catch(()=>{active.delete(id);console.error('Sandbox result persistence failed');});
 }
 await new Promise(resolve=>setTimeout(resolve,100));
}
