import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Core} from '../g2/core.mjs';
import {projectFolders} from './project-folders.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {projectOrchestration,migrateOrchestration} from './project-orchestration.mjs';

async function terminal(service,id){
  for(let i=0;i<300;i++){
    const view=service.view(id);
    if(view.state!=='running')return view;
    await delay(10);
  }
  throw Error('did not settle');
}

test('an active writer excludes its project and nested folders while a different classification keeps its own grant',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-project-boundary-'));
  const c=new Core(root),adapters=new Map(),calls={oss:[],closed:[]};
  let arrive,release;
  const entered=new Promise(r=>arrive=r),gate=new Promise(r=>release=r);
  t.after(()=>{release();c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(c);installNormalProjectPolicy(c);
  for(const id of ['oss','closed']){
    let wrote=false;
    adapters.set(id,{id,kind:'sdk',label:id,destination:'offline/'+id,version:'1',billing:'fixture',available:()=>true,
      async invoke(prompt,ctx){
        calls[id].push(prompt);
        if(prompt.startsWith('担当: 計画'))return id+'-plan';
        if(prompt.startsWith('担当: 実装案・成果物の作成')){
          if(!wrote){
            if(id==='oss'){arrive();await gate;}
            ctx.onBeforeContact();
            wrote=true;
            return JSON.stringify({action:'write',path:'result.txt',before:null,content:id+'-content'});
          }
          return JSON.stringify({action:'done',output:id+'-worker'});
        }
        return id+'-review';
      }});
  }
  const s=projectOrchestration(c,adapters,projectFolders(root));
  s.setParallelLimit(2);
  for(const id of adapters.keys())s.registerConnection({id,previous:[],classifications:[id]});
  for(const folder of ['public/child','private'])fs.mkdirSync(path.join(root,folder),{recursive:true});
  function register(classification,folder){
    const p=s.registerProject({name:folder,classification,allowed:[classification],
      roles:{planner:classification,worker:classification,reviewer:classification}});
    const binding=s.setFolder(p.id,{previous:null,folder:{mode:'existing',path:folder,trusted:true}}).folder.bindingId;
    s.setNormalPermission(p.id,{enabled:true,previous:null});
    return ()=>s.prepare(p.id,{task:classification+'-request',folderAccess:'edit',expectedFolderBinding:binding,
      stageAccess:{planner:'none',worker:'edit',reviewer:'none'}}).id;
  }
  const main=register('oss','public'),nested=register('closed','public/child'),other=register('closed','private');
  const a=main(),duplicate=main(),overlap=nested(),d=other();
  const approve=id=>s.approve(id,{digest:s.view(id).digest});
  await approve(a);
  await Promise.race([entered,delay(5000,undefined,{ref:false}).then(()=>{throw Error('writer timeout');})]);
  try{
    await assert.rejects(approve(duplicate),/同じプロジェクト/);
    await assert.rejects(approve(overlap),/重なる作業フォルダ/);
    await assert.rejects(s.approve(d,{digest:s.view(a).digest}));
    await approve(d);
    const done=await terminal(s,d);
    assert.equal(done.state,'completed',done.reason);
    assert.equal(fs.readFileSync(path.join(root,'private/result.txt'),'utf8'),'closed-content');
    assert.equal(fs.existsSync(path.join(root,'public/result.txt')),false);
    assert.equal(fs.existsSync(path.join(root,'public/child/result.txt')),false);
    assert.ok(calls.closed.every(x=>!x.includes('oss-')));
    assert.ok(done.spending.stages.every(x=>x.connection==='closed'&&x.matchesApproval));
    assert.equal(s.view(a).state,'running');
    s.revoke(a,{digest:s.view(a).digest});
  }finally{release();}
  const held=await terminal(s,a);
  assert.equal(held.state,'held');
  assert.equal(fs.existsSync(path.join(root,'public/result.txt')),false);
  assert.ok(calls.oss.every(x=>!x.includes('closed-')));
  assert.equal(s.view(overlap).state,'draft');
  assert.equal(s.view(duplicate).state,'draft');
  assert.equal(c.q('select count(*) n from attempts where j in (?,?)',overlap,duplicate).n,0);
  assert.equal(c.q('select count(*) n from orch_normal_approvals').n,2);
});
