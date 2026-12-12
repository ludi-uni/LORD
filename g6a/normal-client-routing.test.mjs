import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {installNormalProjectPolicy,normalProjectPolicyReady} from './normal-project-policy.mjs';
import {buildConnections} from './orchestration-connections.mjs';
import {projectFolders} from './project-folders.mjs';
import {inspectGoalSchema,migrateGoalSchema} from './goal-migrations.mjs';

const three=['planner','worker','reviewer'],four=['planner','instructor','worker','reviewer'];
const native=['codex','claude','devin','agy','qoder'];
function fixture(t){
  const root=fs.mkdtempSync(path.join(tmpdir(),'lord-normal-clients-')),c=new Core(root);
  t.after(()=>{c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(c);
  const connections=buildConnections([
    {id:'sdk1',kind:'sdk',label:'SDK',destination:'test SDK',version:'1',billing:'test',available:()=>true,invoke:()=>assert.fail()},
    {id:'api1',kind:'api',label:'API',destination:'test API',version:'1',billing:'test',url:'https://example.invalid/mock',model:'test-v1'},
  ]);
  const calls=[],workspaces=new Set();
  connections.get('codex').models.push('gpt-6.3-astra');
  for(const a of connections.values()){
    a.available=()=>true;
    a.invoke=async(_prompt,ctx)=>{
      ctx.onBeforeContact();ctx.onContact();
      calls.push({id:a.id,model:ctx.model,project:ctx.normalProjectId,cwd:ctx.cwd});
      return 'OK';
    };
  }
  const identity={dev:'fixture',ino:'test'};
  const s=projectOrchestration(c,connections,projectFolders(root),undefined,{
    enable:id=>{workspaces.add(id);return {identity,enabled:true};},
    status:id=>({identity,enabled:workspaces.has(id),availableForStart:workspaces.has(id)}),
    disable:id=>{workspaces.delete(id);}
  });
  for(const id of connections.keys())s.registerConnection({id,previous:[],classifications:['oss']});
  const register=(ids,models)=>{
    const roles=ids.length===3?three:four;
    return s.registerProject({name:'offline',classification:'oss',allowed:[...new Set(ids)],
      roles:Object.fromEntries(roles.map((role,i)=>[role,ids[i]])),
      ...(models?{roleModels:Object.fromEntries(roles.map((role,i)=>[role,models[i]]))}:{})});
  };
  const enable=p=>s.setNormalPermission(p.id,{enabled:true,previous:null,expectedPermissionGeneration:p.permissionGeneration??0});
  async function complete(p){
    const run=s.prepare(p.id,{task:'offline test'});
    const before=s.view(run.id);
    assert.equal(before.normalPermissionEligible,true);
    assert.equal(before.normalPermissionId,p.normalPermissionId);
    await s.approve(run.id,{digest:before.digest});
    for(let i=0;i<100&&s.view(run.id).state==='running';i++)await new Promise(resolve=>setTimeout(resolve,10));
    const after=s.view(run.id);
    assert.equal(after.state,'completed',after.reason);
    assert.equal(s.parallelStatus().used,0);
    assert.equal(c.q('select started from orch_normal_approvals where run=?',run.id).started,1);
    await assert.rejects(s.approve(run.id,{digest:before.digest}));
  }
  return {c,s,connections,calls,workspaces,register,enable,complete};
}

test('GOAL startup accepts only the exact normal approval extension before or after migration',t=>{
  for(const fresh of [true,false]){
    const {c}=fixture(t);
    const before=inspectGoalSchema(c.db);
    assert.equal(before.status,'legacy');
    if(!fresh)migrateGoalSchema(c.db);
    installNormalProjectPolicy(c);
    assert.equal(inspectGoalSchema(c.db).legacyFingerprint,before.legacyFingerprint);
    migrateGoalSchema(c.db);
    assert.equal(inspectGoalSchema(c.db).status,'ready');
    c.db.exec('DROP TRIGGER orch_normal_lane_hold');
    assert.equal(inspectGoalSchema(c.db).status,'unknown');
    c.db.exec('CREATE TRIGGER orch_normal_lane_hold BEFORE DELETE ON orch_normal_lanes BEGIN SELECT 1; END');
    assert.equal(inspectGoalSchema(c.db).status,'unknown');
  }
});

test('a standard DB supports each registered CLI, SDK and API alone without adding legacy qualification rules',async t=>{
  const {c,s,connections,calls,workspaces,register,enable,complete}=fixture(t);
  assert.equal((await s.catalog()).normalPermissionsReady,false);
  installNormalProjectPolicy(c);installNormalProjectPolicy(c);
  assert.equal((await s.catalog()).normalPermissionsReady,true);
  assert.equal(c.q("select 1 from sqlite_schema where name like 'r22_%'"),undefined);
  for(const id of connections.keys()){
    for(const sequence of [three,four]){
      const start=calls.length;
      const p=enable(register(sequence.map(()=>id)));
      assert.equal(p.normalWorkspaceReady,true);
      assert.equal(workspaces.has(p.id),id==='devin');
      assert.equal(calls.length,start);
      await complete(p);
      const sent=calls.slice(start);
      assert.deepEqual(sent.map(x=>x.id),sequence.map(()=>id));
      assert.ok(sent.every(x=>x.project===(id==='devin'?p.id:undefined)));
      assert.ok(sent.every(x=>x.model===connections.get(id).defaultModel));
      assert.ok(sent.every(x=>!fs.existsSync(x.cwd)));
      s.setNormalPermission(p.id,{enabled:false,previous:p.normalPermissionId});
      assert.equal(workspaces.size,0);
    }
  }
});

test('mixed roles pin exact models and only Devin uses the dedicated workspace, including outside the worker role',async t=>{
  const {c,s,register,enable,complete,calls}=fixture(t);installNormalProjectPolicy(c);
  const ids=['devin','agy','codex','claude'],models=['swe-2-medium',null,'gpt-6.3-astra','sonnet'];
  const p=enable(register(ids,models));
  await complete(p);
  assert.deepEqual(calls.map(x=>x.id),ids);
  assert.deepEqual(calls.map(x=>x.model),models);
  assert.deepEqual(calls.map(x=>x.project),[p.id,undefined,undefined,undefined]);
  const short=enable(register(['qoder','codex','sdk1']));
  assert.throws(()=>s.prepare(short.id,{task:'goal',goalMode:true}),/4工程/);
});

test('stale registration, revoked classification and changed provider metadata cannot authorize a send',async t=>{
  const {c,s,register,enable,connections,calls}=fixture(t);installNormalProjectPolicy(c);
  const p=register(three.map(()=>'codex'));
  const updated=s.setModels(p.id,{previous:p.roleModels,roleModels:{...p.roleModels,worker:'gpt-6.3-astra'}});
  assert.throws(()=>enable(p),/再取得/);
  const active=enable(updated);
  const {id}=s.prepare(p.id,{task:'frozen'}),digest=s.view(id).digest;
  connections.get('codex').destination='changed host';
  await assert.rejects(s.approve(id,{digest}));
  assert.throws(()=>s.prepare(p.id,{task:'unconfirmed destination'}));
  connections.get('codex').destination='OpenAI / Codex';
  s.registerConnection({id:'codex',previous:['oss'],classifications:[]});
  await assert.rejects(s.approve(id,{digest}));
  assert.throws(()=>s.prepare(active.id,{task:'revoked class'}));
  assert.equal(calls.length,0);
});

test('a client can be selected before setup, but an unavailable client cannot start an approved run',async t=>{
  const {c,s,register,enable,connections,calls}=fixture(t);installNormalProjectPolicy(c);
  connections.get('agy').available=()=>false;
  const p=enable(register(three.map(()=>'agy')));
  const {id}=s.prepare(p.id,{task:'unavailable'});
  await assert.rejects(s.approve(id,{digest:s.view(id).digest}),/利用できない接続先/);
  assert.equal(s.view(id).state,'draft');
  assert.equal(s.parallelStatus().used,0);
  assert.equal(calls.length,0);
});

test('the DB refuses altered routes and a skipped stage even with an approval row',t=>{
  const {c,s,register,enable}=fixture(t);installNormalProjectPolicy(c);
  const p=enable(register(['claude','codex','agy','qoder']));
  const {id}=s.prepare(p.id,{task:'lane guard'});
  const {contract}=c.q('select contract from orch_runs where id=?',id);
  const now=Date.now(),digest=s.view(id).digest;
  c.u("update jobs set state='running',due=?,approval=?,approvedAt=?,approver='paired-web-owner' where id=?",now+86400000,digest,now,id);
  c.u('insert into orch_normal_approvals(run,project,permission,contract,digest) values(?,?,?,?,?)',id,p.id,p.normalPermissionId,contract,digest);
  const stage=role=>{
    c.u("insert into attempts(a,j,p,state) values(?,?,?,'reserved')",role,id,role);
    c.u('insert into orch_stages(run,role,attempt) values(?,?,?)',id,role,role);
  };
  stage('planner');
  const claim=()=>c.u("insert into orch_normal_lanes values('planner',?,?)",id,p.id);
  for(const change of [{model:'different'},{destination:'other'},{kind:'sdk'},{connection:'agy'},{role:'reviewer'}]){
    const spec=JSON.parse(contract);
    Object.assign(spec.routes[1],change);
    const forged=JSON.stringify(spec);
    c.u('update orch_runs set contract=? where id=?',forged,id);
    c.u('update orch_normal_approvals set contract=? where run=?',forged,id);
    assert.throws(claim,/normal project lane denied/);
  }
  c.u('update orch_runs set contract=? where id=?',contract,id);
  c.u('update orch_normal_approvals set contract=? where run=?',contract,id);
  c.u("update orch_connections set classes='[]' where id='agy'");
  assert.throws(claim,/normal project lane denied/);
  c.u("update orch_connections set classes=? where id='agy'",JSON.stringify(['oss']));
  claim();
  c.u("update attempts set state='verified' where a='planner'");
  c.u("update orch_stages set output='planned' where run=? and role='planner'",id);
  stage('worker');
  assert.throws(()=>c.u("update orch_normal_lanes set a='worker' where run=?",id),/normal project lane denied/);
});

test('standard installation refuses active work, unknown lane triggers and incomplete legacy protection',t=>{
  const {c}=fixture(t);
  c.u("insert into slot values(1,'busy')");
  assert.throws(()=>installNormalProjectPolicy(c),/active/);
  c.u('delete from slot');
  c.db.exec('CREATE TRIGGER r22_no_transfer BEFORE UPDATE ON slot BEGIN SELECT 1; END');
  assert.throws(()=>installNormalProjectPolicy(c));
  c.db.exec('DROP TRIGGER r22_no_transfer');
  assert.equal(c.q("select 1 from sqlite_schema where name='orch_normal_approvals'"),undefined);
  installNormalProjectPolicy(c);
  c.db.exec('DROP TRIGGER orch_normal_lane_insert; CREATE TRIGGER orch_normal_lane_insert BEFORE INSERT ON orch_normal_lanes BEGIN SELECT 1; END');
  assert.equal(normalProjectPolicyReady(c),false);
  assert.throws(()=>installNormalProjectPolicy(c));
  assert.match(c.q("select sql from sqlite_schema where name='orch_normal_lane_insert'").sql,/SELECT 1/);
});
