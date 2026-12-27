import {expect,it} from 'vitest';
import {categoryAccount,classify} from '../modules/agent/src/classify.ts';
const group={accountId:'GROUP',name:'Software subscriptions',nature:'expense',isGroupAccount:true};
it('category matching excludes groups even when a matching child exists',()=>{
 expect(categoryAccount('Paid GitHub','out',[group])).toBeNull();
 expect(categoryAccount('Paid GitHub','out',[group,{...group,accountId:'CHILD',isGroupAccount:false}])?.accountId).toBe('CHILD');
});
for(const path of ['rule','history','keyword','llm'])it(`excludes groups from ${path} classification`,async()=>{
 const tx:any=async(strings:TemplateStringsArray)=>{
  const sql=strings.join('?');
  if(sql.includes('agent.accounts'))return [{account_id:'GROUP',name:'Software subscriptions',nature:'expense',is_group_account:true}];
  if(sql.includes('agent.rules'))return path==='rule'?[{pattern:'github',pattern_idx:null,account_id:'GROUP'}]:[];
  if(sql.includes('agent.party_accounts'))return path==='history'?[{account_id:'GROUP',n:5}]:[];
  return [];
 };
 const result=await classify(tx,'t','b',new Set(['GROUP']),{direction:'out',narration:path==='llm'?'Unusual purchase':'Paid GitHub',partyId:path==='history'?'p':null,partyName:null},undefined,path==='llm'?{name:'mock',suggest:async()=>({accountId:'GROUP',confidence:0.9,reason:'mock'})}:undefined);
 expect(result.accountId).toBe('SUSPENSE');
});
