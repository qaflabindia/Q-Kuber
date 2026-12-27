/**
 * Plugin store: sidecars Kuber develops for a tenant, kept on the host, outside every container volume, in the
 * project's plugins/ folder (gitignored), mounted only into the sandbox worker at /plugins.
 *
 *   /plugins/<tenant>/<name>/<version>/plugin.json   manifest: what it does, runtime, start command, port, health,
 *                                                     who saved it and from which project, every file's SHA-256
 *   /plugins/<tenant>/<name>/<version>/src/...        the code, exactly as tested in the sandbox project
 *
 * Rules: a version is immutable (written to a temporary folder, then renamed into place; never overwritten);
 * tenants are separate folders and every call names its tenant (set by core, never by the model); symlinks,
 * oversized trees and files that look like credentials are refused; files are owned by the store's owner (the VM
 * user who owns the plugins/ folder) and are not readable by sandbox job users. Saving never runs a plugin.
 */
import {readdirSync,readFileSync,writeFileSync,mkdirSync,lstatSync,statSync,existsSync,renameSync,rmSync,chownSync,chmodSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';

export const TENANT=/^[a-z0-9][a-z0-9-]{0,79}$/;
export const NAME=/^[a-z][a-z0-9-]{1,62}$/;
export const VERSION=/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const LIMITS={files:2000,fileBytes:2_000_000,totalBytes:20_000_000,manifestBytes:8000};
const SKIP=new Set(['.git','.home','.cache','.npm','.local','.config','.pnpm-store','node_modules','__pycache__','.venv','.pytest_cache','target','dist','build']);
const SECRET=/(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*['"][^'"\s]{8,}['"])/i;
const sha=b=>createHash('sha256').update(b).digest('hex');
const fail=m=>{throw Error(m);};

export function safeRelative(p){return typeof p==='string'&&p.length>0&&p.length<=1000&&!p.startsWith('/')&&!p.includes('\\')&&!p.includes('\0')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..');}
export const compareVersions=(a,b)=>{const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]-y[i];return 0;};
/** The digest of a plugin version: its sorted file list with each file's hash. */
export const digestOf=files=>sha(JSON.stringify(files.map(f=>[f.path,f.sha256])));

function walk(root,rel,out){
 const abs=rel?join(root,rel):root,s=lstatSync(abs);
 if(s.isSymbolicLink())fail('symlink_not_allowed: '+rel);
 if(s.isDirectory()){for(const n of readdirSync(abs).sort()){if(SKIP.has(n))continue;walk(root,rel?rel+'/'+n:n,out);}return;}
 if(!s.isFile())return;
 if(s.size>LIMITS.fileBytes)fail('file_too_large: '+rel);
 out.add(rel);if(out.size>LIMITS.files)fail('too_many_files');
}
function storeRoot(store){if(!existsSync(store)||!statSync(store).isDirectory())fail('plugin_store_unavailable');const s=statSync(store);return {uid:s.uid,gid:s.gid};}
// Mode before owner: the sandbox worker has CHOWN but not FOWNER, so it cannot chmod what it no longer owns.
function ownDir(path,o){if(!existsSync(path))mkdirSync(path,{mode:0o750});const s=statSync(path);if(s.uid===o.uid&&s.gid===o.gid)return;chmodSync(path,0o750);chownSync(path,o.uid,o.gid);}
function ownTree(path,o){const s=lstatSync(path);if(s.isDirectory()){for(const n of readdirSync(path))ownTree(join(path,n),o);chmodSync(path,0o750);}else chmodSync(path,0o640);chownSync(path,o.uid,o.gid);}
function checkTenant(t){if(!TENANT.test(String(t)))fail('invalid_tenant');}
function checkName(n){if(!NAME.test(String(n)))fail('invalid_plugin_name');}

/** Copy the tested files of a sandbox project into a new, immutable plugin version. */
export function savePlugin(store,workspace,plugin){
 const owner=storeRoot(store);
 checkTenant(plugin.tenant);checkName(plugin.name);if(!VERSION.test(String(plugin.version)))fail('invalid_plugin_version');
 const manifestIn=plugin.manifest??{};if(Buffer.byteLength(JSON.stringify(manifestIn))>LIMITS.manifestBytes)fail('manifest_too_large');
 const wanted=plugin.paths?.length?plugin.paths:['.'];
 const rels=new Set();
 for(const p of wanted){
  if(p==='.'){walk(workspace,'',rels);continue;}
  if(!safeRelative(p))fail('invalid_path: '+p);
  if(!existsSync(join(workspace,p)))fail('path_not_found: '+p);
  if(p.split('/').some(x=>SKIP.has(x)))fail('path_excluded: '+p);
  walk(workspace,p,rels);
 }
 if(!rels.size)fail('nothing_to_save: the project has no files');
 let total=0;const files=[];
 for(const rel of [...rels].sort()){
  const bytes=readFileSync(join(workspace,rel));total+=bytes.length;if(total>LIMITS.totalBytes)fail('plugin_too_large');
  if(!bytes.includes(0)&&SECRET.test(bytes.toString('utf8')))fail('credential_like_content: '+rel+' (plugins may not carry secrets; read them from the workspace key store at run time)');
  files.push({path:rel,sha256:sha(bytes),bytes:bytes.length,content:bytes});
 }
 const tenantDir=join(store,plugin.tenant),nameDir=join(tenantDir,plugin.name),final=join(nameDir,plugin.version);
 if(existsSync(final))fail('version_exists: plugin versions are immutable; save a higher version');
 ownDir(tenantDir,owner);ownDir(nameDir,owner);
 const tmp=join(nameDir,`.tmp-${plugin.version}-${process.pid}-${Date.now()}`);
 try{
  mkdirSync(join(tmp,'src'),{recursive:true,mode:0o750});
  for(const f of files){const target=join(tmp,'src',f.path);mkdirSync(dirname(target),{recursive:true,mode:0o750});writeFileSync(target,f.content,{mode:0o640});}
  const listed=files.map(({content:_c,...f})=>f),digest=digestOf(listed);
  const manifest={schema:'kuber.plugin/1',kind:'sidecar',tenant:plugin.tenant,name:plugin.name,version:plugin.version,...manifestIn,files:listed,digest};
  writeFileSync(join(tmp,'plugin.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o640});
  ownTree(tmp,owner);
  if(existsSync(final))fail('version_exists: plugin versions are immutable; save a higher version');
  renameSync(tmp,final);
  return {saved:true,tenant:plugin.tenant,name:plugin.name,version:plugin.version,path:`plugins/${plugin.tenant}/${plugin.name}/${plugin.version}`,files:listed.length,bytes:total,digest};
 }finally{rmSync(tmp,{recursive:true,force:true});}
}

function readVersion(dir){
 const manifest=JSON.parse(readFileSync(join(dir,'plugin.json'),'utf8'));
 let intact=Array.isArray(manifest.files)&&digestOf(manifest.files)===manifest.digest;
 if(intact)for(const f of manifest.files){const p=join(dir,'src',f.path);if(!safeRelative(f.path)||!existsSync(p)||lstatSync(p).isSymbolicLink()||sha(readFileSync(p))!==f.sha256){intact=false;break;}}
 return {manifest,intact};
}
const versionsOf=dir=>existsSync(dir)?readdirSync(dir).filter(v=>VERSION.test(v)&&existsSync(join(dir,v,'plugin.json'))).sort(compareVersions):[];

/** The tenant's plugins, newest version first, each checked against its recorded hashes. */
export function listPlugins(store,tenant,name){
 storeRoot(store);checkTenant(tenant);if(name!==undefined)checkName(name);
 const root=join(store,tenant);if(!existsSync(root))return {tenant,plugins:[]};
 const plugins=[];
 for(const n of readdirSync(root).filter(x=>NAME.test(x)&&(name===undefined||x===name)).sort()){
  const versions=versionsOf(join(root,n)).reverse().map(v=>{try{const {manifest:m,intact}=readVersion(join(root,n,v));
   return {version:v,intact,digest:m.digest,description:m.description??null,runtime:m.runtime??null,command:m.command??null,port:m.port??null,health:m.health??null,files:m.files?.length??0,createdBy:m.createdBy??null,createdAt:m.createdAt??null};}
   catch{return {version:v,intact:false,error:'unreadable manifest'};}});
  if(versions.length)plugins.push({name:n,latest:versions[0].version,versions});
 }
 return {tenant,plugins};
}

/** Copy a plugin version into a sandbox project (never over existing files), owned by the workspace's user. */
export function loadPlugin(store,workspace,plugin,uid,gid=uid){
 storeRoot(store);checkTenant(plugin.tenant);checkName(plugin.name);
 const nameDir=join(store,plugin.tenant,plugin.name),versions=versionsOf(nameDir);
 if(!versions.length)fail('plugin_not_found');
 const version=plugin.version??versions.at(-1);if(!versions.includes(version))fail('version_not_found');
 const dir=join(nameDir,version),{manifest,intact}=readVersion(dir);if(!intact)fail('plugin_tampered: its files no longer match the recorded hashes');
 const target=plugin.path&&plugin.path!=='.'?plugin.path:'';if(target&&!safeRelative(target))fail('invalid_path');
 const clash=manifest.files.map(f=>target?target+'/'+f.path:f.path).filter(p=>existsSync(join(workspace,p)));
 if(clash.length)fail('would_overwrite: '+clash.slice(0,5).join(', '));
 for(const f of manifest.files){const to=join(workspace,target,f.path);mkdirSync(dirname(to),{recursive:true});writeFileSync(to,readFileSync(join(dir,'src',f.path)),{mode:0o644});}
 const own=p=>{chownSync(p,uid,gid);if(lstatSync(p).isDirectory())for(const n of readdirSync(p))own(join(p,n));};
 for(const top of new Set(manifest.files.map(f=>(target?target+'/'+f.path:f.path).split('/')[0])))own(join(workspace,top));
 return {loaded:true,name:plugin.name,version,digest:manifest.digest,files:manifest.files.length,into:target||'.'};
}

/** One plugin request from the sandbox worker; the result is one JSON line. */
export function pluginAction(store,workspace,uid,request){
 const plugin=request.plugin??{};
 if(request.action==='plugin-save')return savePlugin(store,workspace,plugin);
 if(request.action==='plugin-list')return listPlugins(store,plugin.tenant,plugin.name);
 if(request.action==='plugin-load')return loadPlugin(store,workspace,plugin,uid);
 fail('unknown_plugin_action');
}
