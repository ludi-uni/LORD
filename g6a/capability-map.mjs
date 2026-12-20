// Optional, host-only advisory for the approval screen. The model, candidate
// and browser choose neither a catalog path nor any executable tool.
import {lstatSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {canonicalDigest} from './runner-profile.mjs';
import {readRegular} from './tree-store-v2.mjs';
import {browserCheckByParser} from './browser-checks.mjs';
import {inspectionByParser,qualityParser} from './inspection-checks.mjs';
import {workspaceOperationLabels as operations} from './trusted-workspace-stage.mjs';

// ludi-uni/ai-capability-map. Pin identifiers and the combined canonical
// digest of the five records, never a second editable copy of the catalog.
const revision='71d06df89aa45a709308cabc1326d587669b6a5c';
const groups=['capabilities','assessments','enablers','evidence','sources'];
const pins=[
  ['C13.independent-review','assessment.github.pull-request-reviews.batch03.c13.independent-review',
    'enabler.github.pull-request-reviews','evidence.github.pull-request-reviews.batch03.c13.independent-review',
    'source.github.pull-request-reviews.batch03-01','092a8f79703b06e22b5b49c47539bd95ab45fe577dc9e69c67e5a219f513705b'],
  ['C10.browser-operation','assessment.microsoft.playwright.pilot',
    'enabler.microsoft.playwright','evidence.microsoft.playwright.support',
    'source.microsoft.playwright.manual','3ff498990183ff1b933518124e88bcae66cb4e2217abe3506f68066252540d09'],
  ['C09.code-editing','assessment.microsoft.vscode.batch03.c09.code-editing',
    'enabler.microsoft.vscode','evidence.microsoft.vscode.batch03.c09.code-editing',
    'source.microsoft.vscode.batch03-01','8fd7264483baa9a1ca1db17d529b1033e950bff0f7b7138c122e96550ce9d66a'],
  ['C13.validation','assessment.python-jsonschema.jsonschema.batch02',
    'enabler.python-jsonschema.jsonschema','evidence.python-jsonschema.jsonschema.batch02-capability-support',
    'source.python-jsonschema.jsonschema.batch02-docs','09680accfd2ed50944cc9833852542c7916df28ffb33abf01db5c00a92b003af'],
  ['C10.file-operation','assessment.python.pathlib.batch03.c10.file-operation',
    'enabler.python.pathlib','evidence.python.pathlib.batch03.c10.file-operation',
    'source.python.pathlib.batch03-01','da7bc331ac0ac92df4784abe57e3db3ba1ee5292e7f539fea5e0d03d371ac780']
];

function localDirectory(path){
  const stat=lstatSync(path);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('not a directory');
}

export function loadCapabilityMap(root){
  if(root===undefined)return null;
  if(typeof root!=='string'||!isAbsolute(root)||/^[\\/]{2}/.test(root))return {status:'unavailable'};
  const entries={};
  try{
    localDirectory(root);
    const data=join(root,'data');localDirectory(data);
    for(const group of groups)localDirectory(join(data,group));
    for(const pin of pins){
      // No filenames from the contents of the data files are followed.
      const records=groups.map((group,i)=>JSON.parse(readRegular(join(data,group,pin[i]+'.json'),64*1024)));
      if(canonicalDigest(records)!==pin.at(-1))return {status:'stale'};
      const [capability,assessment,enabler,support,source]=records;
      if(!records.every((record,i)=>record.id===pin[i])||assessment.capability_id!==capability.id||
        assessment.enabler_id!==enabler.id||!assessment.support_evidence_ids.includes(support.id)||
        support.subject!=='capability-support'||support.capability_id!==capability.id||
        support.enabler_id!==enabler.id||!support.source_ids.includes(source.id)||!enabler.source_ids.includes(source.id))
        return {status:'stale'};
      entries[capability.id]=Object.freeze({status:'documented',id:capability.id,name:capability.name.ja,
        tool:enabler.name.ja,enablerId:enabler.id,assessmentId:assessment.id,evidenceId:support.id,
        sourceId:source.id,level:support.level,outcome:assessment.outcome,checkedAt:support.checked_at});
    }
    return Object.freeze({status:'available',revision,entries:Object.freeze(entries)});
  }catch{return {status:'unavailable'};}
}

// Report the existing route, never add operations, select a provider or use
// documentation as proof that the runtime or a particular candidate works.
export function capabilityPreflight(catalog,spec,registration,eligible){
  if(!catalog||!spec.goalMode)return undefined;
  const requirements=[];
  const has=(role,action)=>spec.routes.some(r=>r.role===role&&r.permission?.operations?.includes(operations[action]));
  const add=(id,method,status='configured')=>requirements.push({id,method,
    status:!eligible&&status==='configured'?'unavailable':status,
    document:catalog.entries?.[id]??{status:catalog.status==='stale'?'stale':catalog.status==='unavailable'?'unavailable':'missing'}});
  const editable=has('worker','write'),registered=!!spec.acceptance;
  if(spec.folderAccess||registered){
    const allowed=has('worker','read')&&has('reviewer','read');
    add('C10.file-operation','workspace',allowed?'configured':'disallowed');
  }
  if(registered)add('C09.code-editing',spec.acceptance.editMode==='diff-v1'?'diff-v1':'full',
    editable&&has('worker','read')?'configured':'disallowed');
  add('C13.independent-review','reviewer',spec.routes.some(r=>r.role==='reviewer')&&
    (!registered||has('reviewer','read')&&!has('reviewer','write'))?'configured':'disallowed');
  let types;
  if(registered){
    try{types=registration?.inspectionTypes?.(spec);}catch{/* The draft no longer matches its registration. */}
  }
  const browser=types?.find(type=>browserCheckByParser(type));
  const method=browser??types?.find(type=>type===qualityParser||inspectionByParser(type))??(types?.includes('stdout')?'stdout':null);
  add('C13.validation',method,!registered?'unregistered':method?'configured':'stale');
  if(browser)add('C10.browser-operation',browser);
  return {approval:'separate',catalog:catalog.status,revision:catalog.revision,requirements};
}
