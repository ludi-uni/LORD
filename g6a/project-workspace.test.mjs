import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Core} from '../g2/core.mjs';
import {migrateGoalSchema,inspectGoalSchema} from './goal-migrations.mjs';
import {createGoalStore} from './goal-store.mjs';
import {migrateOrchestration} from './project-orchestration.mjs';
import {normalOperation} from './normal-operation.mjs';
import {migrateProjectWorkspace,projectWorkspace,projectWorkspaceReady} from './project-workspace.mjs';
import {appFor} from './server.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const body={purpose:'比較結果を残す',requirements:['比較する'],successCriteria:['結果を説明できる'],
  scope:['公開 API'],constraints:['変更しない'],delegation:[],budget:{maxRuns:0,maxCalls:0,maxJPY:0}};
const proposal={ready:true,reply:'要求を整理しました。',goal:'比較結果を残す',output:'比較表',requirements:[
  {id:'R1',description:'読み取り専用で比較する',needs:[]}],criteria:[],module:'',task:'',input:'',open:''};

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-workspace-test-')),packets=[];
  let current;
  t.after(()=>{current?.c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  function open(seed=false) {
    const c=new Core(root);
    const core=normalOperation(c,{async projectConsultationTurnOnce({packet}){
      packets.push(packet);
      const response=packet.latestUserMessage==='仕様をまとめる'?proposal:{...proposal,ready:false,reply:'技術相談の回答 '+packets.length};
      return {thread:randomUUID(),turn:randomUUID(),reply:JSON.stringify(response),usage:null,
        area:{kind:'windows-job-v1',active:0,exitCode:0,stopRequested:false}};
    }});
    migrateOrchestration(c);
    if(seed){
      c.u('INSERT INTO orch_connections VALUES (?,?)','codex','["oss","closed"]');
      for (const [id,classification] of [['p','oss'],['q','oss'],['closed','closed']]) {
        c.u('INSERT INTO orch_projects VALUES (?,?)',id,JSON.stringify({id,name:id,classification,allowed:['codex']}));
      }
      migrateGoalSchema(c.db);migrateProjectWorkspace(c.db);
    }
    core.projectWorkspace=projectWorkspace(c,core.projectConsultation);
    const origin='http://127.0.0.1:4899';
    const app=appFor(origin,'workspace-test',core);
    let cookie;
    const raw=(url,body,header={})=>app.request(origin+'/api/'+url,{method:body===undefined?'GET':'POST',
      headers:{Host:new URL(origin).host,Origin:origin,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{}),...header},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const request=async(url,body,expected=200)=>{
      const r=await raw(url,body),value=await r.json();
      assert.equal(r.status,expected,JSON.stringify(value));
      return value;
    };
    current={c,core,raw,request,async pair(){
      const r=await raw('pair',{code:'workspace-test'});
      assert.equal(r.status,200);cookie=r.headers.get('set-cookie').split(';')[0];
    }};
    return current;
  }
  function reopen(){current.c.db.close();current=null;return open();}
  return {...open(true),reopen,packets};
}

const url=(p='p',suffix='')=>'project-workspace/'+p+(suffix?'/'+suffix:'');
const newSession=(f,p='p',key=randomUUID())=>f.request(url(p,'sessions'),{title:'設計相談',key});
function envelope(message,seq,references=[]){
  return {message,seq,request:randomUUID(),classification:'PUBLIC',confirmedDigest:sha(message),
    fundingMode:'included-only',references};
}
function selection(ref){
  const {kind,id,revision,digest}=ref;
  return {kind,id,revision,digest};
}

test('project workspace refuses to initialize without the GOAL schema',()=>{
  const db=new DatabaseSync(':memory:');
  try { assert.throws(()=>migrateProjectWorkspace(db),/GOAL/); } finally { db.close(); }
});

test('normal gates, atomic session creation and retry on an unapproved project',async t=>{
  const f=fixture(t);
  assert.equal((await f.raw(url())).status,401);
  await f.pair();
  assert.equal((await f.raw(url('p','sessions'),{title:'draft',key:randomUUID()},{Origin:'http://localhost:7777'})).status,403);
  const key=randomUUID();
  const session=await newSession(f,'closed',key);
  assert.deepEqual(await newSession(f,'closed',key),session);
  const overview=await f.request(url('closed'));
  assert.equal(overview.sessions.length,1);
  assert.equal(overview.consultation.canSend,false);
  assert.deepEqual(overview.references,[]);
  await f.request(url('closed','sessions/'+session.id+'/turn'),envelope('外部送信されない',0),403);
  assert.equal(f.packets.length,0);
  assert.equal(f.c.q('SELECT count(*) AS n FROM b3Turn').n,0);
  const count=f.c.q('SELECT count(*) AS n FROM b3Chat').n;
  f.c.db.exec(`CREATE TEMP TRIGGER fail_link BEFORE INSERT ON main.project_workspace_requests
    BEGIN SELECT RAISE(ABORT,'link failed'); END;`);
  await f.request(url('p','sessions'),{title:'rollback',key:randomUUID()},409);
  assert.equal(f.c.q('SELECT count(*) AS n FROM b3Chat').n,count);
});

test('multiple turns and sessions work before any GOAL exists and create no execution job',async t=>{
  const f=fixture(t);await f.pair();
  const {id}=await newSession(f), {id:second}=await newSession(f);
  assert.deepEqual((await f.request(url())).goals,[]);
  const route=id=>url('p','sessions/'+id+'/turn');
  const first=envelope('公開 API の特徴は何ですか',0);
  await f.request(route(id),first);
  await f.request(route(id),first,409);
  await f.request(route(id),envelope('比較の観点を教えてください',1));
  await f.request(route(second),envelope('一般的な相談です',0));
  assert.equal(f.packets.length,3);
  assert.equal(f.packets[1].history[0].text,first.message);
  assert.deepEqual(f.packets[2].history,[]);
  assert.deepEqual(f.packets.map(p=>p.projectReferences),[[],[],[]]);
  assert.equal((await f.request(url('p','sessions/'+id))).turns.length,2);
  assert.equal(f.c.q('SELECT count(*) AS n FROM jobs').n,0);
  assert.equal(f.c.q('SELECT count(*) AS n FROM orch_runs').n,0);
  assert.equal(f.c.q("SELECT count(*) AS n FROM attempts WHERE state='verified'").n,3);
  assert.equal(f.c.q('SELECT 1 FROM slot'),undefined);
  assert.equal((await f.raw('dialogs/'+id+'/turn',Object.fromEntries(Object.entries(envelope('別経路',2)).filter(([key])=>key!=='references')))).status,409);
  assert.equal(f.packets.length,3);
});

test('adoption, correction, specification and GOAL source histories survive re-open',async t=>{
  let f=fixture(t);const reopen=f.reopen; await f.pair();
  const {id}=await newSession(f),{id:other}=await newSession(f);
  await f.request(url('p','sessions/'+id+'/turn'),envelope('仕様をまとめる',0));
  const decision=await f.request(url('p','decisions'),{dialogId:id,turn:0});
  assert.equal(decision.origin,'ai');
  assert.equal(decision.status,'proposed');
  let data=await f.request(url());
  assert.ok(!data.references.some(ref=>ref.kind==='decision'));
  const spec=await f.request(url('p','specifications'),{dialogId:id,revision:1,generation:0});
  const action=url('p','decisions/'+decision.id);
  await f.request(action,{action:'adopt',generation:1});
  await f.request(action,{action:'adopt',generation:1},409);
  await f.request(action,{action:'correct',generation:2,text:'修正案です。'});
  data=await f.request(url());
  assert.equal(data.decisions[0].status,'proposed');
  assert.equal(data.decisions[0].adopted.generation,2);
  await f.request(url('p','goals'),{dialogId:other,body,decisionIds:[{id:decision.id,revision:1}],specificationId:spec.id},409);
  assert.deepEqual((await f.request(url())).goals,[]);
  const goal=await f.request(url('p','goals'),{dialogId:other,body,decisionIds:[{id:decision.id,revision:2}],specificationId:spec.id});
  const bad={dialogId:other,body:{...body,purpose:'古い更新'},decisionIds:[],specificationId:null,generation:0};
  await f.request(url('p','goals/'+goal.id),bad,409);
  assert.equal(createGoalStore(f.c.db,{persistence:true}).getGoal('p',goal.id).generation,1);
  f=reopen();await f.pair();
  const restored=await f.request(url());
  assert.equal(restored.sessions.length,2);
  assert.equal((await f.request(url('p','sessions/'+id))).turns.length,1);
  assert.equal(restored.specifications[0].digest,spec.digest);
  assert.equal(restored.goals[0].sources[0].specificationId,spec.id);
  assert.equal(restored.goals[0].sources[0].decisions[0].revision,2);
  assert.equal(restored.decisions[0].history.length,3);
  assert.equal(restored.goals[0].state,'draft');
  assert.equal(inspectGoalSchema(f.c.db).status,'ready');
  assert.deepEqual(f.c.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('reference selection rejects cross-project, stale, closed and secret-bearing content before dispatch',async t=>{
  const f=fixture(t);await f.pair();
  const {id}=await newSession(f),{id:other}=await newSession(f,'q');
  const {id:legacy}=f.core.dialogs.create();
  await f.request(url('p','sessions/link'),{dialogId:legacy});
  await f.request(url('p','sessions/link'),{dialogId:legacy});
  await f.request(url('q','sessions/link'),{dialogId:legacy},404);
  await f.request(url('q','sessions/'+id),undefined,404);
  await f.request(url('q','specifications'),{dialogId:id,revision:1,generation:0},404);
  await f.request(url('q','goals'),{dialogId:id,body,decisionIds:[],specificationId:null},404);
  const decision=await f.request(url('p','decisions'),{dialogId:id,text:'既存の公開仕様を維持する。'});
  const action=url('p','decisions/'+decision.id);
  await f.request(action,{action:'adopt',generation:1});
  const ref=selection((await f.request(url())).references.find(row=>row.id===decision.id));
  await f.request(url('q','sessions/'+other+'/turn'),envelope('参照できません',0,[ref]),409);
  const {id:otherInProject}=await newSession(f);
  await f.request(url('p','sessions/'+otherInProject+'/turn'),envelope('採用内容を踏まえて説明してください',0,[ref]));
  assert.equal(f.packets[0].projectReferences[0].text,'既存の公開仕様を維持する。');
  await f.request(action,{action:'revoke',generation:2});
  await f.request(url('p','sessions/'+otherInProject+'/turn'),envelope('古い参照',1,[ref]),409);
  await f.request(url('p','sessions/'+otherInProject+'/turn'),envelope('現在の範囲で回答',1));
  assert.deepEqual(f.packets[1].history,[]);
  const secret=await f.request(url('p','decisions'),{dialogId:id,text:'password: fake-only-for-test'});
  await f.request(url('p','decisions/'+secret.id),{action:'adopt',generation:1});
  assert.ok(!(await f.request(url())).references.some(row=>row.id===secret.id));
  const secretRef={kind:'decision',id:secret.id,revision:2,digest:sha('forged')};
  await f.request(url('p','sessions/'+id+'/turn'),envelope('送信を拒否',0,[secretRef]),409);
  f.c.u("UPDATE orch_connections SET classes='[]' WHERE id='codex'");
  await f.request(url('p','sessions/'+id+'/turn'),envelope('許可がなくなった',0),403);
  assert.equal(f.packets.length,2);
});

test('artifacts, drafts and progress expose only records associated with the selected project',async t=>{
  const f=fixture(t);await f.pair();
  f.c.db.exec(`INSERT INTO jobs(id,state) VALUES('run-p','delivered'),('run-q','delivered');
    INSERT INTO orch_runs(id,project,contract,created) VALUES('run-p','p','{}',1),('run-q','q','{}',1);
    INSERT INTO inbox VALUES('run-p','delivery','digest-p'),('run-q','delivery','digest-q');`);
  const store=createGoalStore(f.c.db,{persistence:true}), fresh=store.createGoal('p',body);
  f.c.u("INSERT INTO orch_goal_runs(run,criteria,capabilities,review,state) VALUES('run-p','[]','[]',?,'held')",
    JSON.stringify({criteria:[{status:'verified'},{status:'unmet'}]}));
  const data=await f.request(url());
  assert.deepEqual(data.runs.map(row=>row.id),['run-p']);
  assert.equal(data.artifacts[0].digest,'digest-p');
  assert.deepEqual(data.artifacts.find(item=>item.kind==='review').counts,{verified:1,unmet:1,unverifiable:0});
  assert.equal(data.goals[0].id,fresh.id);
  assert.deepEqual((await f.request(url('q'))).goals,[]);
  assert.ok(data.references.some(ref=>ref.kind==='goal'&&ref.status==='draft'));
  assert.ok(!JSON.stringify(data).includes('digest-q'));
});

test('project artifacts show only rechecked GOAL deliveries for the selected project',t=>{
  const f=fixture(t);
  f.c.db.exec(`INSERT INTO jobs(id,state) VALUES('run-p','completed'),('run-q','completed'),('lost','completed');
    INSERT INTO orch_runs(id,project,contract,created) VALUES('run-p','p','{}',1),('run-q','q','{}',1),('lost','p','{}',2);
    INSERT INTO inbox VALUES('run-p','goal-delivery','receipt-p'),('run-q','goal-delivery','receipt-q'),('lost','goal-delivery','bad');`);
  const viewed=[];
  const orchestration={view(id){
    viewed.push(id);
    return {acceptance:{delivered:id==='run-p',record:{digest:'receipt-p'}}};
  }};
  const workspace=projectWorkspace(f.c,f.core.projectConsultation,{orchestration});
  const data=workspace.overview('p');
  assert.deepEqual(data.artifacts.map(a=>[a.id,a.digest]),[['run-p','receipt-p']]);
  assert.equal(viewed.includes('run-q'),false);
  assert.match(data.artifacts[0].title,/独立検収/);
  assert.equal(f.core.projectWorkspace.overview('p').artifacts.length,0);
});

test('visible delivery count includes only eligible selected-project receipts',t=>{
  const f=fixture(t);
  f.c.db.exec(`INSERT INTO jobs(id,state) VALUES
      ('legacy-a','delivered'),('legacy-b','delivered'),('legacy-stale','completed'),('legacy-empty','delivered'),('legacy-q','delivered'),
      ('run-p','completed'),('run-q','completed'),('lost','completed'),('held','held'),('empty-goal','completed'),('review','held');
    INSERT INTO orch_runs(id,project,contract,created) VALUES
      ('legacy-a','p','{}',1),('legacy-b','p','{}',2),('legacy-stale','p','{}',3),('legacy-empty','p','{}',4),('legacy-q','q','{}',5),
      ('run-p','p','{}',6),('run-q','q','{}',7),('lost','p','{}',8),('held','p','{}',9),('empty-goal','p','{}',10),('review','p','{}',11);
    INSERT INTO inbox VALUES
      ('legacy-a','delivery','legacy-a'),('legacy-b','delivery','legacy-b'),('legacy-stale','delivery','stale'),('legacy-empty','delivery','   '),('legacy-q','delivery','foreign'),
      ('run-p','goal-delivery','receipt-p'),('run-q','goal-delivery','receipt-q'),('lost','goal-delivery','lost'),('held','goal-delivery','held'),('empty-goal','goal-delivery','   ');`);
  f.c.u("INSERT INTO orch_goal_runs(run,criteria,capabilities,review,state) VALUES('review','[]','[]',?,'held')",
    JSON.stringify({criteria:[{status:'verified'}]}));
  const viewed=[];
  const orchestration={view(id){
    viewed.push(id);
    return {acceptance:{delivered:id==='run-p'||id==='empty-goal',record:{digest:id==='run-p'?'receipt-p':'   '}}};
  }};
  const workspace=projectWorkspace(f.c,f.core.projectConsultation,{orchestration});
  const data=workspace.overview('p');
  assert.equal(data.visibleDeliveryCount,3);
  assert.deepEqual(data.artifacts.filter(a=>a.deliveryConfirmed).map(a=>a.id),['legacy-a','legacy-b','run-p']);
  assert.deepEqual(data.artifacts.filter(a=>a.deliveryConfirmed===false).map(a=>a.id),['legacy-empty','legacy-stale','empty-goal']);
  assert.equal(data.artifacts.find(a=>a.kind==='review').deliveryConfirmed,undefined);
  assert.ok(data.artifacts.every(a=>a.kind==='review'||typeof a.deliveryConfirmed==='boolean'));
  assert.deepEqual(data.artifacts.filter(a=>typeof a.deliveryConfirmed==='boolean').map(a=>[a.id,a.digest]),[
    ['legacy-a','legacy-a'],['legacy-b','legacy-b'],['legacy-empty','   '],['legacy-stale','stale'],['empty-goal','   '],['run-p','receipt-p']]);
  assert.ok(data.artifacts.some(a=>a.kind==='review'));
  assert.equal(viewed.includes('run-q'),false);
  assert.equal(viewed.includes('held'),false);
  assert.ok(viewed.includes('lost'));
  const withoutAcceptance=f.core.projectWorkspace.overview('p');
  assert.equal(withoutAcceptance.visibleDeliveryCount,2);
  assert.ok(!withoutAcceptance.artifacts.some(a=>a.id==='run-p'));
  f.c.u("update jobs set state='held' where id in ('legacy-a','legacy-b','run-p')");
  assert.equal(workspace.overview('p').visibleDeliveryCount,0);
});

test('workspace migration is additive and idempotent, and schema substitution disables the feature',t=>{
  const f=fixture(t);
  const objects=()=>f.c.db.prepare("SELECT name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
  const before=objects();
  migrateProjectWorkspace(f.c.db);
  assert.deepEqual(objects(),before);
  assert.equal(projectWorkspaceReady(f.c.db),true);
  assert.equal(inspectGoalSchema(f.c.db).status,'ready');
  f.c.db.exec('DROP TRIGGER project_workspace_specs_dialog_scope');
  assert.equal(projectWorkspaceReady(f.c.db),false);
  assert.equal(projectWorkspace(f.c,f.core.projectConsultation),null);
  assert.throws(()=>migrateProjectWorkspace(f.c.db),/GOAL|unknown/);
});
