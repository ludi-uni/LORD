import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Core} from '../g2/core.mjs';
import {buildConnections} from './orchestration-connections.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';

function fixture(t,{releaseOn}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-response-contention-'));
  const c=new Core(root),reader=new DatabaseSync(path.join(root,'state.sqlite'),{readOnly:true});
  let locked=false,released=false,busy=0,rollbacks=0;
  const release=()=>{
    if(!locked||released)return;
    released=true;reader.exec('ROLLBACK');reader.close();
  };
  t.after(()=>{release();if(!released)reader.close();c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(c);installNormalProjectPolicy(c);
  const calls=[];
  const adapters=buildConnections([{id:'fixture',kind:'sdk',label:'fixture',destination:'fixture/response',billing:'test contract',version:'v1',
    models:['m1'],model:'m1',available:()=>true,invoke:async(_input,context)=>{
      calls.push(context.model);context.onUsage({model:'m1',inputTokens:1,outputTokens:1});
      if(calls.length===1&&releaseOn){reader.exec('BEGIN');reader.prepare('SELECT id FROM jobs LIMIT 1').get();locked=true;}
      return 'response '+calls.length;
    }}]);
  const service=projectOrchestration(c,adapters);
  service.registerConnection({id:'fixture',previous:[],classifications:['oss']});
  const project=service.registerProject({name:'contention',classification:'oss',allowed:['fixture'],roles:{planner:'fixture',worker:'fixture',reviewer:'fixture'}});
  service.setNormalPermission(project.id,{enabled:true,previous:null});
  const exec=c.db.exec.bind(c.db);
  c.db.exec=sql=>{
    if(sql==='ROLLBACK'){
      rollbacks++;
      if(releaseOn==='rollback'||releaseOn==='hold-rollback'&&rollbacks===2)release();
    }
    try{return exec(sql);}catch(error){
      if(sql==='COMMIT'&&error.code==='ERR_SQLITE_ERROR'&&error.errcode===5){
        busy++;
        if(releaseOn==='busy'||releaseOn==='hold-busy'&&rollbacks===1)release();
      }
      throw error;
    }
  };
  const id=service.prepare(project.id,{task:'synthetic response contention',fundingMode:'registered'}).id;
  const terminal=async()=>{
    for(let i=0;i<200;i++){
      const run=service.view(id);if(run.state!=='running')return run;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('run did not settle');
  };
  return {c,service,id,calls,terminal,contention:()=>({busy,rollbacks,locked,released})};
}

test('a transient response-settlement COMMIT contention retries without another provider call',async t=>{
  const f=fixture(t,{releaseOn:'busy'});
  const approval=f.service.view(f.id).digest;
  await f.service.approve(f.id,{digest:approval});
  const run=await f.terminal();
  assert.equal(run.state,'completed',run.reason);
  assert.deepEqual(f.calls,['m1','m1','m1']);
  assert.equal(run.spending.calls,3);
  assert.equal(run.spending.responses,3);
  assert.equal(run.spending.inputTokens,3);
  assert.ok(run.spending.stages.every(stage=>stage.matchesApproval));
  assert.equal(f.c.q('select approval from jobs where id=?',f.id).approval,approval);
  assert.equal(f.service.parallelStatus().used,0);
  assert.equal(f.contention().busy,1);
});

for(const releaseOn of ['rollback','hold-busy'])test('uncertain response retains the lane, reader released on '+releaseOn,async t=>{
  const f=fixture(t,{releaseOn});
  await f.service.approve(f.id,{digest:f.service.view(f.id).digest});
  const run=await f.terminal();
  const proof=JSON.parse(f.c.q("select proof from attempts where j=? and p='planner'",f.id).proof);
  assert.equal(run.state,'held');
  assert.equal(run.stages[0].state,'unknown');
  assert.equal(run.spending.calls,1);
  assert.equal(run.spending.responses,0);
  assert.equal(run.spending.unresolved,1);
  assert.equal(proof.dispatches[0].state,'contact');
  assert.deepEqual(proof.responseSaveFailure,{phase:'commit',code:'busy'});
  assert.deepEqual(run.hold,{role:'planner',code:'save-unconfirmed'});
  const page=f.service.listPage({offset:0,query:''}).runs[0];
  assert.deepEqual(page.hold,run.hold);
  assert.deepEqual(f.service.list(run.projectId).runs[0].hold,run.hold);
  assert.doesNotMatch(JSON.stringify(page),/responseSaveFailure|dispatches|proof|phase|busy/);
  assert.match(run.reason,/応答.*保存.*再送/);
  assert.equal(run.spending.inputTokens,null);
  assert.equal(run.spending.candidate,null);
  assert.equal(f.calls.length,1);
  assert.equal(f.service.parallelStatus().held,1);
  assert.equal(f.contention().rollbacks,1);
  assert.equal(f.contention().released,true);
  f.service.recoverInterrupted();
  assert.equal(f.calls.length,1);
  assert.equal(f.service.view(f.id).state,'held');
});

test('a reader outlasting both commits leaves the sent attempt recoverable with no replay',async t=>{
  const f=fixture(t,{releaseOn:'hold-rollback'});
  const digest=f.service.view(f.id).digest;
  await f.service.approve(f.id,{digest});
  for(let i=0;i<200&&!f.contention().released;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(f.contention().rollbacks,2);
  assert.equal(f.c.db.isTransaction,false);
  assert.equal(f.service.parallelStatus().used,1);
  const stopped=f.service.view(f.id);
  assert.equal(stopped.spending.unresolved,1);
  assert.equal(stopped.state,'running'); // The second rollback prevented a durable hold.
  assert.equal(stopped.hold,undefined);
  assert.match(stopped.reason,/保留.*保存.*再送/);
  assert.equal(f.c.q('select state from jobs where id=?',f.id).state,'running');
  await assert.rejects(f.service.approve(f.id,{digest}));
  f.service.recoverInterrupted();
  f.service.recoverInterrupted();
  const run=f.service.view(f.id);
  assert.equal(run.state,'held');
  assert.equal(run.stages[0].state,'unknown');
  assert.doesNotMatch(run.reason,/保留.*保存/);
  assert.deepEqual(run.hold,{role:'planner',code:'result-unconfirmed'});
  assert.equal(f.service.parallelStatus().held,1);
  assert.equal(f.calls.length,1);
  assert.equal(f.c.q('select count(*) n from inbox').n,0);
});

for(const phase of ['begin','write'])test('a '+phase+' failure records its phase without retrying or leaking details',async t=>{
  const f=fixture(t);
  const exec=f.c.db.exec.bind(f.c.db),update=f.c.u.bind(f.c);
  let failures=0;
  function failOnce(){
    failures++;
    throw Object.assign(new Error('private-fixture-detail'),{code:'ERR_SQLITE_ERROR',errcode:5});
  }
  f.c.db.exec=sql=>{
    if(phase==='begin'&&f.calls.length===1&&!failures&&sql==='BEGIN IMMEDIATE')failOnce();
    return exec(sql);
  };
  f.c.u=(sql,...args)=>{
    if(phase==='write'&&sql.startsWith('update attempts set proof=')&&args[0].includes('"state":"returned"'))failOnce();
    return update(sql,...args);
  };
  await f.service.approve(f.id,{digest:f.service.view(f.id).digest});
  const run=await f.terminal();
  const {proof}=f.c.q("select proof from attempts where j=? and p='planner'",f.id);
  assert.deepEqual(JSON.parse(proof).responseSaveFailure,{phase,code:'busy'});
  assert.doesNotMatch(proof+JSON.stringify(run),/private-fixture-detail/);
  assert.equal(failures,1);
  assert.equal(run.state,'held');
  assert.equal(run.spending.unresolved,1);
  assert.equal(f.service.parallelStatus().held,1);
  assert.equal(f.calls.length,1);
});
