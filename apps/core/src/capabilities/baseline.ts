import {readFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {treeHash} from '../../../../packages/harness-engine/src/digest.ts';
import type {CentreCapability} from './intent.ts';
export interface ActiveCentreComponent {requestId:string;digest:string;commit:string;contractHash:string;baseline?:boolean}
export function baselineCentreComponents(tenant:string,book:string):Map<CentreCapability,ActiveCentreComponent>{
 const path=new URL('../../../../packages/finance-components/centres/manifest.json',import.meta.url);if(!existsSync(path))return new Map();
 const manifest=JSON.parse(readFileSync(path,'utf8')),source=readFileSync(new URL('component.cjs',path),'utf8'),sourceTree=treeHash({'component.cjs':source});if(sourceTree!==manifest.sourceTree)throw Error('Bundled centre component integrity mismatch');
 return new Map((['cost-centres','profit-centres'] as const).map(id=>{const scope={sourceTree,tenant,book,requestId:manifest.requests[id],contractHash:manifest.contracts[id]};return [id,{requestId:scope.requestId,digest:createHash('sha256').update(JSON.stringify(scope)).digest('hex'),commit:manifest.commit,contractHash:scope.contractHash,baseline:true}];}));
}
