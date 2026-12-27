from pathlib import Path
import hashlib,json,re,subprocess,collections
import argparse
parser=argparse.ArgumentParser();parser.add_argument('--source',required=True);args=parser.parse_args()
source=Path(args.source).resolve()
dest=Path('agent/skills'); dest.mkdir(parents=True,exist_ok=True)
by_hash={}; flagged=[]
secret=re.compile(r'(?:sk-ant-[A-Za-z0-9_-]{30,}|sk-proj-[A-Za-z0-9_-]{40,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16})')
for path in sorted(source.rglob('SKILL.md')):
 raw=path.read_bytes(); text=raw.decode('utf-8',errors='replace'); digest=hashlib.sha256(raw).hexdigest(); relative=str(path.relative_to(source))
 if digest in by_hash:by_hash[digest]['sources'].append(relative);continue
 match=re.search(r'^name:\s*(.+)$',text,re.M);name=match.group(1).strip().strip('\"\'') if match else path.parent.name
 name=re.sub(r'[^a-zA-Z0-9._-]+','-',name).strip('-')[:80] or 'skill'
 description=re.search(r'^description:\s*(.*)$',text,re.M);description=description.group(1).strip().strip('\"\'') if description else ''
 if description in ['>','|','>-','|-']:description=''
 if not description:
  heading=re.search(r'^#\s+(.+)$',text,re.M);description=heading.group(1) if heading else name
 skill_id=name.lower()+'-'+digest[:12]
 quarantined=bool(secret.search(text));
 item={'id':skill_id,'name':name,'description':description[:600],'digest':digest,'bytes':len(raw),'sources':[relative],
       'path':'definitions/'+digest+'.md','status':'quarantined' if quarantined else 'imported','defaultMode':'deny','execution':'instructions_only','supportFiles':'source_repository_required'}
 by_hash[digest]=item
 target=dest/item['path'];target.parent.mkdir(parents=True,exist_ok=True)
 if quarantined:
  target.unlink(missing_ok=True)
  flagged.append({'id':skill_id,'source':relative,'reason':'credential_pattern'}); item['path']=None
 else:target.write_bytes(raw)
index={'version':'0.1.0','sourceRepository':'Agent-skill','sourceCommit':subprocess.check_output(['git','-C',str(source),'rev-parse','HEAD'],text=True).strip(),
       'definitionCount':sum(len(i['sources']) for i in by_hash.values()),'uniqueCount':len(by_hash),'duplicateCopies':sum(len(i['sources'])-1 for i in by_hash.values()),
       'sourceSubmissionAllowed':False,'defaultMode':'deny','skills':list(by_hash.values())}
(dest/'catalogue.json').write_text(json.dumps(index,indent=2)+'\n')
print(json.dumps({k:index[k] for k in ['definitionCount','uniqueCount','duplicateCopies']}))
print(json.dumps({'quarantined':len(flagged),'details':flagged}))
