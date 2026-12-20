import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createTreeStore,manifest,sha256} from '../tree-store-v2.mjs';
import {compileProfile,ownerProfiles} from '../runner-profile.mjs';
import {nodeImage,command} from '../runner-profiles-fixture.mjs';
import {createRunner} from '../generic-runner.mjs';
import {observationDigest} from '../acceptance-run.mjs';
import {goalAcceptance} from '../goal-acceptance.mjs';
import {cases} from './p0-cases.mjs';

// Closed catalog. Never build an executable profile from an API payload or a model reply.
export function benchmarkAcceptance({id,root,projectId,folderBinding,backend,promptStyle,editMode,contextMode,finalReadPolicy,requiredChanges,repairReview,findingChecks}){
  const example=cases.find(item=>item.id===id);
  if(!example)throw Error('Unknown benchmark');
  const ownerRoot=join(root,'objects'),workspaceRoot=join(root,'checks');
  for(const dir of [ownerRoot,workspaceRoot])mkdirSync(dir,{recursive:true});
  const store=createTreeStore({ownerRoot,workspaceRoot,
    profile:{maxFiles:32,maxEntries:64,maxBytes:4*1024*1024,maxFileBytes:1024*1024}});
  const baseline=manifest(Object.entries(example.base).map(([path,content])=>{
    const bytes=Buffer.from(content);
    return {path,mode:'100644',size:bytes.length,sha256:store.put(bytes)};
  }),store.limits);
  const inputs=baseline.files.map(f=>f.path);
  const declarations=example.checks.map(check=>({
    id:'goal-'+check.id,version:1,image:nodeImage,environment:{os:'linux',tools:['Node.js 24']},
    network:'none',writable:['/tmp','/out'],generated:['/out'],prepare:{requiredPaths:inputs,cache:null},
    capabilities:[],commands:{'static-check':command(['/usr/local/bin/node','--input-type=module','--eval',
      check.script+"\nconsole.log('PASS');"])}
  }));
  const profiles=ownerProfiles(declarations);
  const checks=example.checks.map(({id,description},i)=>{
    const expected=observationDigest({stdout:sha256('PASS\n')});
    const negative=observationDigest({stdout:sha256('FAIL\n')});
    const bytes=Buffer.from(JSON.stringify({expected,negative,
      baseline:['cli-default-output','cli-invalid-status'].includes(id)?'pass':negative}));
    return {id,description,method:'cli',requirementKind:'feature',inputs,protection:[],
      profile:compileProfile(declarations[i]).ref,phase:'static-check',oracleKind:'stdout',
      oracle:{path:id+'.json',size:bytes.length,sha256:store.put(bytes)}};
  });
  const runner=createRunner({registry:profiles,store,backend});
  const policy=goalAcceptance({projectId,folderBinding,task:example.request,baseline,checks,store,
    profiles,runner,oracleStore:store,promptStyle,editMode,contextMode,finalReadPolicy,requiredChanges,repairReview,findingChecks});
  return {policy,store};
}
