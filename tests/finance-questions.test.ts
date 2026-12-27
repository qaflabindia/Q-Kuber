import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
const catalogue=JSON.parse(readFileSync('capabilities/finance/questions.json','utf8'));
it('defines exactly sixty distinct target questions across four equal user groups',()=>{
 expect(catalogue.questions).toHaveLength(60);expect(new Set(catalogue.questions.map((q:any)=>q.id)).size).toBe(60);expect(new Set(catalogue.questions.map((q:any)=>q.question)).size).toBe(60);
 for(const group of ['Investor','Business owner','Technology','Operations'])expect(catalogue.questions.filter((q:any)=>q.group===group)).toHaveLength(15);
});
it.each(catalogue.questions.map((q:any): [string, any]=>[q.id,q]) as [string, any][])('%s carries complete perspectives, input/process/output, example and mandatory pipeline proof',(id,q:any)=>{
 for(const key of ['what','why','where','how','when','who','output','example'])expect(q[key],id+' '+key).toBeTruthy();expect(q.input.length).toBeGreaterThan(0);expect(q.process.length).toBeGreaterThan(1);expect(q.exampleIsSynthetic).toBe(true);expect(q.verification).toBe('acceptance_required');expect(q.requiredPipeline).toEqual(['input','scope_and_period','processing','governance','output','drill_and_evidence','failure_and_recovery']);
});
