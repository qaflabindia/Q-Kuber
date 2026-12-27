import {expect,it} from 'vitest';
import {checkLock,PromptRegistry} from '../apps/core/src/copilot/governance/prompts.ts';
it('ships a consistent prompt and tool lock without needing a server or database',()=>{
 expect(checkLock()).toEqual([]);
 expect(()=>new PromptRegistry()).not.toThrow();
});
