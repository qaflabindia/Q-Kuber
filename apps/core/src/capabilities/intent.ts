/** Only these typed component commands enter the development workflow; arbitrary chat is never executable code. */
export type CentreCapability = 'cost-centres' | 'profit-centres';
export type CapabilityCommand = { action: 'discover'; capabilities: CentreCapability[] } | {action:'prepare'; capability:CentreCapability} | {action:'decide'; requestId:string; digest:string; approve:boolean} | {action:'status'} | {action:'existing'} | {action:'release';requestId:string;digest:string} | {action:'rollback';requestId:string;digest:string};
export function centreMasterRequest(text: string): boolean {
 return /\b(?:add|amend|configure|create|define|register|stage|update|set up)\s+(?:(?:a|an|the|new|another|two|three)\s+)*(?:cost|profit)[ -]*cent(?:re|er)s?\b(?!\s+map(?:ping)?s?\b)/i.test(text);
}
export function masterCreationRequest(text: string): boolean {
 return centreMasterRequest(text) ||
   /\b(?:add|create|define|register|stage|set up)\s+(?:(?:a|an|the|new|another)\s+)*(?:(?:ledger|posting|gl)\s+)?(?:accounts?(?:\s+groups?)?|stock\s+(?:items?|groups?)|inventory\s+items?|part(?:y|ies)|suppliers?|vendors?|customers?|(?:fixed\s+)?assets?)\b/i.test(text);
}
export function capabilityCommand(text:string):CapabilityCommand|null {
 const t=text.trim();
 const release=/^(Release|Rollback) (?:Q-)?Kuber component ([a-f0-9-]{36}) ([a-f0-9]{64})$/i.exec(t);if(release)return {action:release[1]!.toLowerCase() as 'release'|'rollback',requestId:release[2]!,digest:release[3]!};
 if(/^Show current allocation feature$/i.test(t))return {action:"existing"};
 const decision=/^(Approve|Deny) (?:Q-)?Kuber development ([a-f0-9-]{36}) ([a-f0-9]{64})$/i.exec(t);
 if(decision)return {action:'decide',requestId:decision[2]!.toLowerCase(),digest:decision[3]!.toLowerCase(),approve:decision[1]!.toLowerCase()==='approve'};
 if(/^Show (?:Q-)?Kuber development requests$/i.test(t))return {action:'status'};
 const prep=/^Prepare (?:Q-)?Kuber component (cost-centres|profit-centres)$/i.exec(t);
 if(prep)return {action:'prepare',capability:prep[1]!.toLowerCase() as CentreCapability};
 if(masterCreationRequest(t))return null;
 if(/\b(?:allocate|assign|map|record|post)\b/i.test(t)
   && !/\b(?:install|component|feature|capability|capabilities)\b/i.test(t))return null;
 const capabilities:CentreCapability[]=[];
 if(/\bcost[\s-]*cent(?:re|er)s?\b/i.test(t))capabilities.push('cost-centres');
 if(/\bprofit[\s-]*cent(?:re|er)s?\b/i.test(t))capabilities.push('profit-centres');
 return capabilities.length?{action:'discover',capabilities}:null;
}
