import { afterEach, describe, expect, it, vi } from "vitest";
import { chatScope, dockState, loadDock, readSession, readThread, writeSession } from "../apps/web/src/lib/chat-resume.ts";

const main = "aa010203-0102-4012-8012-010203040506";
const side = "bb010203-0102-4012-8012-010203040506";
const next = "cc010203-0102-4012-8012-010203040506";
const user = {tenant:"demo",principal:"owner:test",book:"main",issuedAt:100};
const scope = chatScope(user);
afterEach(()=>vi.unstubAllGlobals());

describe("tab-scoped conversation recovery",()=>{
  it("separates workspace, book, principal, sign-in and ambiguous key parts",()=>{
    for(const change of [{tenant:"other"},{book:"other"},{principal:"other"},{issuedAt:101}]){
      expect(chatScope({...user,...change})).not.toEqual(scope);
    }
    expect(chatScope({...user,tenant:"a:b",principal:"c"})).not.toEqual(chatScope({...user,tenant:"a",principal:"b:c"}));
  });
  it("restores selected and collapsed side chats with three independent positions without persisting content",()=>{
    const memory = new Map<string,string>();
    vi.stubGlobal("sessionStorage",{getItem:(k:string)=>memory.get(k),setItem:(k:string,v:string)=>memory.set(k,v)});
    const raw = { main, y:248, top:53, open:next, draft:"secret", sides:[
      {id:side,saved:true,collapsed:true,top:14,title:"secret",last:"secret"},
      {id:next,saved:true,collapsed:false,top:931,reply:"secret"}
    ]};
    writeSession(scope,JSON.stringify(dockState(raw,main)));
    expect(readSession(scope)).not.toContain("secret");
    const d=loadDock(scope,main);
    expect(d).toMatchObject({main,y:248,top:53,open:next,sides:[
      {id:side,collapsed:true,top:14,saved:true},{id:next,collapsed:false,top:931,saved:true}]});
    expect(loadDock(scope,next)).toMatchObject({main:next,y:0,open:null,sides:[{id:side}]});
  });
  it("does not reopen manually closed, duplicated, malformed or main IDs",()=>{
    const d=dockState({main, y:-5, top:Infinity, open:null,sides:[{id:main},{id:side},{id:side},{id:"../x"},null]},main);
    expect(d).toEqual({main,y:0,top:0,open:null,sides:[{id:side,saved:false,collapsed:false,top:0}]});
    expect(dockState({open:"threads"},main).open).toBe("threads");
  });
  it("survives disabled or corrupt storage",()=>{
    vi.stubGlobal("sessionStorage",{getItem:()=>"{",setItem:()=>{throw Error("disabled")}});
    expect(loadDock(scope,main).sides).toEqual([]);
    expect(()=>writeSession(scope,"")).not.toThrow();
    vi.stubGlobal("sessionStorage",undefined);
    expect(readSession(scope)).toBeNull();
  });
  it("resumes the authorised book from the server without caching or submitting a new ask",async()=>{
    const items=[{seq:1,question:"Q",reply:"A",refs:{task:next},at:"2026-12-22"}];
    const get=vi.fn(async()=>Response.json({id:main,book:"main",items}));
    vi.stubGlobal("fetch",get);
    expect(await readThread(main,"main")).toEqual(items);
    expect(get).toHaveBeenCalledWith("/threads/"+main,expect.objectContaining({cache:"no-store"}));
    expect(await readThread(main,"other")).toBeNull();
    expect(await readThread(side,"main")).toBeNull();
    expect(await readThread("../x","main")).toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
  });
  it("distinguishes missing or forbidden conversations from outages and cancellation",async()=>{
    for(const status of [403,404,503]){
      vi.stubGlobal("fetch",async()=>new Response(null,{status}));
      if(status===503)await expect(readThread(side,"main")).rejects.toThrow();
      else expect(await readThread(side,"main")).toBeNull();
    }
    vi.stubGlobal("fetch",async(_:string,o:RequestInit)=>o.signal?.throwIfAborted());
    await expect(readThread(side,"main",AbortSignal.abort())).rejects.toThrow();
  });
});
