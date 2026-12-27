import {it,expect,vi} from 'vitest';
import type {Cell} from '@kuber/core';
import {sandboxTools,codingTools} from '../apps/core/src/capabilities/sandbox.ts';
import {loadRegister,COPILOT_EXECUTABLE} from '../apps/core/src/copilot/governance/register.ts';

function fixture(){
 const workspace=vi.fn(async(_request:Record<string,unknown>)=>({exitCode:0,output:'ok'}));
 const web=vi.fn(async()=>({url:'https://example.org',text:'source'}));
 // Identity decides: only "owner" holds code.manage in this workspace.
 const authorize=vi.fn(async(_t:string,principal:string,_action:string,_scope?:unknown)=>{if(principal!=='owner')throw new Error('forbidden');return {role:'superuser'};});
 const cell={identity:{authorize},instanceOperators:[{tenant:'t',principal:'owner'}],instanceClient:{},codingExecutor:{workspace,web}} as unknown as Cell;
 return {cell,workspace,web,authorize};
}
it('exposes general tools and sends an arbitrary requested stack to the sandbox',async()=>{
 const f=fixture(),tools=sandboxTools(f.cell,{tenant:'t',book:'b',principal:'agent:copilot',onBehalfOf:'owner'});
 expect(tools.map(t=>t.name)).toEqual(expect.arrayContaining(['kuber_bash','kuber_read_file','kuber_write_file','kuber_edit_file','kuber_list_files','kuber_search_files','kuber_web_search','kuber_web_fetch']));
 const bash=tools.find(t=>t.name==='kuber_bash')!;
 const signal=new AbortController().signal;
 await bash.run({command:'ruby --version',project:'ruby-project'},signal);
 expect(f.workspace).toHaveBeenCalledWith(expect.objectContaining({action:'bash',command:'ruby --version',project:'ruby-project',workspace:expect.stringMatching(/^[a-f0-9]{64}$/)}),signal);
 const register=loadRegister();
 for(const tool of tools)expect(COPILOT_EXECUTABLE.has(register.tools.find(t=>t.name===tool.name)!.reversibility)).toBe(true);
});
it('binds project storage to the current tenant, book and acting person',async()=>{
 const f=fixture();
 for(const book of ['one','two'])await sandboxTools(f.cell,{tenant:'t',book,principal:'owner'}).find(t=>t.name==='kuber_write_file')!.run({path:'hello.py',content:'print(1)'});
 expect(f.workspace.mock.calls[0]![0]).not.toEqual(f.workspace.mock.calls[1]![0]);
 await expect(sandboxTools(f.cell,{tenant:'t',book:'one',principal:'other'}).find(t=>t.name==='kuber_bash')!.run({command:'true'})).rejects.toThrow();
 expect(f.workspace).toHaveBeenCalledTimes(2);
});
it('returns failed commands as errors and rechecks authority on each invocation',async()=>{
 const f=fixture();f.workspace.mockResolvedValue({exitCode:1,output:'test failed'});
 const tool=sandboxTools(f.cell,{tenant:'t',book:'b',principal:'owner'}).find(t=>t.name==='kuber_bash')!;
 expect((await tool.run({command:'false'})).isError).toBe(true);
 f.authorize.mockRejectedValue(new Error('revoked'));
 await expect(tool.run({command:'true'})).rejects.toThrow('revoked');
 expect(f.workspace).toHaveBeenCalledTimes(1);
});
it('tenant coding needs code.manage in the book, not the instance-operator binding or instance control',async()=>{
 const f=fixture();const cell={...f.cell,instanceOperators:[],instanceClient:null} as unknown as Cell;
 const tools=codingTools(cell,{tenant:'t',book:'b',principal:'agent:copilot',onBehalfOf:'owner'});
 expect(tools.map(t=>t.name).sort()).toEqual(['kuber_bash','kuber_command_status','kuber_edit_file','kuber_list_files','kuber_list_plugins','kuber_load_plugin','kuber_read_file','kuber_save_plugin','kuber_search_files','kuber_web_fetch','kuber_web_search','kuber_write_file']);
 await tools.find(t=>t.name==='kuber_bash')!.run({command:'true'});
 expect(f.authorize).toHaveBeenCalledWith('t','owner','code.manage',{book:'b'});
 // A change to Q-Kuber itself is still the System Owner's: seeding its source needs the binding.
 const seed=sandboxTools(cell,{tenant:'t',book:'b',principal:'owner'}).find(t=>t.name==='kuber_seed_source')!;
 await expect(seed.run({paths:['apps/core/src/tools.ts']})).rejects.toThrow();
});
it('plugin tools name the tenant from the session, never from the model, and report refusals',async()=>{
 const f=fixture();
 f.workspace.mockResolvedValueOnce({exitCode:0,output:JSON.stringify({saved:true,files:2,digest:'ab'.repeat(32)})});
 const save=codingTools(f.cell,{tenant:'t',book:'b',principal:'owner'}).find(t=>t.name==='kuber_save_plugin')!;
 const r=await save.run({project:'gst',name:'gst-sidecar',version:'1.0.0',description:'Validates GSTINs for the books',runtime:'python',command:'python3 app.py',port:8081});
 expect(r.isError).toBe(false);
 const req=f.workspace.mock.calls[0]![0] as {action:string;plugin:{tenant:string;name:string;manifest:{createdBy:string;book:string;sourceProject:string;port:number}}};
 expect(req.action).toBe('plugin-save');
 expect(req.plugin).toMatchObject({tenant:'t',name:'gst-sidecar',manifest:{createdBy:'owner',book:'b',sourceProject:'gst',port:8081}});
 await expect(save.run({project:'gst',name:'gst-sidecar',version:'1.0.0',description:'Validates GSTINs for the books',runtime:'python',command:'x',tenant:'other'})).rejects.toThrow();
 f.workspace.mockResolvedValueOnce({exitCode:1,output:JSON.stringify({error:'version_exists: plugin versions are immutable; save a higher version'})});
 const again=await save.run({project:'gst',name:'gst-sidecar',version:'1.0.0',description:'Validates GSTINs for the books',runtime:'python',command:'python3 app.py'});
 expect(again.isError).toBe(true);expect(again.summary).toContain('version_exists');
});
