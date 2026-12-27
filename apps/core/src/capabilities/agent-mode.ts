import {capabilityCommand} from './intent.ts';
import {suppliedExample} from '../copilot/router.ts';
/** Route the same chat to the appropriate tool plane before any provider call.
 * Explicit choices win. This is routing, never an authorization grant. */
export type AgentMode='auto'|'finance'|'administration';
export function resolveAgentMode(text:string,mode:AgentMode='auto'):'finance'|'administration'{
 if(mode!=='auto')return mode;
 if(suppliedExample(text))return 'finance';
 // Existing feature discovery remains available to finance users; it grants no development authority.
 if(capabilityCommand(text)?.action==='discover')return 'finance';
 const infrastructure=/\b(docker|containers?|repository|repo|tech\s*stack|toolchain|coding runtime|instance control|coding executor|dependencies|dependency|deploy(?:ment)?|source code)\b/i;
 const engineering=/\b(code|coding|refactor|implement|debug|build|fix|evolve|extend|install|set\s*up)\b/i;
 const project=/\b(kuber|agent|harness|module|component|runtime|environment|feature|sidecars?|plugins?)\b/i;
 return infrastructure.test(text)||(engineering.test(text)&&project.test(text))?'administration':'finance';
}
