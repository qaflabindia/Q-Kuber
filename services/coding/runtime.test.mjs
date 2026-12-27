import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,symlinkSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {workspaceDirectory,fileCommand,claimRequest} from './workspace.mjs';
import {publicAddress,publicTarget,fetchPage} from './web-access.mjs';

test('workspace identity survives restart and never shares a UID with another workspace',()=>{
  const root=mkdtempSync(join(tmpdir(),'kuber-workspaces-'));
  try{
    const first=workspaceDirectory(root,'a'.repeat(64));
    assert.deepEqual(workspaceDirectory(root,'a'.repeat(64)),first);
    assert.notEqual(workspaceDirectory(root,'b'.repeat(64)).uid,first.uid);
    assert.throws(()=>workspaceDirectory(root,'../escape'));
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('file tools write, read, search and edit real source and refuse traversal or stale edits',()=>{
  const root=mkdtempSync(join(tmpdir(),'kuber-file-tools-'));
  const run=args=>JSON.parse(execFileSync('python3',['-c',fileCommand],{cwd:root,input:JSON.stringify(args),encoding:'utf8'}));
  try{
    run({action:'write',path:'src/example.rb',content:'puts "hello"\n'});
    assert.deepEqual(run({action:'read',path:'src/example.rb'}).lines,['puts "hello"']);
    assert.equal(run({action:'search',path:'.',query:'hello'}).items[0].line,1);
    assert.equal(run({action:'list',path:'.'}).items[0].path,'src/example.rb');
    run({action:'edit',path:'src/example.rb',oldText:'hello',newText:'world'});
    assert.equal(readFileSync(join(root,'src/example.rb'),'utf8'),'puts "world"\n');
    for(const args of [{action:'read',path:'../outside'},{action:'edit',path:'src/example.rb',oldText:'missing',newText:'bad'}]){
      assert.notEqual(spawnSync('python3',['-c',fileCommand],{cwd:root,input:JSON.stringify(args)}).status,0);
    }
    symlinkSync('/etc',join(root,'escape'));
    assert.notEqual(spawnSync('python3',['-c',fileCommand],{cwd:root,input:JSON.stringify({action:'read',path:'escape/passwd'})}).status,0);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('the diff action reads a project change against HEAD without touching its index',()=>{
  const root=mkdtempSync(join(tmpdir(),'kuber-diff-'));
  const run=args=>JSON.parse(execFileSync('python3',['-c',fileCommand],{cwd:root,input:JSON.stringify(args),encoding:'utf8',env:{...process.env,TMPDIR:root}}));
  const git=(...a)=>execFileSync('git',['-c','user.email=t@example.org','-c','user.name=t',...a],{cwd:root,encoding:'utf8'});
  try{
    assert.equal(run({action:'diff',path:'.'}).error,'not_a_git_repository');
    git('init','-q');assert.equal(run({action:'diff',path:'.'}).error,'no_commits');
    run({action:'write',path:'src/a.ts',content:'export const a = 1;\n'});git('add','-A');git('commit','-qm','start');
    run({action:'edit',path:'src/a.ts',oldText:'1',newText:'2'});run({action:'write',path:'src/b.ts',content:'export const b = 3;\n'});
    mkdirSync(join(root,'.home'),{recursive:true});writeFileSync(join(root,'.home/cache'),'not part of the change');
    const d=run({action:'diff',path:'.'});
    assert.deepEqual(d.files,[{path:'src/a.ts',added:1,deleted:1},{path:'src/b.ts',added:1,deleted:0}]);
    assert.match(d.diff,/\+export const a = 2;/);assert.match(d.tree,/^[0-9a-f]{40}$/);assert.equal(d.truncated,false);
    assert.equal(git('status','--porcelain'),' M src/a.ts\n?? .home/\n?? src/b.ts\n');   // the agent's index is untouched
    assert.equal(run({action:'diff',path:'.'}).tree,d.tree);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('public web rejects private, mapped, rebinding and credential-bearing destinations',async()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','172.17.0.1','192.168.1.1','100.64.0.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1'])assert.equal(publicAddress(ip),false,ip);
  assert.equal(publicAddress('8.8.8.8'),true);
  assert.equal(publicAddress('2606:4700:4700::1111'),true);
  for(const url of ['file:///etc/passwd','http://user:pass@example.org','http://127.0.0.1','http://example.org:8090'])await assert.rejects(publicTarget(url));
  await assert.rejects(publicTarget('https://example.org',async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]));
  const target=await publicTarget('https://example.org',async()=>[{address:'8.8.8.8',family:4}]);
  assert.equal(target.address.address,'8.8.8.8');
});

test('web requests pin DNS and validate redirect destinations again',async()=>{
  const {EventEmitter}=await import('node:events');
  let connected;
  const request=(url,options,callback)=>{
    const req=new EventEmitter();req.setTimeout=()=>{};req.destroy=error=>req.emit('error',error);
    req.end=()=>{
      options.lookup(url.hostname,{all:false},(_error,address)=>{connected=address;});
      const res=new EventEmitter();res.statusCode=200;res.headers={'content-type':'text/html'};
      callback(res);queueMicrotask(()=>{res.emit('data',Buffer.from('<title>Source</title><p>Verified text</p><a href="/next">Next</a>'));res.emit('end');});
    };
    return req;
  };
  const result=await fetchPage('https://example.org',{resolve:async()=>[{address:'8.8.8.8',family:4}],request});
  assert.equal(connected,'8.8.8.8');assert.equal(result.title,'Source');assert.deepEqual(result.links,['https://example.org/next']);
  const redirect=(url,options,callback)=>{
    const req=new EventEmitter();req.setTimeout=()=>{};req.end=()=>{const res=new EventEmitter();res.statusCode=302;res.headers={location:'http://169.254.169.254/latest'};callback(res);queueMicrotask(()=>res.emit('end'));};return req;
  };
  await assert.rejects(fetchPage('https://example.org',{resolve:async()=>[{address:'8.8.8.8',family:4}],request:redirect}),/private_address_denied/);
});

test('a claimed command cannot be claimed again after worker restart',()=>{
 const root=mkdtempSync(join(tmpdir(),'kuber-command-claim-'));
 try{assert.equal(claimRequest(root),true);assert.equal(claimRequest(root),false);}
 finally{rmSync(root,{recursive:true,force:true});}
});

test('the seed action writes source at repository paths, commits it as the base and refuses over uncommitted work',()=>{
  const root=mkdtempSync(join(tmpdir(),'kuber-seed-'));
  const run=args=>JSON.parse(execFileSync('python3',['-c',fileCommand],{cwd:root,input:JSON.stringify(args),encoding:'utf8',env:{...process.env,TMPDIR:root}}));
  try{
    const first=run({action:'seed',path:'.',seedFiles:[{path:'apps/core/src/a.ts',content:'export const a = 1;\n'},{path:'package.json',content:'{}\n'}]});
    assert.equal(first.seeded,2); assert.match(first.base,/^[0-9a-f]{40}$/);
    assert.equal(readFileSync(join(root,'apps/core/src/a.ts'),'utf8'),'export const a = 1;\n');
    run({action:'edit',path:'apps/core/src/a.ts',oldText:'1',newText:'2'});
    assert.equal(run({action:'diff',path:'.'}).files[0].path,'apps/core/src/a.ts');
    assert.equal(run({action:'seed',path:'.',seedFiles:[{path:'modules/x.ts',content:'x'}]}).error,'workspace_has_uncommitted_changes');
  }finally{rmSync(root,{recursive:true,force:true});}
});
