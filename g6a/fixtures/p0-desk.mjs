// Non-production composition only. Creating a desk does not approve or send a request.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Core} from '../../g2/core.mjs';
import {projectFolders} from '../project-folders.mjs';
import {installNormalProjectPolicy} from '../normal-project-policy.mjs';
import {migrateOrchestration,projectOrchestration} from '../project-orchestration.mjs';
import {benchmarkAcceptance} from './p0-acceptance.mjs';
import {cases} from './p0-cases.mjs';

function initRepository(dir,names){
  const git=(...args)=>execFileSync('git',['-c','core.autocrlf=false',...args],{
    cwd:dir,windowsHide:true,encoding:'utf8',timeout:15000,
    env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,GIT_CONFIG_NOSYSTEM:'1',
      GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'',GIT_AUTHOR_DATE:'2026-12-13T00:00:00Z',
      GIT_COMMITTER_DATE:'2026-12-13T00:00:00Z'}
  });
  git('init','-q','--template=','--object-format=sha1','--initial-branch=main');
  git('add','--',...names);
  git('-c','user.name=LORD Test','-c','user.email=fixture@example.invalid','commit','-q','--no-gpg-sign','-m','baseline');
  return git('rev-parse','HEAD').trim();
}

export function openBenchmarkDesk({root,id,adapter,model,backend,git=true,promptStyle,editMode,contextMode,finalReadPolicy,requiredChanges,repairReview,findingChecks}){
  if(!path.isAbsolute(root)||fs.readdirSync(root).length)throw Error('A new empty directory is required');
  const example=cases.find(item=>item.id===id);
  if(!example)throw Error('Unknown benchmark');
  const dir=path.join(root,'candidate');
  fs.mkdirSync(dir);
  for(const [name,content] of Object.entries(example.base))fs.writeFileSync(path.join(dir,name),content,{flag:'wx'});
  const commit=git?initRepository(dir,Object.keys(example.base)):null;
  const c=new Core(root);
  try{
    migrateOrchestration(c);
    installNormalProjectPolicy(c);
    const connections=new Map([[adapter.id,adapter]]);
    const service=projectOrchestration(c,connections,projectFolders(root));
    service.registerConnection({id:adapter.id,previous:[],classifications:['oss']});
    const roles=['planner','instructor','worker','reviewer'];
    const project=service.registerProject({name:id,classification:'oss',allowed:[adapter.id],
      roles:Object.fromEntries(roles.map(role=>[role,adapter.id])),
      roleModels:Object.fromEntries(roles.map(role=>[role,model]))});
    const binding=service.setFolder(project.id,{folder:{mode:'existing',path:'candidate',trusted:true},previous:null}).folder.bindingId;
    service.setNormalPermission(project.id,{enabled:true,previous:null});
    const body={task:example.request,goalMode:true,goalMaxCalls:32,folderAccess:'edit',expectedFolderBinding:binding,
      stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'}};
    const {policy,store}=benchmarkAcceptance({id,root,projectId:project.id,folderBinding:binding,backend,promptStyle,editMode,contextMode,finalReadPolicy,requiredChanges,repairReview,findingChecks});
    const s=projectOrchestration(c,connections,projectFolders(root),undefined,undefined,new Map([[project.id,policy]]));
    return {root,c,dir,commit,project,body,binding,store,s};
  }catch(error){c.db.close();throw error;}
}
