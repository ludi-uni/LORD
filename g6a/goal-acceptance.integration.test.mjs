import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {Hono} from 'hono';
import {projectOrchestration,registerOrchestrationApi} from './project-orchestration.mjs';
import {projectFolders} from './project-folders.mjs';
import {benchmarkAcceptance} from './fixtures/p0-acceptance.mjs';
import {manifest,sha256} from './tree-store-v2.mjs';
import {projectRunTimeAcceptance} from './project-run-time-acceptance.mjs';
import {runTimeMutationCheck as quality} from './inspection-checks.mjs';
import {checkedEvidence} from './acceptance-run.mjs';
import {canonicalDigest} from './runner-profile.mjs';
import {acceptanceView} from './goal-acceptance.mjs';
import {repairReadTargets} from './goal-read-mode.mjs';
import {cases} from './fixtures/p0-cases.mjs';
import {openBenchmarkDesk} from './fixtures/p0-desk.mjs';

function fixture(t,example,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-accept-goal-'));
  const adapter={id:options.connectionId??'fixture',kind:'cli',label:'Test',destination:'test',billing:'offline',version:'1',
    models:['mock'],available:()=>true,invoke:options.invoke??(()=>assert.fail('unexpected call'))};
  const f=openBenchmarkDesk({root,id:example.id,adapter,model:'mock',backend:options.backend,git:!!options.git,promptStyle:options.promptStyle,editMode:options.editMode,contextMode:options.contextMode,finalReadPolicy:options.finalReadPolicy,requiredChanges:options.requiredChanges,repairReview:options.repairReview,findingChecks:options.findingChecks});
  t.after(()=>{f.c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  return {...f,adapter};
}

test('changing the registered prompt style requires a new approval even with the same checks',async t=>{
  const example=cases[1],f=fixture(t,example);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const {policy}=benchmarkAcceptance({id:example.id,root:f.root,projectId:f.project.id,
    folderBinding:f.binding,promptStyle:'scoped-v1'});
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(draft.id,{digest:draft.digest}),/検収方法が変わりました/);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  assert.equal(service.view(draft.id).state,'draft');
  const registered=service.view(service.prepare(f.project.id,f.body).id);
  assert.equal(registered.acceptance.planDigest,draft.acceptance.planDigest);
  assert.equal(registered.acceptance.promptStyle,'scoped-v1');
  assert.equal(draft.acceptance.promptStyle,undefined);
});

test('approval pins independent checks and initial file contents before any call',async t=>{
  const example=cases[0];
  const {c,s,project,body,dir}=fixture(t,example);
  const {id}=s.prepare(project.id,body);
  const draft=s.view(id);
  assert.ok(draft.acceptance,'missing approved check list');
  assert.deepEqual(draft.acceptance.checks.map(x=>x.id),example.checks.map(x=>x.id));
  fs.appendFileSync(path.join(dir,'cli.mjs'),'// changed before approval');
  await assert.rejects(s.approve(id,{digest:draft.digest}),/変更|基点/);
  assert.equal(s.view(id).state,'draft');
  assert.equal(c.q('select count(*) n from attempts').n,0);
});

const docker=process.env.LORD_RUNNER_DOCKER_TEST==='1';
const reply=(text='PASS\n')=>({status:'normal-exit',exitCode:0,output:{stdout:Buffer.from(text),stderr:Buffer.alloc(0)},
  stop:{localClosed:true,external:'settled'},events:[],container:{released:true},nonce:'fixture',maxArtifactBytes:0});

// Only the model replies are scripted. All reads and writes go through the real workspace protocol.
function scripted(example,targets=['solution'],options={}){
  const calls=[],queue=[];
  let round=0,current=example.base;
  const names=Object.keys(current);
  async function invoke(prompt,ctx){
    ctx.onBeforeContact();ctx.onContact();
    calls.push(prompt);
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',
      criteria:example.checks.map(({id,description})=>({id,description,evidence:'read',requiredOperations:['read']})),
      capabilities:['read','write'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示')){
      round++;
      return '指定されたファイルだけを修正してください。';
    }
    if(!queue.length&&prompt.startsWith('担当: 実装案・成果物の作成')){
      const target=example[targets[Math.min(round-1,targets.length-1)]];
      for(const name of names){
        if(current[name]===target[name])continue;
        queue.push({action:'read',path:name,offset:0},{action:'write',path:name,before:sha256(current[name]),content:target[name]});
      }
      current=target;
      queue.push({action:'done',output:'実装しました。'});
    }
    if(!queue.length){
      for(const name of names)queue.push({action:'read',path:name,offset:0});
      const evidence=names.map(path=>({kind:'read',path,...(options.badDigest?{digest:'0'.repeat(64)}:{observed:true})}));
      queue.push({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',evidence}))});
    }
    return JSON.stringify(queue.shift());
  }
  return {invoke,calls};
}

function api(s){
  const app=new Hono();
  registerOrchestrationApi(app,s);
  return async (route,body)=>{
    const r=await app.request('/api/orchestration/'+route,body===undefined?{}:{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    const json=await r.json();
    assert.equal(r.status,200,JSON.stringify(json));
    return json;
  };
}
async function start(f){
  const request=api(f.s);
  const {id}=await request('projects/'+f.project.id+'/runs',f.body);
  const draft=await request('runs/'+id);
  assert.equal(draft.state,'draft');
  assert.equal(draft.acceptance.state,'pending');
  assert.equal(draft.acceptance.receiptState,undefined);
  await request('runs/'+id+'/approve',{digest:draft.digest});
  return id;
}
async function finish(f,id){
  const request=api(f.s),until=Date.now()+150000;
  while(Date.now()<until){
    const run=await request('runs/'+id);
    if(run.state!=='running')return run;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.fail('Goal did not settle');
}
// A registered quality check uses the same runner for its six controls and
// the actual candidate. Vary the runner replies without contacting providers.
function qualityDesk(t,{control,results=['pass'],during,realChecks=false}={}){
  const helper='g6a/request-ui/expiry-time.mjs',tests='g6a/expiry-time.test.mjs';
  const base=Object.fromEntries([helper,tests].map(name=>[name,fs.readFileSync(new URL('../'+name,import.meta.url),'utf8')]));
  const example={base,solution:{
    [helper]:base[helper]+`
export function formatRunTime(v,label='時刻未記録'){return validExpiryTime(v)?new Date(v).toLocaleString('ja-JP'):label;}
`,
    [tests]:base[tests]+`
import {formatRunTime as fmt} from './request-ui/expiry-time.mjs';
test('candidate',()=>{
  assert.equal(fmt(2,'abc'),new Date(2).toLocaleString('ja-JP'));
  for(const v of [0,-2,1.4,'2','',null,undefined,NaN,Infinity,8640000000000001])assert.equal(fmt(v),'時刻未記録');
  assert.equal(fmt(null,''),'');
  assert.equal(fmt(null,'abc'),'abc');
});
`},
    checks:[{id:quality.id,description:'生成テストの品質'}]};
  const model=scripted(example);
  const f=fixture(t,cases[0],model);
  fs.mkdirSync(path.join(f.dir,'g6a/request-ui'),{recursive:true});
  for(const [name,src] of Object.entries(base))fs.writeFileSync(path.join(f.dir,name),src);
  const baseline=manifest(Object.entries(base).map(([name,src])=>{
    const b=Buffer.from(src);return {path:name,mode:'100644',size:b.length,sha256:f.store.put(b)};
  }),f.store.limits);
  const controls=['pass','infinite','candidate-failed','tests-invalid','tests-invalid','mutation-invalid'];
  const observed=[];
  const backend={async run(){
    const index=observed.length;
    observed.push(model.calls.length);
    during?.(f,index);
    const outcome=control?.(index)??controls[index]??results[Math.min(index-controls.length,results.length-1)];
    if(outcome==='unknown')return {...reply(),stop:{localClosed:false,external:'unknown'},container:{released:false}};
    if(outcome==='environment')return {...reply(),status:'environment-missing',exitCode:null};
    const ok=outcome==='pass';
    const report=ok||quality.steps.includes(outcome)
      ?{version:1,checks:quality.steps.map(id=>({id,pass:id!==outcome}))}
      :{version:1,invalid:outcome};
    return {...reply(JSON.stringify(report)+'\n'),status:ok?'normal-exit':'nonzero-exit',exitCode:ok?0:1};
  }};
  const policy=projectRunTimeAcceptance({baseline,store:f.store,task:f.body.task,projectId:f.project.id,
    folderBinding:f.binding,backend:realChecks?undefined:backend,promptStyle:'scoped-v1'});
  f.s=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  return Object.assign(f,{observed,calls:model.calls});
}

test('quality preflight with real controls precedes independent review and delivery',
  {skip:!docker,timeout:150000},async t=>{
    const f=qualityDesk(t,{realChecks:true});
    const run=await finish(f,await start(f));
    assert.equal(run.state,'completed',run.reason);
    assert.equal(run.acceptance.calibration.state,'passed');
    const {record}=run.acceptance;
    const calibration=checkedEvidence(JSON.parse(f.store.get(record.calibration.ref)));
    const outcome=checkedEvidence(JSON.parse(f.store.get(record.ref)).proof);
    assert.equal(outcome.calibrationDigest,record.calibration.digest);
    assert.equal(calibration.approval,run.digest);
    assert.equal(calibration.rows[0].samples.length,6);
    assert.equal(outcome.rows[0].samples[0].runner.verdict.counts.pass,15);
    assert.equal(run.goalProgress.calls,f.calls.length);
    assert.equal(run.acceptance.delivered,true);
    assert.equal(f.c.inbox().length,1);
    assert.ok(f.calls.every(p=>!p.includes('time controls')&&!p.includes('MUTATED')&&!p.includes('error on mutation')));
  });

for(const [problem,category,position] of [
  ['tests-invalid','acceptance-plan',0],['pass','acceptance-plan',1],['environment','environment',0],['unknown','unknown',0]
])test('quality preflight holds before dispatch on '+problem,async t=>{
  const f=qualityDesk(t,{control:i=>i===position?problem:null});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.deepEqual(f.observed,Array(position+1).fill(0));
  assert.equal(f.calls.length,0);
  assert.equal(run.goalProgress.calls,0);
  assert.equal(run.acceptance.calibration.category,category);
  assert.equal(run.hold.code,category==='unknown'?'result-unconfirmed':
    category==='environment'?'inspection-unconfirmed':'inspection-configuration');
  assert.equal(run.acceptance.delivered,false);
  assert.match(run.reason,/校正/);
  assert.equal(f.c.inbox().length,0);
  assert.equal(f.c.q('select count(*) n from orch_normal_lanes').n,category==='unknown'?1:0);
  assert.equal(f.c.q('select state from attempts where j=?',id).state,category==='unknown'?'unknown':'rejected');
  assert.doesNotMatch(JSON.stringify(run),/MUTATED|node:test|time controls|\/cache\//);
});

for(const action of ['revoke','interruption'])test('quality preflight stops on '+action+' without dispatch',async t=>{
  const f=qualityDesk(t,{during(f,i){
    if(i!==0)return;
    const row=f.c.q("select id,approval from jobs where state='running'");
    if(action==='revoke')f.s.revoke(row.id,{digest:row.approval});
    else f.s.recoverInterrupted();
  }});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.equal(f.calls.length,0);
  assert.equal(f.observed.length,1);
  assert.equal(f.s.parallelStatus().held,action==='revoke'?0:1);
  assert.equal(f.c.inbox().length,0);
  await assert.rejects(f.s.approve(id,{digest:run.digest}));
});

test('quality preflight checks again for changes to the approved baseline before dispatch',async t=>{
  const f=qualityDesk(t,{during(f,i){if(!i)fs.appendFileSync(path.join(f.dir,'g6a/expiry-time.test.mjs'),'// changed');}});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'held');
  assert.equal(f.calls.length,0);
  assert.equal(f.c.inbox().length,0);
});

for(const issue of ['mutation-invalid','baseline-failed','environment','unknown'])
  test('calibrated quality check stops before reviewer or repair on '+issue,async t=>{
    const f=qualityDesk(t,{results:[issue]});
    const run=await finish(f,await start(f));
    assert.equal(run.state,'held',run.reason);
    assert.equal(run.acceptance.calibration.state,'passed');
    assert.equal(run.acceptance.record.rows[0].issue,issue);
    assert.equal(run.hold.code,issue==='unknown'?'result-unconfirmed':
      issue==='environment'?'inspection-unconfirmed':'inspection-configuration');
    assert.equal(run.acceptance.record.reviewDigest,null);
    assert.equal(f.observed.length,7);
    assert.equal(f.calls.length,f.observed[6]);
    assert.ok(f.calls.every(p=>!p.startsWith('担当: 独立レビュー')));
    assert.equal(f.c.inbox().length,0);
    assert.equal(f.c.q('select count(*) n from orch_normal_lanes').n,issue==='unknown'?1:0);
  });

test('quality preflight is not repeated on repair, but an unchanged failure stops after one repair',async t=>{
  const f=qualityDesk(t,{results:['infinite']});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'held',run.reason);
  assert.match(run.reason,/同じ.*検査/);
  assert.equal(run.goalProgress.iteration,2);
  assert.equal(f.observed.length,8);
  assert.deepEqual(run.acceptance.record.rows[0].failedChecks,['infinite']);
  assert.equal(f.c.inbox().length,0);
  assert.equal(f.c.q('select count(*) n from orch_normal_lanes').n,0);
});

test('quality preflight permits a corrected candidate after distinct repairable failures',async t=>{
  const f=qualityDesk(t,{results:['tests-invalid','infinite','pass']});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.iteration,3);
  assert.equal(run.acceptance.calibration.state,'passed');
  assert.deepEqual(f.observed.slice(0,6),Array(6).fill(0));
  assert.equal(f.observed.length,9);
  assert.equal(f.c.inbox().length,1);
  assert.equal(run.acceptance.delivered,true);
  assert.equal(run.acceptance.record.calibration.evidenceDigest,run.acceptance.calibration.evidenceDigest);
  assert.ok(f.calls.every(p=>!p.includes('time controls')&&!p.includes('MUTATED')&&!p.includes('tests-invalid')));
  const planner=f.c.q("select a,proof from attempts where j=? and p='planner'",run.id);
  const evidence=JSON.parse(planner.proof);
  delete evidence.inspectionCalibration;
  f.c.u('update attempts set proof=? where a=?',JSON.stringify(evidence),planner.a);
  assert.equal(f.s.view(run.id).acceptance.delivered,false);
});

function verifyDelivery(f,run,example){
  assert.equal(run.state,'completed',run.reason);
  const {record,state,delivered}=run.acceptance;
  assert.equal(state,'passed');
  assert.equal(delivered,true);
  assert.equal(run.acceptance.receiptState,'matched');
  assert.equal(run.goalProgress.state,'completed');
  assert.deepEqual(record.rows.map(row=>[row.id,row.pass]),example.checks.map(row=>[row.id,true]));
  assert.equal(record.approval,run.digest);
  assert.deepEqual(record.changes.map(c=>c.path),Object.keys(example.base).filter(k=>example.base[k]!==example.solution[k]).sort());
  const {proof,baseline,candidate}=JSON.parse(f.store.get(record.ref));
  assert.equal(checkedEvidence(proof).pass,true);
  assert.equal(proof.digest,record.evidenceDigest);
  assert.equal(baseline.digest,run.acceptance.baselineDigest);
  assert.equal(candidate.digest,record.candidateDigest);
  for(const file of candidate.files)assert.equal(f.store.get(file).toString(),example.solution[file.path]);
  assert.equal(f.c.inbox().length,1);
  assert.equal(f.c.inbox()[0].j,run.id);
  assert.equal(f.c.inbox()[0].kind,'goal-delivery');
  assert.equal(f.c.inbox()[0].digest,record.digest);
  assert.equal(f.s.parallelStatus().used,0);
}

test('a busy COMMIT for a worker response still yields one verified delivery without replay',async t=>{
  const example=cases.find(c=>c.id==='B02'),model=scripted(example);
  let reader,busy=0;
  const f=fixture(t,example,{promptStyle:'scoped-v1',backend:{run:async()=>reply()},
    async invoke(input,ctx){
      const result=await model.invoke(input,ctx);
      ctx.onUsage({model:'mock',inputTokens:3,outputTokens:1});
      if(model.calls.length===3){
        reader=new DatabaseSync(path.join(f.root,'state.sqlite'),{readOnly:true});
        reader.exec('BEGIN; SELECT proof FROM attempts');
      }
      return result;
    }});
  const exec=f.c.db.exec.bind(f.c.db);
  f.c.db.exec=sql=>{
    try{return exec(sql)}
    catch(error){
      if(sql==='COMMIT'&&error.errcode===5&&reader?.isTransaction){
        busy++;
        reader.exec('ROLLBACK');
      }
      throw error;
    }
  };
  try{
    const id=await start(f),run=await finish(f,id);
    assert.equal(busy,1);
    verifyDelivery(f,run,example);
    assert.equal(model.calls.length,7);
    assert.equal(run.spending.calls,7);
    assert.equal(run.spending.responses,7);
    assert.equal(run.spending.inputTokens,21);
    assert.equal(run.spending.outputTokens,7);
    assert.equal(run.spending.unresolved,0);
    f.s.recoverInterrupted();
    await assert.rejects(f.s.approve(id,{digest:run.digest}));
    assert.equal(model.calls.length,7);
    assert.equal(f.c.inbox().length,1);
  }finally{reader?.close()}
});

test('scoped prompts pin the selection and carry only the instructions needed at each stage',async t=>{
  const example=cases[0],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()},promptStyle:'scoped-v1'});
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  assert.equal(run.acceptance.promptStyle,'scoped-v1');
  for(const prompt of model.calls){
    for(const check of example.checks)assert.ok(prompt.includes(check.id),check.id);
    for(const name of Object.keys(example.base))assert.ok(prompt.includes(name),name);
    assert.ok(prompt.includes('シェル'));
    assert.doesNotMatch(prompt,/ignore-temp|purge-trash|"action":"list"|"action":"mkdir"/);
  }
  const [planner,instructor,worker]=model.calls;
  assert.equal(planner.split(JSON.stringify(example.request)).length,2);
  assert.doesNotMatch(instructor,/goal-review|goal-plan/);
  assert.ok(worker.includes('指定されたファイルだけを修正'));
  assert.doesNotMatch(worker,/goal-review|goal-plan/);
  const reviewer=model.calls.find(x=>x.includes('goal-review'));
  assert.match(reviewer,/実装しました/);
  assert.doesNotMatch(reviewer,/指定されたファイルだけを修正|"action":"write"/);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,promptStyle:'scoped-v1'}));
});

test('scoped repair keeps the last failed condition and never forwards private test output',async t=>{
  const example=cases[7],model=scripted(example,['wrong','solution']);
  let count=0;
  const f=fixture(t,example,{...model,promptStyle:'scoped-v1',backend:{run:async()=>++count===1?reply('private-diagnostic'):reply()}});
  const run=await finish(f,await start(f));
  verifyDelivery(f,run,example);
  const second=model.calls.filter(x=>x.startsWith('担当: 実装指示'))[1];
  assert.match(second,/mixed-newlines/);
  assert.match(second,/標準出力/);
  assert.doesNotMatch(second,/private-diagnostic/);
  assert.equal(run.goalProgress.iteration,2);
});

test('B01: real desk API, reviewed candidate, independent verifier and single Inbox delivery',async t=>{
  const example=cases[0],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  await assert.rejects(f.s.approve(id,{digest:run.digest}));
  assert.equal(f.c.inbox().length,1);
});

async function exercisePromptStyle(t,example,promptStyle){
  const model=scripted(example);
  const f=fixture(t,example,{...model,git:true,promptStyle});
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  const record=run.acceptance.record;
  const inputBytes=model.calls.reduce((sum,prompt)=>sum+Buffer.byteLength(prompt),0);
  return {id:example.id,checks:record.rows.length,rounds:record.iteration,calls:model.calls.length,
    commit:f.commit,base:record.baselineDigest,candidate:record.candidateDigest,plan:record.planDigest,
    inputBytes,evidence:record.evidenceDigest,receipt:record.digest};
}

for(const example of cases)test(example.id+': four-stage GOAL with Docker checks in a fresh repository',
  {skip:!docker,timeout:180000},async t=>{
    const original=await exercisePromptStyle(t,example);
    t.diagnostic(JSON.stringify(original));
    if(process.env.LORD_COMPARE_GOAL_PROMPTS!=='1')return;
    const trial=await exercisePromptStyle(t,example,'scoped-v1');
    for(const key of ['commit','base','candidate','plan','checks','rounds','calls'])
      assert.equal(trial[key],original[key],key);
    assert.ok(trial.inputBytes<original.inputBytes);
    t.diagnostic(JSON.stringify({...trial,style:'scoped-v1'}));
  });

test('B01: independent rejection overrides an optimistic review, then only the repaired candidate is delivered',
  {skip:!docker,timeout:180000},async t=>{
    const example=cases[0],model=scripted(example,['wrong','solution']);
    const f=fixture(t,example,{...model,git:true});
    const id=await start(f),run=await finish(f,id);
    verifyDelivery(f,run,example);
    const first=JSON.parse(f.c.q("select a.proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='reviewer'",id).proof).goalAcceptance;
    assert.equal(first.pass,false);
    assert.equal(first.rows.find(row=>row.id==='cli-json-values').pass,false);
    assert.equal(first.rows.find(row=>row.id==='cli-regression-test').pass,false);
    assert.equal(first.rows.find(row=>row.id==='cli-default-output').pass,true);
    assert.notEqual(first.candidateDigest,run.acceptance.record.candidateDigest);
    assert.equal(run.goalProgress.iteration,2);
    assert.match(model.calls.filter(prompt=>prompt.startsWith('担当: 実装指示'))[1],/独立検査で条件を満たしません/);
  });

test('B08: feedback distinguishes a successful process with unexpected stdout and never relays the log',async t=>{
  const example=cases.find(x=>x.id==='B08'),model=scripted(example);
  let checks=0;
  const f=fixture(t,example,{...model,backend:{run:async()=>++checks===1?reply('PASS\nprivate-test-banner\n'):reply()}});
  const id=await start(f),run=await finish(f,id);
  const retry=model.calls.filter(x=>x.startsWith('担当: 実装指示'))[1];
  assert.ok(retry?.includes('標準出力')&&retry.includes('読み込み時'),'missing stdout diagnosis');
  assert.equal(model.calls.some(x=>x.includes('private-test-banner')),false);
  assert.equal(run.goalProgress.iteration,2);
  verifyDelivery(f,run,example);
});

test('B08: import-time tests fail the pinned Docker check until the side effect is removed',
  {skip:!docker,timeout:120000},async t=>{
    const example=cases.find(x=>x.id==='B08');
    const noisy={'lines.mjs':example.solution['lines.mjs']+"\nimport {test} from 'node:test'; test('import-side-effect',()=>{});\n"};
    const model=scripted({...example,noisy},['noisy','solution']);
    const f=fixture(t,example,{...model,git:true});
    const id=await start(f),run=await finish(f,id);
    verifyDelivery(f,run,example);
    assert.equal(run.goalProgress.iteration,2);
    assert.ok(model.calls.filter(x=>x.startsWith('担当: 実装指示'))[1]?.includes('標準出力'));
    const first=JSON.parse(f.c.q("select a.proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='reviewer'",id).proof).goalAcceptance;
    assert.equal(first.pass,false);
    assert.notEqual(first.candidateDigest,run.acceptance.record.candidateDigest);
  });

test('a mismatched reviewer digest cannot reuse the precheck for delivery',async t=>{
  const example=cases[1],model=scripted(example,['solution'],{badDigest:true});
  let runs=0;
  const f=fixture(t,example,{...model,backend:{run:async()=>{runs++;return reply();}}});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.match(run.reason,/証拠|観測記録/);
  assert.equal(runs,1);
  assert.equal(f.c.inbox().length,0);
});

test('scoped B01 repair: recheck all conditions and reject a regression outside the previous findings',
  {skip:!docker,timeout:180000},async t=>{
    const example=cases[0];
    const regression={...example.solution,'cli.mjs':example.solution['cli.mjs'].replace('exitCode = 2','exitCode = 3')};
    assert.notEqual(regression['cli.mjs'],example.solution['cli.mjs']);
    const model=scripted({...example,regression},['wrong','regression','solution']);
    const f=fixture(t,example,{...model,git:true,promptStyle:'scoped-v1'});
    const run=await finish(f,await start(f));
    verifyDelivery(f,run,example);
    assert.equal(run.goalProgress.iteration,3);
    assert.ok(run.goalProgress.calls<=32);
    const reviews=f.c.db.prepare("select proof from attempts where j=? and p='reviewer' order by rowid")
      .all(run.id).map(row=>JSON.parse(row.proof).goalAcceptance);
    assert.equal(new Set(reviews.map(r=>r.candidateDigest)).size,3);
    assert.ok(reviews.every(r=>r.planDigest===run.acceptance.planDigest&&r.rows.length===4&&r.approval===run.digest));
    assert.deepEqual(reviews.map(r=>r.rows.filter(row=>!row.pass).map(row=>row.id)),[
      ['cli-json-values','cli-regression-test'],['cli-invalid-status'],[]
    ]);
    const repairInputs=model.calls.filter(prompt=>prompt.startsWith('担当: 実装指示')).slice(1)
      .map(prompt=>JSON.parse(prompt.split('\n').at(-1)));
    assert.deepEqual(repairInputs.map(input=>input.unresolved.map(row=>row.id)),[
      ['cli-json-values','cli-regression-test'],['cli-invalid-status']
    ]);
    assert.ok(repairInputs.every(input=>input.checks.length===4));
    assert.equal(reviews.at(-1).digest,f.c.inbox()[0].digest);
  });

test('repair review is host-selected, disclosed only to reviewers and requires fresh approval',async t=>{
  const example=cases[1],f=fixture(t,example);
  const initial=f.s.view(f.s.prepare(f.project.id,f.body).id);
  assert.equal(initial.acceptance.repairReview,undefined);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,repairReview:'previous-v1'}));
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding};
  assert.throws(()=>benchmarkAcceptance({...config,repairReview:'other'}));
  const {policy}=benchmarkAcceptance({...config,repairReview:'previous-v1'});
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(initial.id,{digest:initial.digest}),/検収方法が変わりました/);
  const next=service.view(service.prepare(f.project.id,f.body).id);
  assert.equal(next.acceptance.repairReview,'previous-v1');
  assert.equal(initial.acceptance.planDigest,next.acceptance.planDigest);
  for(const stage of next.stages)assert.equal(stage.permission.shares.some(s=>s.includes('修正直前')),stage.role==='reviewer');
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

// Reviewer always says verified. Only the first inspection fails. Later
// candidates are identical except for the presence of the unauthorized edit.
const permitted="else if (args.length === 1 && args[0] === '--json') console.log(JSON.stringify({ message: 'hello', count: 1 }));";
const scopeRegistration={scopeId:'cli-json-values',wholeLines:[{path:'cli.mjs',before:permitted}],
  repairScope:{removeLeadingComments:[],appendedTestTitles:[]}};

// split-v1 is an explicit, host-registered comparison contract: the repair
// delta remains adjacent to the last inspection while the scope check keeps
// the first failing candidate as its origin.
const splitScopeRegistration={...scopeRegistration,referenceMode:'split-v1'};

test('split repair references require host registration and fresh approval',async t=>{
  const example=cases[0],f=fixture(t,example,{repairReview:'previous-v7',findingChecks:scopeRegistration});
  const legacy=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,
    repairReview:'previous-v7',findingChecks:splitScopeRegistration};
  const {policy}=benchmarkAcceptance(config);
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(legacy.id,{digest:legacy.digest}),/検収方法が変わりました/);
  const registered=service.view(service.prepare(f.project.id,f.body).id);
  assert.deepEqual(registered.acceptance.findingChecks,splitScopeRegistration);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,findingChecks:splitScopeRegistration}));
  for(const findingChecks of [
    {scopeId:scopeRegistration.scopeId,wholeLines:scopeRegistration.wholeLines,referenceMode:'split-v1'},
    {...splitScopeRegistration,referenceMode:'split-v2'}
  ])assert.throws(()=>benchmarkAcceptance({...config,findingChecks}),{code:'acceptance-boundary'});
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

for(const outcome of ['corrected','repeated','owner','third'])test('split repair references with a '+outcome+' decision',async t=>{
  const example=cases[0],packets=[],rechecks=[];
  const wrong={...example.solution,'cli.mjs':example.wrong['cli.mjs']};
  const middle={...wrong,'cli.mjs':example.solution['cli.mjs'].replace("message: 'hello world'","message: 'almost'")};
  const targets=outcome==='third'?['wrong','middle','solution']:['wrong','solution'];
  const model=scripted({...example,wrong,middle},targets);
  const objection={id:scopeRegistration.scopeId,status:'unmet',cause:'累積側の変更です。',basis:{change:'C1.1'}};
  const f=fixture(t,example,{repairReview:'previous-v7',findingChecks:splitScopeRegistration,
    backend:{run:async()=>model.calls.filter(text=>text.startsWith('担当: 実装指示')).length<targets.length?reply('FAIL\n'):reply()},
    invoke:async(input,ctx)=>{
      const field=name=>JSON.parse(input.split('\n').find(row=>row.startsWith(name+'='))?.slice(name.length+1)??'null');
      const packet=field('LORD_REVIEW_EVIDENCE'),state=field('LORD_REVIEW_STATE');
      if(packet)packets.push(packet);
      if(state?.recheck){
        ctx.onBeforeContact();ctx.onContact();rechecks.push(state.recheck);
        const evidence=Object.keys(example.solution).map(path=>({kind:'read',path,observed:true}));
        const criteria=example.checks.map(({id})=>outcome==='repeated'&&id===objection.id?objection:{id,status:'verified',evidence});
        return JSON.stringify({action:'goal-review',criteria});
      }
      const raw=await model.invoke(input,ctx);
      if(!packet?.comparison||outcome==='third')return raw;
      const review=JSON.parse(raw);if(review.action!=='goal-review')return raw;
      if(outcome==='owner')return JSON.stringify({...review,ownerDecision:{needed:true,reason:'所有者の判断が必要'}});
      return JSON.stringify({...review,criteria:review.criteria.map(row=>row.id===objection.id?objection:row)});
    }});
  const run=await finish(f,await start(f));
  const repairs=f.c.db.prepare("select proof from attempts where j=? and p='reviewer' order by rowid").all(run.id)
    .map(row=>JSON.parse(row.proof).repairReview).filter(Boolean);
  assert.equal(repairs.length,targets.length-1,run.reason);
  const evidence=packets.filter(p=>p.comparison);
  assert(evidence.length);
  for(const packet of evidence){
    const c=packet.comparison;
    assert.equal(c.scheme,'split-v1');assert.equal(c.scopeId,scopeRegistration.scopeId);
    assert.equal(c.scopeIteration,1);assert.equal(c.scopeStatus,'clear');
    assert.equal(c.scopeOriginDigest,packets[0].candidateDigest);
    assert.equal(c.previousIteration,c.iteration-1);
    assert.equal(c.previousDigest,packet.repair.previousDigest);
    assert.deepEqual(c,repairs[c.iteration-2].comparison);
    assert.equal(packet.repair.files[0].hunks[0].ref,'R1.1');
    assert.equal(packet.files[0].hunks[0].ref,'C1.1');
  }
  if(outcome==='third'){
    assert.equal(run.goalProgress.iteration,3);
    assert.equal(repairs[1].comparison.scopeOriginDigest,repairs[0].previousDigest);
    assert.equal(repairs[1].previousDigest,repairs[0].candidateDigest);
    assert.notEqual(repairs[1].previousDigest,repairs[1].comparison.scopeOriginDigest);
  }
  if(outcome==='owner'||outcome==='third')assert.equal(rechecks.length,0);
  else{
    assert.equal(rechecks.length,1);assert.equal(rechecks[0].issues[0].ref,'C1.1');
    assert.deepEqual(repairs[0].deliveries.at(-1).recheck,rechecks[0]);
  }
  if(outcome==='repeated'||outcome==='owner'){
    assert.equal(run.state,'held',run.reason);assert.equal(f.c.inbox().length,0);
    if(outcome==='owner')assert.deepEqual(run.hold,{role:'reviewer',code:'owner'});
  }else verifyDelivery(f,run,example);
});

for(const scenario of ['allowed','extra line','deletion','restored']){
  test('repair scope and delivery with an all-verified reviewer: '+scenario,async t=>{
    const example=cases[0],file='cli.mjs',solution=example.solution;
    const wrong={...solution,[file]:example.wrong[file]};
    const outside={...solution,[file]:scenario==='deletion'?solution[file].replace('const args = process.argv.slice(2);\n',''):
      solution[file].replace("console.log('hello world');","console.log('other');")};
    const targets=scenario==='allowed'?['wrong','solution']:['wrong','outside'];
    if(scenario==='restored')targets.push('solution');
    const model=scripted({...example,wrong,outside},targets);
    const f=fixture(t,example,{...model,repairReview:'previous-v6',findingChecks:scopeRegistration,
      backend:{run:async()=>model.calls.filter(text=>text.startsWith('担当: 実装指示')).length===1?reply('FAIL\n'):reply()}});
    const run=await finish(f,await start(f));
    const rows=f.c.db.prepare("select proof from attempts where j=? and p='reviewer' and state='verified' order by rowid").all(run.id)
      .map(row=>JSON.parse(row.proof));
    assert(rows.length>=targets.length,run.reason);
    assert(!rows[0].repairReview);
    for(const [index,row] of rows.entries()){
      if(!index)continue;
      assert.equal(row.goalAcceptance.pass,true);
      const receipt=row.repairReview;
      assert(receipt.complete);
      assert.equal(receipt.scopeCheck.originDigest,rows[0].goalAcceptance.candidateDigest);
      assert.equal(receipt.previousDigest,rows[index-1].goalAcceptance.candidateDigest);
      const denied=scenario!=='allowed'&&(scenario!=='restored'||index===1);
      assert.equal(receipt.scopeCheck.status,denied?'violation':'clear');
      const {review}=JSON.parse(f.store.get(row.goalAcceptance.reviewRef));
      assert.equal(review.criteria.find(r=>r.id===scopeRegistration.scopeId).status,denied?'unmet':'verified');
    }
    const delivered=['allowed','restored'].includes(scenario);
    assert.equal(run.state,delivered?'completed':'held',run.reason);
    assert.equal(run.acceptance.delivered,delivered);
    assert.equal(f.c.inbox().length,Number(delivered));
  });
}

test('registering repair scope requires a new approval and omitting it keeps legacy repair behavior',async t=>{
  const example=cases[0],f=fixture(t,example,{repairReview:'previous-v6'});
  const legacy=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const findingChecks=structuredClone(scopeRegistration);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,repairReview:'previous-v6',findingChecks};
  const {policy}=benchmarkAcceptance(config);
  const changed=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(changed.approve(legacy.id,{digest:legacy.digest}),/検収方法が変わりました/);
  const scoped=changed.view(changed.prepare(f.project.id,f.body).id);
  assert.deepEqual(scoped.acceptance.findingChecks,findingChecks);
  assert.notEqual(scoped.acceptance.planDigest,legacy.acceptance.planDigest);
  for(const stage of scoped.stages)
    assert.equal(stage.permission.shares.some(s=>s.includes('登録済みの修正範囲')),stage.role==='reviewer');
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,findingChecks}));
  assert.equal(legacy.acceptance.findingChecks,undefined);assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

test('repair scope must be complete, unambiguous, and bound to the registered files',t=>{
  const example=cases[0],f=fixture(t,example),comment={path:'cli.mjs',firstLine:'/* old table'};
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,repairReview:'previous-v6'};
  const wrong=[
    null,{}, {removeLeadingComments:[]},
    {...scopeRegistration.repairScope,expected:'approved'},
    {...scopeRegistration.repairScope,removeLeadingComments:[comment,comment]},
    {...scopeRegistration.repairScope,removeLeadingComments:[{...comment,path:'outside.mjs'}]},
    {...scopeRegistration.repairScope,removeLeadingComments:[{...comment,firstLine:'/* table */ run();'}]},
    {...scopeRegistration.repairScope,appendedTestTitles:[{path:'cli.test.mjs',count:1}]}
  ];
  for(const repairScope of wrong)assert.throws(()=>benchmarkAcceptance({...config,
    findingChecks:{...scopeRegistration,repairScope}}),{code:'acceptance-boundary'});
});

// A block grant is host policy, never model input. Its anchors identify one
// immutable insertion point in the initially inspected candidate.
const blockSource='// movable repair note';
const blockAfter='const args = process.argv.slice(2);';
const blockBefore="if (args.length === 0) console.log('hello world');";
const blockMove={move:[blockSource]},blockInsert={insertLines:2};
const block={path:'cli.mjs',after:blockAfter,before:blockBefore,parts:[blockMove,blockInsert]};
const withBlocks=(...edits)=>({...scopeRegistration,repairScope:{...scopeRegistration.repairScope,blockEdits:edits}});

test('host-only block repair registration is approval-bound and rejects client configuration',async t=>{
  const example=cases[0],f=fixture(t,example,{repairReview:'previous-v7',findingChecks:scopeRegistration});
  const legacy=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const findingChecks=withBlocks(block);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,
    repairReview:'previous-v7',findingChecks};
  const {policy}=benchmarkAcceptance(config);
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(legacy.id,{digest:legacy.digest}),/検収方法が変わりました/);
  const registered=service.view(service.prepare(f.project.id,f.body).id);
  assert.deepEqual(registered.acceptance.findingChecks,findingChecks);
  assert.notEqual(registered.acceptance.planDigest,legacy.acceptance.planDigest);
  for(const stage of registered.stages)
    assert.equal(stage.permission.shares.some(s=>s.includes('移動元・移動先')),stage.role==='reviewer');
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,findingChecks}));
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

test('every registered block source, destination, order and insertion count requires fresh approval',async t=>{
  const example=cases[0],f=fixture(t,example,{repairReview:'previous-v7',findingChecks:withBlocks(block)});
  const original=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,repairReview:'previous-v7'};
  const variants=[
    {parts:[{move:['// different note']},blockInsert]},
    {after:null,before:'// future destination'},
    {parts:[blockMove,{insertLines:3}]},
    {parts:[blockInsert,blockMove]}
  ];
  const plans=[original.acceptance.planDigest];
  for(const change of variants){
    const {policy}=benchmarkAcceptance({...config,findingChecks:withBlocks({...block,...change})});
    const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
      undefined,undefined,new Map([[f.project.id,policy]]));
    await assert.rejects(service.approve(original.id,{digest:original.digest}),/検収方法が変わりました/);
    plans.push(service.view(service.prepare(f.project.id,f.body).id).acceptance.planDigest);
  }
  assert.equal(new Set(plans).size,variants.length+1);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

test('block repair scope rejects malformed, duplicate, unbounded, overlapping, and missing registrations',t=>{
  const example=cases[0],f=fixture(t,example);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,repairReview:'previous-v7'};
  const invalid=[
    withBlocks(),withBlocks(block,structuredClone(block)),withBlocks({...block,parts:[]}),
    withBlocks({...block,parts:[{move:blockSource}]}),withBlocks({...block,after:null,before:null}),
    ...[0,-1,1.5,129,'2'].map(insertLines=>withBlocks({...block,parts:[{insertLines}]})),
    ...[[],['\t'],['a\nb'],['bad\0text'],[null],new Array(129).fill('x')].map(move=>withBlocks({...block,parts:[{move}]})),
    ...[blockSource,blockAfter,blockBefore].map(before=>({...withBlocks(block),wholeLines:[{path:block.path,before}]})),
    withBlocks({...block,path:'missing.mjs'}),withBlocks({...block,extra:true}),
    withBlocks({...block,parts:[{move:[blockSource],insertLines:2}]}),
    withBlocks(block,{...block,after:null,before:'// another future boundary'})
  ];
  for(const [index,findingChecks] of invalid.entries())assert.throws(()=>benchmarkAcceptance({...config,findingChecks}),
    {code:'acceptance-boundary'},'invalid block registration '+index);
});

test('B01 block repair rejects a protected-line violation but persists a legitimate move and insertion',async t=>{
  const example=cases[0],file='cli.mjs';
  const wrong={...example.solution,[file]:example.wrong[file]+blockSource+'\n'};
  const moved=example.solution[file].replace(blockAfter+'\n',
    blockAfter+'\n'+blockSource+'\n// reviewed repair detail 1\n// reviewed repair detail 2\n');
  const violation={...wrong,[file]:moved.replace('else process.exitCode = 2;', 'else process.exitCode = 3;')};
  const repaired={...wrong,[file]:moved};
  const model=scripted({...example,wrong,violation,repaired},['wrong','violation','repaired']);
  const f=fixture(t,example,{...model,repairReview:'previous-v7',findingChecks:withBlocks(block),
    backend:{run:async()=>model.calls.filter(text=>text.startsWith('担当: 実装指示')).length===1?reply('FAIL\n'):reply()}});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.iteration,3);
  assert.equal(run.acceptance.delivered,true);
  assert.equal(f.c.inbox().length,1);
  const rows=f.c.db.prepare("select proof from attempts where j=? and p='reviewer' and state='verified' order by rowid").all(run.id)
    .map(row=>JSON.parse(row.proof));
  assert.equal(rows.length,3);
  const firstRepair=rows[1].repairReview.scopeCheck,secondRepair=rows[2].repairReview.scopeCheck;
  assert.equal(firstRepair.status,'violation');assert.equal(firstRepair.line,7);
  assert.equal(firstRepair.path,file);
  assert.equal(secondRepair.status,'clear');
  assert.equal(secondRepair.originDigest,rows[0].goalAcceptance.candidateDigest);
  assert.equal(rows.at(-1).goalAcceptance.digest,f.c.inbox()[0].digest);
});

for(const scenario of ['legacy','linked','stale','missing'])test('repair review ties the delta to the last verified inspection: '+scenario,async t=>{
  const example=cases[1],name='text.mjs';
  const middle={...example.wrong,[name]:example.wrong[name]+'// 中間版\n'};
  const model=scripted({...example,middle},['wrong','middle','solution']);
  let checks=0;
  const f=fixture(t,example,{...model,repairReview:scenario==='legacy'?undefined:'previous-v1',
    backend:{async run(){
      checks++;
      if(checks===3&&['stale','missing'].includes(scenario)){
        const [first,second]=f.c.db.prepare("select a,proof from attempts where p='reviewer' and state='verified' order by rowid").all();
        const proof=JSON.parse(second.proof);
        if(scenario==='stale')proof.goalAcceptance=JSON.parse(first.proof).goalAcceptance;
        else delete proof.goalAcceptance;
        f.c.u('update attempts set proof=? where a=?',JSON.stringify(proof),second.a);
      }
      return checks<3?reply('FAIL\n'):reply();
    }}});
  const run=await finish(f,await start(f));
  const byRound=new Map();
  for(const prompt of model.calls){
    const line=prompt.split('\n').find(l=>l.startsWith('LORD_REVIEW_EVIDENCE='));
    if(!line){assert(!prompt.includes('"previousDigest"'));continue;}
    assert(prompt.startsWith('担当: 独立レビュー'));
    const packet=JSON.parse(line.slice('LORD_REVIEW_EVIDENCE='.length));
    assert.equal(packet.files[0].beforeDigest,sha256(example.base[name]));
    if(packet.repair)assert.match(prompt,/修正直前/);
    byRound.set(packet.candidateDigest,packet.repair);
  }
  assert.equal(checks,3);
  if(scenario==='stale'||scenario==='missing'){
    assert.equal(run.state,'held',run.reason);assert.match(run.reason,/修正直前/);
    assert.equal(byRound.size,2);assert.equal(f.c.inbox().length,0);
    return;
  }
  assert.equal(run.state,'completed',run.reason);
  const rows=f.c.db.prepare("select proof from attempts where p='reviewer' order by rowid").all()
    .map(x=>JSON.parse(x.proof).goalAcceptance);
  assert.equal(rows.length,3);assert.equal(byRound.size,3);
  assert.equal(byRound.get(rows[0].candidateDigest),undefined);
  for(const i of [1,2]){
    const repair=byRound.get(rows[i].candidateDigest);
    if(scenario==='legacy'){assert.equal(repair,undefined);continue;}
    assert.equal(repair.previousDigest,rows[i-1].candidateDigest);
    assert.equal(repair.previousIteration,i);assert.equal(repair.status,'complete');
    const file=repair.files[0];
    const previous=(i===1?example.wrong:middle)[name],current=(i===1?middle:example.solution)[name];
    assert.equal(file.beforeDigest,sha256(previous));assert.equal(file.afterDigest,sha256(current));
    const bytes=Buffer.from(current);
    assert.equal(Buffer.concat([bytes.subarray(0,file.unchangedPrefixBytes),Buffer.from(file.beforeChanged),
      bytes.subarray(bytes.length-file.unchangedSuffixBytes)]).toString(),previous);
  }
  assert.equal(rows[2].digest,f.c.inbox()[0].digest);
});

test('three failed independent checks stop retries, keep last evidence and do not deliver',async t=>{
  const example=cases[1],model=scripted(example,['wrong']);
  let runs=0;
  const f=fixture(t,example,{...model,backend:{run:async()=>{runs++;return reply('FAIL\n');}}});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.equal(run.reason,'same-cause-three-times');
  assert.equal(run.acceptance.state,'failed');
  assert.equal(run.acceptance.record.iteration,3);
  assert.equal(run.goalProgress.criteria[0].status,'unmet');
  assert.equal(runs,3);
  assert.equal(f.c.inbox().length,0);
  await assert.rejects(f.s.approve(id,{digest:run.digest}));
});

test('the scoped pilot keeps the three-strike limit even when runner output changes',async t=>{
  const example=cases[7],model=scripted(example,['wrong']);
  let checks=0;
  const f=fixture(t,example,{...model,promptStyle:'scoped-v1',backend:{run:async()=>reply('untrusted-'+ ++checks)}});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'held');
  assert.equal(run.reason,'same-cause-three-times');
  assert.equal(checks,3);
  assert.equal(f.c.inbox().length,0);
  assert.ok(model.calls.every(prompt=>!prompt.includes('untrusted-')));
});

for(const action of ['revoke','interruption','change','lost-result']){
  test('no publication or automatic resend on '+action+' during verification',async t=>{
    const example=cases[1],model=scripted(example);
    let runs=0;
    const f=fixture(t,example,{...model,backend:{run:async()=>{
      runs++;
      const row=f.c.q("select id,approval from jobs where state='running'");
      if(action==='revoke')f.s.revoke(row.id,{digest:row.approval});
      if(action==='interruption')f.s.recoverInterrupted();
      if(action==='change')fs.appendFileSync(path.join(f.dir,'text.mjs'),'// later edit');
      if(action==='lost-result')return {...reply(),stop:{localClosed:false,external:'unknown'},container:{released:false}};
      return reply();
    }}});
    const id=await start(f),run=await finish(f,id);
    assert.equal(run.state,'held',run.reason);
    assert.equal(run.acceptance.delivered,false);
    assert.equal(f.c.inbox().length,0);
    assert.equal(runs,1);
    assert.equal(model.calls.some(prompt=>prompt.startsWith('担当: 独立レビュー')),false);
    if(action==='lost-result'){
      assert.equal(run.acceptance.state,'unconfirmed');
      assert.equal(f.s.parallelStatus().held,1);
    }
    await assert.rejects(f.s.approve(id,{digest:run.digest}));
    f.s.recoverInterrupted();
    assert.equal(f.s.view(id).state,'held');
    assert.equal(f.c.inbox().length,0);
  });
}

test('no delivery claim after evidence loss or an unrelated receipt',async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  const {review}=f.c.q('select review from orch_goal_runs where run=?',id);
  f.c.u("update orch_goal_runs set review=? where run=?",JSON.stringify({criteria:[]}),id);
  const read=async()=> (await api(f.s)('runs/'+id)).acceptance;
  const invalid=await read();
  assert.equal(invalid.delivered,false);
  assert.equal(invalid.receiptState,undefined);
  f.c.u("update orch_goal_runs set review=? where run=?",review,id);
  assert.equal((await read()).receiptState,'matched');
  // A receipt from a different workflow cannot establish delivery, even with the same digest.
  f.c.u("update inbox set kind='delivery' where j=?",id);
  const missing=await read();
  assert.equal(missing.state,'passed');
  assert.equal(missing.delivered,false);
  assert.equal(missing.receiptState,'missing');
  f.c.u("update inbox set kind='goal-delivery' where j=?",id);
  f.c.u("update inbox set digest=? where j=?",'f'.repeat(64),id);
  const mismatch=await read();
  assert.equal(mismatch.state,'passed');
  assert.equal(mismatch.delivered,false);
  assert.equal(mismatch.receiptState,'mismatch');
  assert.ok(!JSON.stringify(mismatch).includes('f'.repeat(64)));
  f.c.u("update inbox set digest=? where j=?",run.acceptance.record.digest,id);
  fs.rmSync(path.join(f.root,'objects',run.acceptance.record.ref.sha256));
  assert.equal(f.s.view(id).acceptance.state,'invalid');
  assert.equal(f.s.view(id).acceptance.delivered,false);
});

test('the normal host can reopen a verified delivery only with its matching owner registration',async t=>{
  const {loadOrchestrationFactory}=await import('./orchestration-connections.mjs');
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  const registration=path.join(f.root,'registration.mjs');
  const moduleUrl=new URL('./fixtures/p0-acceptance.mjs',import.meta.url).href;
  const config=JSON.stringify({id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding});
  fs.writeFileSync(registration,"import {benchmarkAcceptance} from '"+moduleUrl+"';\nexport const goalAcceptances=[benchmarkAcceptance("+config+").policy];");
  const previous=process.env.LORD_ORCHESTRATION_REGISTRATION;
  t.after(()=>{if(previous===undefined)delete process.env.LORD_ORCHESTRATION_REGISTRATION;else process.env.LORD_ORCHESTRATION_REGISTRATION=previous;});
  delete process.env.LORD_ORCHESTRATION_REGISTRATION;
  const noPolicy=(await loadOrchestrationFactory(f.root))(f.c);
  assert.equal(noPolicy.view(id).acceptance.delivered,false);
  process.env.LORD_ORCHESTRATION_REGISTRATION=registration;
  const reopened=(await loadOrchestrationFactory(f.root))(f.c);
  assert.equal(reopened.view(id).acceptance.delivered,true);
  assert.equal(f.c.inbox().length,1);
});

test('after approval, a third-party change is neither sent to the model nor published',async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const {id}=f.s.prepare(f.project.id,f.body);
  await f.s.approve(id,{digest:f.s.view(id).digest});
  fs.appendFileSync(path.join(f.dir,'text.mjs'),'// owner changed after approval');
  const run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.equal(model.calls.some(prompt=>prompt.includes('owner changed after approval')),false);
  assert.match(run.reason,/変更|基点/);
  assert.equal(f.c.inbox().length,0);
});

test('an unregistered file cannot be created or substituted as acceptance input',async t=>{
  const example=cases[1],model=scripted(example);
  let injected=false;
  const f=fixture(t,example,{backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    if(!injected&&prompt.startsWith('担当: 実装案・成果物の作成')){
      injected=true;
      return JSON.stringify({action:'write',path:'other.mjs',before:null,content:'not in scope'});
    }
    return model.invoke(prompt,ctx);
  }});
  const id=await start(f),run=await finish(f,id);
  assert.equal(injected,true);
  assert.equal(fs.existsSync(path.join(f.dir,'other.mjs')),false);
  assert.equal(run.fileOperations.some(op=>op.action==='created'),false);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,acceptance:{paths:['other.mjs']}}));
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,task:'another task'}));
});

test('an unrelated job cannot reuse a successful approval or stored verdict',async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const {id:other}=f.s.prepare(f.project.id,f.body);
  const id=await start(f),run=await finish(f,id);
  verifyDelivery(f,run,example);
  await assert.rejects(f.s.approve(other,{digest:run.digest}));
  assert.equal(f.s.view(other).acceptance.delivered,false);
  assert.equal(f.c.inbox().length,1);
});

test('losing the independent result and the file at the same time retains the execution slot',async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>{
    fs.appendFileSync(path.join(f.dir,'text.mjs'),'// owner edit during check');
    return {...reply(),stop:{localClosed:false,external:'unknown'},container:{released:false}};
  }}});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.equal(f.s.parallelStatus().held,1);
  assert.equal(f.c.inbox().length,0);
});

test('scoped corrections preserve every approved criterion and cannot ask for extra operations',async t=>{
  const example=cases[1],model=scripted(example);
  const corrections=[];
  let planReply,reviewReply;
  const f=fixture(t,example,{promptStyle:'scoped-v1',backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    if(prompt.startsWith('先ほどのゴール計画')){corrections.push(prompt);return planReply;}
    if(prompt.startsWith('先ほどの独立レビュー')){corrections.push(prompt);return reviewReply;}
    const raw=await model.invoke(prompt,ctx);
    if(prompt.startsWith('担当: 計画')){
      planReply=raw;
      return JSON.stringify({...JSON.parse(raw),criteria:[]});
    }
    if(raw.startsWith('{')&&JSON.parse(raw).action==='goal-review'){
      reviewReply=raw;
      const parsed=JSON.parse(raw);
      parsed.criteria[0].evidence=[];
      return JSON.stringify(parsed);
    }
    return raw;
  }});
  const run=await finish(f,await start(f));
  verifyDelivery(f,run,example);
  assert.equal(corrections.length,2);
  assert.doesNotMatch(corrections[0],/LORD_REVIEW_EVIDENCE=/);
  assert.match(corrections[1],/LORD_REVIEW_EVIDENCE=/);
  for(const prompt of corrections){
    assert.ok(prompt.includes('empty-input')&&prompt.includes('text.mjs'),'missing frozen context');
    assert.ok(prompt.includes('シェル')&&prompt.includes('禁止'),'missing action boundary');
    assert.doesNotMatch(prompt,/整理状況の確認|一覧・整理/);
  }
});

for(const promptStyle of [undefined,'scoped-v1'])test('registered reviewer sees checked candidate and diff before judging: '+(promptStyle??'standard'),async t=>{
  const example=cases[0],model=scripted(example);
  const events=[],packets=[];
  let reviewStarted=false;
  const f=fixture(t,example,{promptStyle,backend:{run:async()=>{
    events.push('check');
    const result=reply();
    result.output.stderr=Buffer.from('private diagnostic: do not forward');
    return result;
  }},invoke:async(prompt,ctx)=>{
    const isReviewer=prompt.startsWith('担当: 独立レビュー');
    if(isReviewer){
      events.push('review');
      reviewStarted=true;
      const line=prompt.split('\n').find(line=>line.startsWith('LORD_REVIEW_EVIDENCE='));
      if(line)packets.push(JSON.parse(line.slice('LORD_REVIEW_EVIDENCE='.length)));
    }
    const raw=await model.invoke(prompt,ctx);
    if(isReviewer&&raw.startsWith('{')&&JSON.parse(raw).action==='goal-review'&&!packets.length){
      const review=JSON.parse(raw);
      review.criteria[0]={id:review.criteria[0].id,status:'unverifiable',cause:'旧版との差分と独立検査結果が必要'};
      return JSON.stringify(review);
    }
    return raw;
  }});
  const id=await start(f),run=await finish(f,id);
  assert.ok(reviewStarted);
  assert.equal(run.state,'completed',run.reason);
  verifyDelivery(f,run,example);
  assert.deepEqual(events.slice(0,5),['check','check','check','check','review']);
  assert.equal(events.filter(x=>x==='check').length,4);
  assert.ok(packets.length>=3);
  const {record}=run.acceptance;
  assert.ok(packets.every(p=>p.candidateDigest===record.candidateDigest&&p.baselineDigest===record.baselineDigest));
  assert.deepEqual(packets[0].checks.map(x=>[x.id,x.status]),example.checks.map(x=>[x.id,'passed']));
  assert.deepEqual(packets[0].files.map(f=>f.path).sort(),Object.keys(example.base).sort());
  assert.ok(model.calls.every(p=>!p.includes('private diagnostic: do not forward')));
  assert.ok(model.calls.filter(p=>!p.startsWith('担当: 独立レビュー')).every(p=>!p.includes('LORD_REVIEW_EVIDENCE=')));
  assert.equal(record.version,2);
  assert.equal(JSON.parse(f.store.get(record.ref)).proof.reviewDigest,null);
  assert.ok(record.reviewDigest);
  for(const stage of run.stages){
    assert.equal(stage.permission.shares.some(s=>s.includes('独立検査の要約')),stage.role==='reviewer');
  }
});

for(const verdict of ['owner','unverifiable','unmet'])test('a passing machine check cannot replace '+verdict+' review',async t=>{
  const example=cases[1],model=scripted(example);
  let runs=0;
  const f=fixture(t,example,{backend:{run:async()=>{runs++;return reply();}},invoke:async(prompt,ctx)=>{
    const raw=await model.invoke(prompt,ctx);
    if(!raw.startsWith('{')||JSON.parse(raw).action!=='goal-review')return raw;
    const review=JSON.parse(raw);
    if(verdict==='owner')review.ownerDecision={needed:true,reason:'対象の最終判断が必要'};
    else review.criteria[0]={id:example.checks[0].id,status:verdict,cause:'要確認'};
    return JSON.stringify(review);
  }});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');
  assert.equal(run.acceptance.delivered,false);
  assert.equal(run.acceptance.state,'checked');
  assert.equal(f.c.inbox().length,0);
  assert.equal(runs,verdict==='unmet'?3:1);
  assert.equal(run.reason,verdict==='owner'?'対象の最終判断が必要':verdict==='unmet'?'same-cause-three-times':'owner-decision-needed');
  assert.deepEqual(run.hold,{role:'reviewer',code:verdict==='owner'?'owner':run.reason});
  assert.deepEqual(f.s.listPage({offset:0,query:''}).runs[0].hold,run.hold);
});

test('a failing check never drops an explicit owner decision',async t=>{
  const example=cases[1],model=scripted(example,['wrong']);
  const f=fixture(t,example,{backend:{run:async()=>reply('unexpected')},invoke:async(prompt,ctx)=>{
    const raw=await model.invoke(prompt,ctx);
    if(!raw.startsWith('{')||JSON.parse(raw).action!=='goal-review')return raw;
    return JSON.stringify({...JSON.parse(raw),ownerDecision:{needed:true,reason:'承認者の確認が必要'}});
  }});
  const id=await start(f),run=await finish(f,id);
  assert.equal(run.state,'held');assert.equal(run.reason,'承認者の確認が必要');
  assert.equal(run.acceptance.state,'failed');
  assert.equal(run.goalProgress.iteration,1);
  assert.equal(f.c.inbox().length,0);
});

for(const fault of ['changed file','substituted precheck','incomplete reads','revocation']){
  test('review cannot deliver after '+fault,async t=>{
    const example=cases[0],model=scripted(example);
    let runs=0;
    const f=fixture(t,example,{backend:{run:async()=>{runs++;return reply();}},invoke:async(prompt,ctx)=>{
      const raw=await model.invoke(prompt,ctx);
      if(!raw.startsWith('{')||JSON.parse(raw).action!=='goal-review')return raw;
      const row=f.c.q("select a,proof,j from attempts where p='reviewer' and state='sending'");
      const proof=JSON.parse(row.proof);
      assert.equal(proof.goalAcceptance.reviewDigest,null);
      assert.equal(f.s.view(row.j).acceptance.state,'checked');
      assert.equal(f.c.inbox().length,0);
      if(fault==='changed file')fs.appendFileSync(path.join(f.dir,'cli.mjs'),'// after final read');
      if(fault==='substituted precheck'){
        proof.goalAcceptance.iteration=19;
        f.c.u('update attempts set proof=? where a=?',JSON.stringify(proof),row.a);
      }
      if(fault==='incomplete reads'){
        const data=JSON.parse(raw);
        for(const criterion of data.criteria)criterion.evidence=criterion.evidence.slice(0,1);
        return JSON.stringify(data);
      }
      if(fault==='revocation')f.s.revoke(row.j,{digest:proof.goalAcceptance.approval});
      return raw;
    }});
    const run=await finish(f,await start(f));
    assert.equal(run.state,'held');
    assert.equal(run.acceptance.delivered,false);
    assert.equal(f.c.inbox().length,0);
    assert.equal(runs,example.checks.length);
    assert.match(run.reason,{'changed file':/変更/,'substituted precheck':/検査記録/,'incomplete reads':/読み取り証拠/,'revocation':/取り消/}[fault]);
  });
}

test('the linked review is required for a v2 receipt and historical v1 evidence stays readable',async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{...model,backend:{run:async()=>reply()}});
  const run=await finish(f,await start(f));
  verifyDelivery(f,run,example);
  const {record,receiptState,...policy}=run.acceptance;
  assert.equal(receiptState,'matched');
  const review=JSON.parse(f.c.q('select review from orch_goal_runs where run=?',run.id).review);
  const {policy:acceptance}=benchmarkAcceptance({id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding});
  const {reviewRef,digest,...body}=record;
  const linked=JSON.parse(f.store.get(reviewRef));
  assert.deepEqual(linked.review,review);
  const tampered={...body,reviewRef,iteration:77};
  assert.equal(acceptance.intact({...tampered,digest:canonicalDigest(tampered)}),false);
  const {proof,baseline,candidate}=JSON.parse(f.store.get(record.ref));
  const {digest:oldDigest,...originalProof}=proof;
  originalProof.reviewDigest=record.reviewDigest;
  const legacyProof={...originalProof,digest:canonicalDigest(originalProof)};
  const bytes=Buffer.from(JSON.stringify({proof:legacyProof,baseline,candidate}));
  const legacy={...body,version:1,evidenceDigest:legacyProof.digest,ref:{sha256:f.store.put(bytes),size:bytes.length}};
  const legacyDigest=canonicalDigest(legacy);
  const view=acceptanceView({policy:{...policy,version:1},record:{...legacy,digest:legacyDigest},review,
    acceptance,completed:true,approval:run.digest,inboxDigest:legacyDigest});
  assert.equal(view.delivered,true);
  assert.equal(view.receiptState,'matched');
  const checked=acceptanceView({policy:{...policy,version:1},record:{...legacy,digest:legacyDigest},review,
    acceptance,completed:false,approval:run.digest,inboxDigest:legacyDigest});
  assert.equal(checked.state,'checked');
  assert.equal(checked.delivered,false);
  assert.equal(checked.receiptState,undefined);
  assert.throws(()=>acceptance.begin({acceptance:{...policy,version:1}}),/承認/);
  fs.rmSync(path.join(f.root,'objects',reviewRef.sha256));
  const evidenceLost=f.s.view(run.id).acceptance;
  assert.equal(evidenceLost.state,'invalid');
  assert.equal(evidenceLost.delivered,false);
  assert.equal(evidenceLost.receiptState,undefined);
});

for(const promptStyle of [undefined,'scoped-v1'])test('diff-v1 reaches the same reviewed bytes and one receipt: '+(promptStyle??'standard'),async t=>{
  const example=cases[1],model=scripted(example);
  const f=fixture(t,example,{promptStyle,editMode:'diff-v1',backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    const raw=await model.invoke(prompt,ctx);
    if(!raw.startsWith('{')||JSON.parse(raw).action!=='write')return raw;
    const {action,path,before}=JSON.parse(raw);
    return JSON.stringify({action,path,before,edits:[{old:'value.trim()',new:"value.trim() || '(empty)'"}]});
  }});
  const run=await finish(f,await start(f));
  assert.equal(run.acceptance.editMode,'diff-v1');
  verifyDelivery(f,run,example);
  const writes=run.fileOperations.filter(x=>x.action==='write-requested');
  assert.equal(writes.length,1);
  assert.equal(writes[0].editMode,'diff-v1');
  assert.equal(writes[0].editCount,1);
  assert.equal(writes[0].before,sha256(example.base['text.mjs']));
  assert.ok(model.calls.filter(p=>p.startsWith('担当: 実装案')).every(p=>p.includes('"edits"')&&!p.includes('変更後の全文')));
  assert.ok(model.calls.filter(p=>p.startsWith('担当: 独立レビュー')).every(p=>!p.includes('"edits"')));
});

test('the host pins diff-v1 in the approval and rejects a client mode override',async t=>{
  const example=cases[1],f=fixture(t,example,{promptStyle:'scoped-v1'});
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const options={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,promptStyle:'scoped-v1'};
  assert.throws(()=>benchmarkAcceptance({...options,editMode:'bad-mode'}));
  const {policy}=benchmarkAcceptance({...options,editMode:'diff-v1'});
  const other=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(other.approve(draft.id,{digest:draft.digest}),/検収方法が変わりました/);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,editMode:'diff-v1'}));
  const updated=other.view(other.prepare(f.project.id,f.body).id);
  assert.equal(draft.acceptance.editMode,undefined);
  assert.equal(updated.acceptance.editMode,'diff-v1');
  assert.equal(updated.acceptance.planDigest,draft.acceptance.planDigest);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
});

test('a diff cannot name an unapproved file or overwrite a late external change',async t=>{
  const example=cases[1],model=scripted(example);
  let attempted=false,inject=true;
  const f=fixture(t,example,{promptStyle:'scoped-v1',editMode:'diff-v1',backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    if(inject&&prompt.startsWith('担当: 実装案')){
      inject=false;
      return JSON.stringify({action:'read',path:'private.mjs',offset:0});
    }
    const raw=await model.invoke(prompt,ctx);
    if(!raw.startsWith('{')||JSON.parse(raw).action!=='write')return raw;
    attempted=true;
    fs.writeFileSync(path.join(f.dir,'text.mjs'),'outside edit');
    return JSON.stringify({action:'write',path:'text.mjs',before:sha256(example.base['text.mjs']),edits:[{append:'!'}]});
  }});
  fs.writeFileSync(path.join(f.dir,'private.mjs'),'not approved');
  const run=await finish(f,await start(f));
  assert.ok(attempted);
  assert.equal(run.state,'held');
  assert.equal(f.c.inbox().length,0);
  assert.equal(fs.readFileSync(path.join(f.dir,'text.mjs'),'utf8'),'outside edit');
  assert.equal(fs.readFileSync(path.join(f.dir,'private.mjs'),'utf8'),'not approved');
  assert.ok(model.calls.every(p=>!p.includes('not approved')&&!p.includes('outside edit')));
  assert.ok(run.fileOperations.every(op=>op.action!=='updated'&&op.path!=='private.mjs'));
});

const focusedOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'focused-v1'};

// R32 reproduced a successful Inbox delivery with an omitted repair and a
// reviewer who approved everything. Exercise both kinds of evidence handoff.
for(const scenario of ['blind','partial','pages','correction','correction-pages','visible-unmet','normal','normal-pages','no-contact','stale-page']){
  test('repair disclosure blocks ungrounded approval: '+scenario,async t=>{
    const example=cases[1],file='text.mjs';
    const v=[example.base[file],example.wrong[file]+'/*'+'x'.repeat(55000)+'*/',example.solution[file]];
    const compact=!scenario.startsWith('normal'),inputs=[],pages=[];
    const fill=scenario.endsWith('pages');
    let round=0,step=0,checks=0;
    const f=fixture(t,example,{...(compact?focusedOptions:{}),repairReview:'previous-v1',
      backend:{run:async()=>++checks===1?reply('FAIL\n'):reply()},invoke:async(input,ctx)=>{
        const page=input.split('\n').find(l=>l.startsWith('LORD_REPAIR_PAGE='));
        ctx.onBeforeContact();if(!page||scenario!=='no-contact')ctx.onContact();
        inputs.push(input);
        if(input.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',
          criteria:example.checks.map(c=>({id:c.id,description:c.description,evidence:'read',requiredOperations:['read']})),
          capabilities:['read','write'],ownerDecision:{needed:false}});
        if(input.startsWith('担当: 実装指示')){round++;step=0;return '修正';}
        if(input.startsWith('担当: 実装案')){
          if(round>2)return JSON.stringify({action:'done',output:'再確認'});
          if(!compact&&!step){
            const last=JSON.parse(input.split('\n').at(-1)).at(-1);
            if(!last||last.result?.next!==null)return JSON.stringify({action:'read',path:file,offset:last?.result?.next??0});
          }
          if(step++===0)return JSON.stringify({action:'write',path:file,before:sha256(v[round-1]),
            ...(compact?{edits:[{old:v[round-1],new:v[round]}]}:{content:v[round]})});
          return JSON.stringify({action:'done',output:'修正しました。'});
        }
        if(!compact&&!page){
          const last=JSON.parse(input.split('\n').at(-1)).at(-1);
          if(!last||last.result?.next!==null)return JSON.stringify({action:'read',path:file,offset:last?.result?.next??0});
        }
        if(round===2&&page){
          const part=JSON.parse(page.slice('LORD_REPAIR_PAGE='.length));
          pages.push(part);
          if(scenario==='stale-page')fs.appendFileSync(path.join(f.dir,file),'// after approval');
          if(!part.last&&scenario!=='partial')return JSON.stringify({action:'read-repair'});
        }else if(round===2&&(['partial','pages','normal-pages','no-contact','stale-page'].includes(scenario)||
          scenario==='correction-pages'&&input.startsWith('先ほどの独立レビュー')))return JSON.stringify({action:'read-repair'});
        const bad=round===2&&scenario.startsWith('correction')&&!page&&!input.startsWith('先ほどの独立レビュー');
        const criteria=example.checks.map(({id})=>({id,status:'verified',evidence:bad?[]:[{kind:'read',path:file,observed:true}]}));
        if(round===2&&scenario==='visible-unmet')criteria[0]={id:criteria[0].id,status:'unmet',cause:'見えている違反'};
        if(round===3)criteria[0]={id:criteria[0].id,status:'unverifiable',cause:'試験終了'};
        return JSON.stringify({action:'goal-review',criteria});
      }});
    if(scenario==='no-contact')f.adapter.runtimeSerialized=true;
    const id=await start(f),run=await finish(f,id);
    assert.ok(inputs.some(s=>s.includes('"status":"truncated"')),run.reason);
    assert(inputs.every(s=>Buffer.byteLength(s)<=196608));
    if(scenario==='visible-unmet'){
      const summaries=f.c.db.prepare("select proof from attempts where j=? and p='reviewer' order by rowid").all(id);
      const rec=JSON.parse(summaries[1].proof).goalAcceptance;
      const {review}=JSON.parse(f.store.get(rec.reviewRef));
      assert.equal(review.criteria[0].status,'unmet');assert.equal(review.criteria[0].cause,'見えている違反');
      assert.equal(f.c.inbox().length,0);return;
    }
    if(scenario.startsWith('correction'))assert(inputs.some(t=>t.startsWith('先ほどの独立レビュー')));
    const saved=f.c.q("select a,proof from attempts where j=? and p='reviewer' order by rowid desc limit 1",id);
    const proof=JSON.parse(saved.proof);
    if(fill){
      assert.equal(run.state,'completed',run.reason);assert.equal(f.c.inbox().length,1);
      assert(pages.length>=2);assert.equal(pages.at(-1).last,true);
      assert(pages.every(p=>p.path===file&&p.beforeDigest===sha256(v[1])&&p.afterDigest===sha256(v[2])));
      assert.equal(run.acceptance.delivered,true);
      assert.equal(proof.repairReview.complete,true);
      assert.equal(proof.repairReview.deliveries.filter(t=>t.form==='page').length,pages.length);
      assert.equal(proof.repairReview.deliveries.length,proof.dispatches.length);
      const {repair}=JSON.parse(f.store.get(proof.goalAcceptance.reviewRef));
      assert.deepEqual(repair,proof.repairReview);
      assert.equal(canonicalDigest(repair),proof.goalAcceptance.repairDigest);
      assert.equal(proof.fileOperations.filter(o=>o.action==='read'&&o.complete).length,1);
      if(!scenario.startsWith('correction')){
        const current=inputs.find(t=>t.includes('LORD_REPAIR_PAGE='));
        assert(JSON.parse(current.split('\n').at(-1)).some(e=>e.result?.content===v[2]));
      }
      delete proof.repairReview;
      f.c.u('update attempts set proof=? where a=?',JSON.stringify(proof),saved.a);
      assert.equal(f.s.view(id).acceptance.delivered,false);
    }else{
      assert.equal(run.state,'held',run.reason);assert.equal(run.acceptance.delivered,false);
      assert.equal(f.c.inbox().length,0);
      if(scenario==='partial'){assert.equal(pages.length,1);assert.equal(pages[0].last,false);}
      if(scenario==='no-contact'||scenario==='stale-page')assert.equal(pages.length,1);
      else{
        assert.deepEqual(proof.repairReview.missing,[file]);
        assert.equal(proof.repairReview.complete,false);
        assert.equal(run.goalProgress.criteria[0].status,'unverifiable');
        assert.match(run.goalProgress.criteria[0].cause,/修正直前/);
      }
    }
  });
}

const windowedOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-v1'};
const windowedPairsOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-pairs-v1'};
const windowedPairsBothOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-pairs-both-v1'};
const excerptOptions={...windowedPairsBothOptions,contextMode:'windowed-excerpts-v1'};
const reuseOptions={...windowedPairsBothOptions,contextMode:'windowed-reuse-v1'};
const batchOptions={...windowedPairsBothOptions,contextMode:'windowed-batch-v1'};
const splitBatchOptions={...windowedPairsBothOptions,contextMode:'windowed-batch-split-v1'};
const readback='all-after-write-v1';
const progressBatchOptions={...splitBatchOptions,contextMode:'windowed-batch-progress-v1',finalReadPolicy:readback};
const editProgressOptions={...progressBatchOptions,contextMode:'windowed-edit-progress-v1'};


const reviewScenarios=['immediate','progress','interrupted','reread','complete','malformed','owner','corrected','correction-unmet'];
const evidenceScenarios=['early','full','owner','accept','unproven','unknown','correction','unproven-correction'];
for(const [mode,scenario] of [
  ...reviewScenarios.map(name=>['previous-v2',name]),
  ...['previous-v3','previous-v4','previous-v5','previous-v6','previous-v7'].flatMap(mode=>evidenceScenarios.map(name=>[mode,'v3-'+name]))
]){
  const concise=['previous-v4','previous-v5','previous-v6','previous-v7'].includes(mode);
  const scenarioLabel=scenario.replace('v3-',mode.slice('previous-'.length)+'-');
  test('review continuity on a truncated repair: '+scenarioLabel,async t=>{
    const example=cases[1],file='text.mjs';
    const v=[example.base[file],example.wrong[file]+'/*unique start\n'+'x'.repeat(55000)+'\nend*/',example.solution[file]];
    const sent=[],pageInputs=[];
    let round=0,step=0,checks=0;
    const grounded=mode!=='previous-v2';
    const realId=['previous-v6','previous-v7'].includes(mode)&&scenario==='v3-accept';
    const f=fixture(t,example,{...focusedOptions,repairReview:mode,connectionId:realId?'codex':'fixture',
      backend:{run:async()=>++checks===1?reply('FAIL\n'):reply()},invoke:async(input,ctx)=>{
        const repaired=round>1&&(input.startsWith('担当: 独立レビュー')||input.includes('LORD_REPAIR_PAGE='));
        if(realId)assert.equal(ctx.independentReview===true,repaired);
        else assert.equal(ctx.independentReview,undefined);
        ctx.onBeforeContact();ctx.onContact();
        const field=k=>JSON.parse(input.split('\n').find(s=>s.startsWith(k+'='))?.slice(k.length+1)??'null');
        if(input.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',
          criteria:example.checks.map(c=>({id:c.id,description:c.description,evidence:'read',requiredOperations:['read']})),
          capabilities:['read','write'],ownerDecision:{needed:false}});
        if(input.startsWith('担当: 実装指示')){assert(!field('LORD_REVIEW_STATE'));round++;step=0;return '修正';}
        if(input.startsWith('担当: 実装案')){
          assert(!field('LORD_REVIEW_STATE'));
          if(round>2)return JSON.stringify({action:'done',output:'再確認'});
          if(step++===0)return JSON.stringify({action:'write',path:file,before:sha256(v[round-1]),
            edits:[{old:v[round-1],new:v[round]}]});
          return JSON.stringify({action:'done',output:'修正しました'});
        }
        const evidence=[{kind:'read',path:file,observed:true}],id=example.checks[0].id;
        const reply={action:'goal-review',criteria:[{id,status:'verified',evidence}]};
        if(round===1)return JSON.stringify(reply);
        if(round===3)return JSON.stringify({action:'goal-review',criteria:[{id,status:'unverifiable',cause:'試験終了'}]});
        const page=field('LORD_REPAIR_PAGE'),state=field('LORD_REVIEW_STATE');
        sent.push(input);
        if(page)pageInputs.push(input);
        if(scenario==='owner')return JSON.stringify({...reply,ownerDecision:{needed:true,reason:'承認が必要'}});
        if(scenario==='malformed')return JSON.stringify({action:'read-repair',progress:[{id:'unknown',status:'unmet',cause:'bogus'}]});
        if(scenario==='correction-unmet'&&input.startsWith('先ほどの独立レビュー'))
          return JSON.stringify({action:'review-unmet',id,cause:'訂正で確認した違反'});
        if(scenario==='immediate')return JSON.stringify({action:'review-unmet',id,cause:'既に見える違反'});
        if(concise){
          if(sent.length===1){
            assert.match(input,/read-repair/);
            return JSON.stringify({action:'read-repair'});
          }
          assert.deepEqual(state.progress,[]);
          assert(!state.testEvidence); // This single-file fixture has no registered quality group.
        }else if(sent.length===1)return JSON.stringify({action:'read-repair',progress:[{id,status:'pending',note:'first pass'}]});
        if(scenario==='progress')return JSON.stringify({action:'read-repair',progress:[{id,status:'unmet',cause:'先に判明した違反'}]});
        if(scenario==='interrupted')return JSON.stringify(reply);
        if(scenario==='reread'&&sent.length===2)return JSON.stringify({action:'read',path:file,offset:0,progress:[{id,status:'pending',note:'retain this'}]});
        if(!page&&scenario==='reread'&&sent.length===3)return JSON.stringify({action:'read-repair'});
        if(page&&!page.last)return JSON.stringify({action:'read-repair'});
        if(grounded){
          assert.match(input,/basis/);
          assert(state.brief.files[0].complete);
          const change=state.brief.changes[0].hunks[0].ref;
          const claim={id,status:'unmet',cause:'変更範囲の違反',basis:{change}};
          if(scenario.endsWith('correction')&&!input.startsWith('先ほどの独立レビュー')){
            reply.criteria[0].evidence=[];return JSON.stringify(reply);
          }
          if(scenario==='v3-owner')return JSON.stringify({...reply,ownerDecision:{needed:true,reason:'承認が必要'}});
          if(scenario==='v3-full'||scenario==='v3-unproven'){
            if(scenario==='v3-unproven')claim.basis.change='C999.9';
            return JSON.stringify({...reply,criteria:[claim]});
          }
          if(scenario==='v3-unknown'||scenario==='v3-unproven-correction')
            return JSON.stringify({action:'review-unmet',id,cause:'不一致か確認できない'});
          if(scenario==='v3-early'||scenario==='v3-correction')
            return JSON.stringify({action:'review-unmet',id,basis:claim.basis,cause:claim.cause});
        }
        if(['corrected','correction-unmet'].includes(scenario)&&!input.startsWith('先ほどの独立レビュー'))reply.criteria[0].evidence=[];
        return JSON.stringify(reply);
      }});
    const id=await start(f),run=await finish(f,id);
    assert.match(sent[0],/review-unmet/);
    assert(sent.every(s=>Buffer.byteLength(s)<=196608));
    assert.deepEqual(f.s.view(id).acceptance.delivered,run.acceptance.delivered);
    const second=f.c.q("select a.proof from orch_goal_iterations i join attempts a on a.a=i.attempt where i.run=? and i.iteration=1 and role='reviewer'",id);
    if(grounded){
      const proof=JSON.parse(second.proof);
      assert(proof.repairReview.complete);
      assert.equal(proof.repairReview.deliveries.length,scenario.endsWith('correction')?4:3);
      const {review}=JSON.parse(f.store.get(proof.goalAcceptance.reviewRef));
      assert.equal(f.c.inbox().length,scenario==='v3-accept'?1:0);
      if(['v3-early','v3-full','v3-correction'].includes(scenario)){
        assert.equal(round,3);assert.equal(review.criteria[0].status,'unmet');
        assert.equal(review.criteria[0].basis.change,'C1.1');
      }else if(scenario==='v3-accept'){
        assert.equal(run.state,'completed',run.reason);
      }else{
        assert.equal(round,2);assert.equal(run.state,'held');
        if(scenario==='v3-owner')assert.equal(run.reason,'承認が必要');
        else assert.equal(review.criteria[0].status,'unverifiable');
      }
    }else if(['immediate','progress','correction-unmet'].includes(scenario)){
      assert.equal(sent.length,scenario==='immediate'?1:scenario==='progress'?2:4);
      const proof=JSON.parse(second.proof);
      assert.equal(proof.repairReview.complete,scenario==='correction-unmet');
      const {review}=JSON.parse(f.store.get(proof.goalAcceptance.reviewRef));
      assert.equal(review.criteria[0].status,'unmet');
      assert.match(review.criteria[0].cause,/違反/);
      assert.equal(f.c.inbox().length,0);assert.equal(round,3);
    }else if(scenario==='interrupted'||scenario==='malformed'||scenario==='owner'){
      assert.equal(run.state,'held');
      assert.equal(f.c.inbox().length,0);
      if(scenario==='owner')assert.equal(run.reason,'承認が必要');
      if(scenario==='malformed')assert.equal(pageInputs.length,0);
    }else{
      assert.equal(run.state,'completed',run.reason);assert.equal(f.c.inbox().length,1);
      assert.equal(pageInputs.length,2);
      for(const input of sent.slice(1)){
        const field=k=>JSON.parse(input.split('\n').find(s=>s.startsWith(k+'='))?.slice(k.length+1)??'null');
        const state=field('LORD_REVIEW_STATE'),packet=field('LORD_REPAIR_PAGE')??field('LORD_REVIEW_EVIDENCE');
        assert(state&&packet);
        assert(Buffer.byteLength(JSON.stringify(state))+Buffer.byteLength(JSON.stringify(packet))<=49152);
        assert.match(JSON.stringify(state),/unique start/);
        assert.match(JSON.stringify(state),/passed/);
        assert.match(JSON.stringify(state),scenario==='reread'&&input!==sent[1]?/retain this/:/first pass/);
      }
      if(scenario==='corrected')assert(sent.at(-1).startsWith('先ほどの独立レビュー'));
    }
  });
}

test('repair review gives the paired reader the last change and keeps the same scope on format correction',async t=>{
  const example=cases[1],name='text.mjs',packets=[];
  const versions=[example.base,example.wrong,example.solution].map(files=>files[name]);
  let round=0,step=0,checks=0;
  const f=fixture(t,example,{...editProgressOptions,repairReview:'previous-v1',requiredChanges:[name],
    backend:{run:async()=>++checks===1?reply('FAIL\n'):reply()},invoke:async(prompt,ctx)=>{
      ctx.onBeforeContact();ctx.onContact();
      if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',
        criteria:example.checks.map(c=>({id:c.id,description:c.description,evidence:'read',requiredOperations:['read']})),
        capabilities:['read','write'],ownerDecision:{needed:false}});
      if(prompt.startsWith('担当: 実装指示')){round++;step=0;return '修正';}
      if(prompt.startsWith('担当: 実装案')){
        assert.doesNotMatch(prompt,/LORD_REVIEW_EVIDENCE=|"previousDigest"/);
        if(step++===0)return JSON.stringify({action:'write',path:name,before:sha256(versions[round-1]),
          edits:[{old:versions[round-1],new:versions[round]}]});
        if(step===2)return JSON.stringify({action:'read',path:name,offset:0});
        return JSON.stringify({action:'done',output:'変更しました',changed:[0]});
      }
      const line=prompt.split('\n').find(l=>l.startsWith('LORD_REVIEW_EVIDENCE='));
      packets.push(JSON.parse(line.slice('LORD_REVIEW_EVIDENCE='.length)));
      const bad=round===2&&prompt.startsWith('担当: 独立レビュー');
      return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',
        evidence:bad?[]:[{kind:'read',path:name,observed:true}]}))});
    }});
  const run=await finish(f,await start(f));
  assert.equal(run.state,'completed',run.reason);assert.equal(checks,2);
  assert.equal(packets.length,3);assert.equal(packets[0].repair,undefined);
  const [,compact,correction]=packets;
  for(const packet of [compact,correction]){
    assert.equal(packet.repair.previousDigest,packets[0].candidateDigest);
    assert.equal(packet.candidateDigest,run.acceptance.record.candidateDigest);
    assert.equal(packet.files[0].beforeDigest,sha256(versions[0]));
    assert.equal(packet.repair.files[0].beforeDigest,sha256(versions[1]));
    assert.equal(packet.repair.files[0].afterDigest,sha256(versions[2]));
    assert.equal(packet.repair.status,'complete');
  }
  assert.equal(compact.repair.files[0].hunks[0].line,1);
  assert.match(correction.repair.files[0].beforeChanged,/blank/);
  assert.equal(f.c.inbox().length,1);
});


for(const [name,options,prior] of [
  ['focused-v1',focusedOptions,{...focusedOptions,contextMode:undefined}],
  ['windowed-v1',windowedOptions,focusedOptions],
  ['windowed-pairs-v1',windowedPairsOptions,windowedOptions],
  ['windowed-pairs-both-v1',windowedPairsBothOptions,windowedPairsOptions],
  ['windowed-excerpts-v1',excerptOptions,windowedPairsBothOptions],
  ['windowed-reuse-v1',reuseOptions,excerptOptions],
  ['windowed-batch-v1',batchOptions,reuseOptions],
  ['windowed-batch-split-v1',splitBatchOptions,batchOptions],
  ['windowed-batch-progress-v1',progressBatchOptions,{...splitBatchOptions,finalReadPolicy:readback}],
  ['windowed-edit-progress-v1',editProgressOptions,progressBatchOptions]
])test(name+' requires a fresh host approval and cannot be injected by the client',async t=>{
  const example=cases[1],f=fixture(t,example,prior);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  assert.equal(draft.acceptance.contextMode,prior.contextMode);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,...options};
  assert.throws(()=>benchmarkAcceptance({...config,contextMode:'other'}));
  assert.throws(()=>benchmarkAcceptance({...config,editMode:undefined}));
  if(name.startsWith('windowed'))assert.throws(()=>benchmarkAcceptance({...config,promptStyle:undefined}));
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,contextMode:name}));
  const {policy}=benchmarkAcceptance(config);
  const other=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(other.approve(draft.id,{digest:draft.digest}),/検収方法が変わりました/);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  const updated=other.view(other.prepare(f.project.id,f.body).id);
  assert.equal(updated.acceptance.contextMode,name);
  assert.equal(updated.acceptance.planDigest,draft.acceptance.planDigest);
});

test('windowed-edit-progress-v1 selects only approved prior quality repair targets',()=>{
  const acceptance={planDigest:'plan',paths:['implementation.mjs','registered.test.mjs','other.mjs'],qualityGroups:[
    {id:'quality',target:{moduleFile:'implementation.mjs',testFile:'registered.test.mjs'}},
    {id:'outside',target:{moduleFile:'private.mjs',testFile:'private.test.mjs'}}
  ]};
  const previousInspection={approval:'approval',planDigest:'plan',iteration:1,category:'implementation',rows:[
    {id:'quality',pass:false,category:'implementation',issue:'tests-invalid'},
    {id:'quality',pass:false,category:'implementation',issue:'candidate-failed'},
    {id:'quality',pass:false,category:'implementation',issue:'missed-faults'},
    {id:'outside',pass:false,category:'implementation',issue:'candidate-failed'},
    {id:'quality',pass:false,category:'acceptance-plan',issue:'candidate-failed'},
    {id:'unknown',pass:false,category:'implementation',issue:'candidate-failed'}
  ]};
  assert.deepEqual(repairReadTargets(acceptance,previousInspection,1,'approval'),[0,1]);
  assert.deepEqual(repairReadTargets(acceptance,{...previousInspection,approval:'old'},1,'approval'),[]);
  assert.deepEqual(repairReadTargets(acceptance,{...previousInspection,planDigest:'old'},1,'approval'),[]);
  assert.deepEqual(repairReadTargets(acceptance,previousInspection,0,'approval'),[]);
  assert.deepEqual(repairReadTargets(acceptance,previousInspection,2,'approval'),[]);
  assert.deepEqual(repairReadTargets(acceptance,{...previousInspection,approval:undefined},1,undefined),[]);
  assert.deepEqual(repairReadTargets(acceptance,{...previousInspection,rows:[
    {id:'quality',pass:true,category:'implementation',issue:'tests-invalid'},
    {id:'quality',category:'implementation',issue:'tests-invalid'},
    {id:'quality',pass:false,category:'implementation',issue:'unknown'}
  ]},1,'approval'),[]);
});

test('windowed-edit-progress-v1 discloses repair-read status only to a multi-file worker',t=>{
  const f=fixture(t,cases[0],editProgressOptions);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  for(const stage of draft.stages)assert.equal(stage.permission.shares.some(s=>s.includes('編集前の読了状況')),
    stage.role==='worker');
  const single=fixture(t,cases[1],editProgressOptions);
  const singleDraft=single.s.view(single.s.prepare(single.project.id,single.body).id);
  assert.ok(singleDraft.stages.every(stage=>!stage.permission.shares.some(s=>s.includes('編集前の読了状況'))));
});

test('windowed-batch-progress-v1 requires final readback and discloses progress only to the worker',t=>{
  const example=cases[0],f=fixture(t,example,splitBatchOptions);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,...progressBatchOptions};
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,contextMode:'windowed-batch-progress-v1',finalReadPolicy:readback}));
  assert.throws(()=>benchmarkAcceptance({...config,finalReadPolicy:undefined}));
  assert.throws(()=>benchmarkAcceptance({...config,finalReadPolicy:'other'}));
  const {policy}=benchmarkAcceptance(config);
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  const draft=service.view(service.prepare(f.project.id,f.body).id);
  assert.equal(draft.acceptance.contextMode,'windowed-batch-progress-v1');
  assert.equal(draft.acceptance.finalReadPolicy,readback);
  for(const stage of draft.stages){
    const progress=stage.permission.shares.find(s=>s.includes('読了状況'));
    assert.equal(typeof progress==='string',stage.role==='worker');
    if(stage.role==='worker')assert.match(progress,/最終書き込み後.*実装担当.*確認済み.*今回の入力.*残り.*再読可能/);
  }
  const single=fixture(t,cases[1],progressBatchOptions);
  const singleDraft=single.s.view(single.s.prepare(single.project.id,single.body).id);
  assert.ok(singleDraft.stages.every(stage=>!stage.permission.shares.some(s=>s.includes('読了状況'))));
});

test('windowed-pairs-v1 discloses its two-page share to the reviewer only',t=>{
  const example=cases[1],f=fixture(t,example,windowedPairsOptions);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  for(const stage of draft.stages){
    assert.equal(stage.permission.shares.some(s=>s.includes('最大2ページ')),stage.role==='reviewer');
  }
});

test('windowed-pairs-both-v1 discloses its two-page share to worker and reviewer only',t=>{
  const example=cases[1],f=fixture(t,example,windowedPairsBothOptions);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  for(const stage of draft.stages){
    assert.equal(stage.permission.shares.some(s=>s.includes('最大2ページ')),
      stage.role==='worker'||stage.role==='reviewer');
  }
});

test('only the approved worker may receive automatic edit excerpts',t=>{
  for(const options of [windowedPairsBothOptions,excerptOptions,reuseOptions]){
    const f=fixture(t,cases[1],options);
    const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
    for(const stage of draft.stages){
      assert.equal(stage.permission.shares.some(s=>s.includes('原文の抜粋')),
        (options===excerptOptions||options===reuseOptions)&&stage.role==='worker');
      assert.equal(stage.permission.shares.some(s=>s.includes('最大2ページ')),
        stage.role==='worker'||stage.role==='reviewer');
    }
  }
});

test('windowed-reuse-v1 discloses body reuse only to the approved worker',t=>{
  const f=fixture(t,cases[1],reuseOptions);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  for(const stage of draft.stages)assert.equal(stage.permission.shares.some(s=>s.includes('別のファイルの作業中はその本文を省略')),
    stage.role==='worker');
});

async function changeReportDesk(t,{required,actions,failFirst=false}){
  const example=cases[0],names=Object.keys(example.base).sort(),prompts=[];
  let reviews=0,checks=0;
  const f=fixture(t,example,{...progressBatchOptions,requiredChanges:required,
    backend:{run:async()=>{checks++;return reply(failFirst&&checks===1?'FAIL\n':'PASS\n');}},
    invoke:async(prompt,ctx)=>{
      ctx.onBeforeContact();ctx.onContact();
      if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
        ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
      if(prompt.startsWith('担当: 実装指示'))return 'update';
      if(prompt.startsWith('担当: 実装案')){
        prompts.push(prompt);
        const op=actions.shift();assert(op,'unexpected model call');
        return JSON.stringify(typeof op==='function'?op(f):op);
      }
      reviews++;
      return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',
        evidence:names.map(path=>({kind:'read',path,observed:true}))}))});
    }});
  const run=await finish(f,await start(f));
  const proofs=f.c.db.prepare("select proof from attempts where p='worker' order by rowid").all().map(r=>JSON.parse(r.proof));
  return {f,run,proofs,prompts,reviews,checks};
}
const changePaths=Object.keys(cases[0].base).sort();
const changedFile=(path,before=cases[0].base[path],after=cases[0].solution[path])=>({
  action:'write',path,before:sha256(before),edits:[{old:before,new:after}]
});
const rereadChanges={action:'read-all'};
const doneChanges=changed=>({action:'done',output:'対象の変更を完了しました。',...(changed===undefined?{}:{changed})});

test('change report stops a claim of test additions when only the implementation changed, despite full readback',async t=>{
  const [main,tests]=changePaths;
  const {run,f,proofs,reviews,checks}=await changeReportDesk(t,{required:[tests],actions:[
    changedFile(main),rereadChanges,{action:'done',output:'回帰テストを追加しました。'}
  ]});
  assert.equal(run.state,'held');
  assert.equal(run.hold.code,'change-report-mismatch');
  assert.equal(reviews+checks,0);
  assert.equal(f.c.inbox().length,0);assert.equal(f.s.parallelStatus().used,0);
  const stage=run.stages.find(s=>s.role==='worker');
  assert.equal(stage.output,undefined);
  assert.equal(stage.workerReadback.status,'verified');
  assert.deepEqual(stage.workerChanges.changed,[main]);
  assert.deepEqual(stage.workerChanges.missing,[tests]);
  assert.equal(proofs[0].workerChanges.reportDigest,sha256('回帰テストを追加しました。'));
  assert.equal(proofs[0].workerChanges.replyDigest,
    sha256(JSON.stringify({action:'done',output:'回帰テストを追加しました。'})));
  assert.equal(proofs[0].workerChanges.operationsDigest,proofs[0].workerReadback.operationsDigest);
  assert(!JSON.stringify(run).includes('回帰テストを追加しました。'));
});

test('change report is a host-only subset and changes the approved plan',async t=>{
  const example=cases[0],f=fixture(t,example,progressBatchOptions);
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,...progressBatchOptions};
  const old=f.s.view(f.s.prepare(f.project.id,f.body).id);
  const selected=[...changePaths].reverse();
  const {policy}=benchmarkAcceptance({...config,requiredChanges:selected});
  selected.length=0;
  for(const requiredChanges of [null,[],[changePaths[0],changePaths[0]],new Array(1),['elsewhere'],[0],'cli.mjs']){
    assert.throws(()=>benchmarkAcceptance({...config,requiredChanges}),/変更必須/);
  }
  assert.throws(()=>benchmarkAcceptance({...config,contextMode:'windowed-batch-split-v1',
    finalReadPolicy:undefined,requiredChanges:[changePaths[0]]}),/変更必須/);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,requiredChanges:changePaths}));
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(old.id,{digest:old.digest}),/検収方法が変わりました/);
  const draft=service.view(service.prepare(f.project.id,f.body).id);
  assert.deepEqual(draft.acceptance.requiredChanges,changePaths);
  assert.notEqual(draft.acceptance.planDigest,old.acceptance.planDigest);
  assert(draft.stages.every(s=>s.permission.shares.some(v=>v.includes('変更必須'))===(s.role==='worker')));
});

for(const mode of ['reference','both','overclaim','unreported','duplicate','outside','absent','no-write','reverted','unread','drift']){
  test('change report compares net edits separately from readback: '+mode,async t=>{
    const [a,b]=changePaths,example=cases[0];
    const declarations={reference:[0],both:[1,0],overclaim:[0,1],unreported:[],duplicate:[0,0],outside:[0,'private/path'],
      absent:undefined,'no-write':[0],reverted:[0],unread:[0,1],drift:[0]};
    const sequence=mode==='no-write'?[]:[changedFile(a),
      ...(mode==='both'?[changedFile(b)]:[]),
      ...(mode==='reverted'?[rereadChanges,changedFile(a,example.solution[a],example.base[a])]:[]),
      ...(mode==='unread'?[]:[rereadChanges])];
    const done=doneChanges(declarations[mode]);
    const {f,run,prompts,proofs,reviews,checks}=await changeReportDesk(t,{required:[a],actions:[...sequence,
      mode==='drift'?f=>{fs.appendFileSync(path.join(f.dir,a),'// external');return done;}:done]});
    const worker=run.stages.find(s=>s.role==='worker'),proof=proofs[0];
    const first=changeNotice(prompts[0]),last=changeNotice(prompts.at(-1));
    assert.deepEqual(first,{required:[0],changed:[],missing:[0]});
    assert.equal(prompts.length,sequence.length+1);
    assert.equal(f.s.parallelStatus().used,0);
    if(mode==='both'||mode==='reference'){
      verifyDelivery(f,run,mode==='both'?example:{...example,solution:{...example.solution,[b]:example.base[b]}});
      assert(worker.workerChanges.pass&&proof.workerReadback.pass);
      assert.deepEqual(worker.workerChanges.changed,mode==='both'?changePaths:[a]);
      assert.equal(proof.workerChanges.candidateDigest,run.acceptance.record.candidateDigest);
      assert.equal(proof.workerChanges.replyDigest,sha256(JSON.stringify(done)));
      assert.equal(proof.workerChanges.approval,run.digest);
      assert.deepEqual(proof.workerChanges.changed,proof.workerChanges.declared);
      assert.deepEqual(last.missing,[]);
      return;
    }
    assert.equal(run.state,'held',run.reason);
    assert.equal(reviews+checks,0);
    assert.equal(f.c.inbox().length,0);
    assert.equal(worker.output,undefined);
    if(mode==='unread'||mode==='drift'){
      if(mode==='unread')assert.equal(run.hold.code,'final-read-incomplete');
      assert.equal(worker.workerChanges,undefined);
      return;
    }
    assert.equal(run.hold.code,'change-report-mismatch');
    assert.equal(worker.workerChanges.pass,false);
    const expected={overclaim:'disagreement',unreported:'disagreement',absent:'undeclared',duplicate:'invalid',outside:'invalid'};
    assert.equal(worker.workerChanges.status,expected[mode]??'missing');
    if(mode==='overclaim')assert.deepEqual(worker.workerChanges.overclaimed,[b]);
    if(mode==='unreported')assert.deepEqual(worker.workerChanges.unreported,[a]);
    if(mode==='reverted'||mode==='no-write'){
      assert.deepEqual(last,first);assert.deepEqual(worker.workerChanges.missing,[a]);
      assert.deepEqual(worker.workerChanges.changed,[]);
    }
    assert(!JSON.stringify(run).includes('private/path'));
  });
}

function changeNotice(input){
  return JSON.parse(input.split('\n').find(s=>s.startsWith('LORD_CHANGE_STATUS=')).slice('LORD_CHANGE_STATUS='.length));
}

test('change report carries actual edits into a repair but not a reverted edit',async t=>{
  const [a,b]=changePaths;
  const first=[changedFile(a),changedFile(b),rereadChanges,doneChanges([0,1])];
  const newer=cases[0].solution[b]+'\n// corrected test\n';
  for(const revert of [false,true]){
    const last=changedFile(b,cases[0].solution[b],revert?cases[0].base[b]:newer);
    const {f,run,prompts,reviews,proofs}=await changeReportDesk(t,{required:[a,b],failFirst:true,
      actions:[...first,last,rereadChanges,doneChanges(revert?[0]:[0,1])]});
    assert.equal(proofs.length,2,run.reason);
    assert.deepEqual(changeNotice(prompts[4]),{required:[0,1],changed:[0,1],missing:[]});
    assert.equal(proofs[0].workerChanges.pass,true);
    assert.equal(proofs[1].workerChanges.iteration,2);
    if(revert){
      assert.equal(run.hold.code,'change-report-mismatch');
      assert.equal(reviews,1);assert.deepEqual(proofs[1].workerChanges.missing,[b]);
      assert.equal(f.c.inbox().length,0);
    }else{
      verifyDelivery(f,run,{...cases[0],solution:{...cases[0].solution,[b]:newer}});
      assert.equal(reviews,2);assert.deepEqual(proofs[1].workerChanges.changed,[a,b]);
    }
  }
});

test('required changes ignore a same-content write and cannot be bypassed by direct inspection',async t=>{
  const example=cases[0],f=fixture(t,example,progressBatchOptions),[main,tests]=changePaths;
  let checks=0;
  const opts={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,
    ...progressBatchOptions,requiredChanges:[tests],backend:{run:async()=>{checks++;return reply();}}};
  const {policy}=benchmarkAcceptance(opts),tree={...example.base};
  const files={
    read:path=>({path,content:tree[path],digest:sha256(tree[path])}),
    applyChange(change){
      tree[change.path]=change.content;
      return {path:change.path,digest:sha256(change.content),created:false};
    }
  };
  const draft={projectId:f.project.id,folder:{bindingId:f.binding},goalMode:true,
    stageAccess:f.body.stageAccess,task:example.request};
  const spec={...draft,acceptance:policy.prepare(draft,files)},checking=policy.begin(spec);
  const access=checking.restrict(files);
  access.applyChange({path:tests,before:sha256(tree[tests]),content:tree[tests]});
  assert.deepEqual(checking.changeStatus(),{required:[1],changed:[],missing:[1]});
  assert.equal(checking.checkChanges(access,[1]).pass,false);
  await assert.rejects(policy.verify({spec,files:access,approval:'approved',attempt:'review',iteration:1,
    deadline:Date.now()+30000,isActive:()=>true}),/差分がありません/);
  assert.equal(checks,0);
  assert.throws(()=>access.applyChange({path:tests,before:'a'.repeat(64),content:'wrong version'}));
  assert.deepEqual(checking.changeStatus().changed,[]);
  tree[main]+='// outside';
  assert.throws(()=>checking.checkChanges(access,[0]),/変更/);
});

test('change report treats a read-only repair as cumulative without promoting earlier reads',async t=>{
  const [a,b]=changePaths;
  const {f,run,proofs}=await changeReportDesk(t,{required:[a,b],failFirst:true,actions:[
    changedFile(a),changedFile(b),rereadChanges,doneChanges([0,1]),doneChanges([0,1])
  ]});
  assert.equal(proofs.length,2,run.reason);
  assert.equal(proofs[1].workerReadback.status,'no-write');
  assert.deepEqual(proofs[1].workerChanges.changed,[a,b]);
  verifyDelivery(f,run,cases[0]);
});

test('final readback requires new owner approval and is not a client option',async t=>{
  const example=cases[0],f=fixture(t,example,batchOptions);
  const old=f.s.view(f.s.prepare(f.project.id,f.body).id);
  assert.equal(old.acceptance.finalReadPolicy,undefined);
  assert.throws(()=>f.s.prepare(f.project.id,{...f.body,finalReadPolicy:readback}));
  const config={id:example.id,root:f.root,projectId:f.project.id,folderBinding:f.binding,...batchOptions,finalReadPolicy:readback};
  assert.throws(()=>benchmarkAcceptance({...config,finalReadPolicy:'other'}));
  assert.throws(()=>benchmarkAcceptance({...config,contextMode:'windowed-v1'}));
  const {policy}=benchmarkAcceptance(config);
  const service=projectOrchestration(f.c,new Map([[f.adapter.id,f.adapter]]),projectFolders(f.root),
    undefined,undefined,new Map([[f.project.id,policy]]));
  await assert.rejects(service.approve(old.id,{digest:old.digest}),/検収方法が変わりました/);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  const draft=service.view(service.prepare(f.project.id,f.body).id);
  assert.equal(draft.acceptance.finalReadPolicy,readback);
  assert.equal(draft.acceptance.planDigest,old.acceptance.planDigest);
  for(const stage of draft.stages)
    assert.equal(stage.permission.shares.some(x=>x.includes('最終書き込み後')),stage.role==='worker');
});

for(const scenario of ['missing','full','batch','legacy','exhausted','drift','no-write']){
  test('final readback gates the worker report: '+scenario,async t=>{
    const example=cases[0],names=Object.keys(example.base).sort(),[first,second]=names;
    const read=path=>({action:'read',path,offset:0});
    const update=path=>({action:'write',path,before:sha256(example.base[path]),edits:[{old:example.base[path],new:example.solution[path]}]});
    const answer='全対象の最新版を再読しました。';
    const done={action:'done',output:answer};
    const batch=scenario!=='full';
    const actions=scenario==='no-write'?[done]:[...(batch?[]:[read(second)]),
      update(first),read(first),update(second),
      ...(scenario==='batch'?[{action:'read-all'}]:scenario==='full'||scenario==='drift'?[read(first),read(second)]:[read(second),read(second)]),done];
    let worker=0,reviewer=0,checks=0;const prompts=[];
    const f=fixture(t,example,{...(batch?batchOptions:reuseOptions),finalReadPolicy:scenario==='legacy'?undefined:readback,
      backend:{run:async()=>{checks++;return reply();}},invoke:async(prompt,ctx)=>{
        ctx.onBeforeContact();ctx.onContact();
        if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
          ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
        if(prompt.startsWith('担当: 実装指示'))return 'test';
        if(prompt.startsWith('担当: 実装案')){
          prompts.push(prompt);
          const item=actions[worker++];
          if(scenario==='exhausted'&&worker>3)return JSON.stringify(read(second));
          assert(item);
          if(scenario==='drift'&&item.action==='done')fs.appendFileSync(path.join(f.dir,first),'// changed outside\\n');
          return JSON.stringify(item);
        }
        reviewer++;
        return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',
          evidence:names.map(path=>({kind:'read',path,observed:true}))}))});
      }});
    const run=await finish(f,await start(f));
    const stage=run.stages.find(s=>s.role==='worker');
    const workerProof=JSON.parse(f.c.q("select proof from attempts where p='worker'").proof);
    if(scenario==='legacy'){
      verifyDelivery(f,run,example);
      assert.equal(stage.workerReadback,undefined);assert.equal(workerProof.workerReadback,undefined);
      return;
    }
    if(['missing','exhausted','drift'].includes(scenario)){
      assert.equal(run.state,'held');assert.equal(run.acceptance.delivered,false);
      assert.equal(reviewer,0);assert.equal(checks,0);assert.equal(f.c.inbox().length,0);
      assert.equal(f.s.parallelStatus().used,0);assert.equal(stage.partialHandoff,undefined);
      assert.equal(stage.output,undefined);
      if(scenario==='missing'){
        assert.equal(worker,actions.length);
        assert.deepEqual(run.hold,{role:'worker',code:'final-read-incomplete'});
        assert.match(run.reason,/最終書き込み後/);assert.ok(run.reason.includes(first));
        assert.deepEqual(stage.workerReadback.missing,[first]);assert.equal(stage.workerReadback.pass,false);
        assert.equal(workerProof.workerReadback.reportDigest,sha256(answer));
        assert.equal(workerProof.outputDigest,undefined);
      }
    }else{
      if(scenario!=='no-write')verifyDelivery(f,run,example);
      assert.equal(reviewer,1);assert(checks>0);
      assert.equal(stage.workerReadback.status,scenario==='no-write'?'no-write':'verified');
      assert.equal(workerProof.workerReadback.reportDigest,sha256(answer));
      assert.equal(workerProof.workerReadback.reportDigest,workerProof.outputDigest);
      assert.equal(workerProof.workerReadback.operationsDigest,sha256(JSON.stringify(workerProof.fileOperations)));
      assert.equal(workerProof.workerReadback.approval,run.digest);
      assert.equal(workerProof.workerReadback.iteration,1);
      assert(!JSON.stringify(workerProof.workerReadback).includes(answer));
    }
    assert(prompts[0].includes('最終書き込み後'));
  });
}

for(const [mode,options] of [['split',splitBatchOptions],['progress',progressBatchOptions]])
for(const outcome of ['complete','early-done','unsent','changed']){
  test('windowed-batch-'+mode+' preserves final readback on post-write overflow: '+outcome,async t=>{
    const example=cases[0],names=Object.keys(example.base).sort();
    const [first,second]=names;
    const solution={...example.solution,[first]:example.solution[first]+'\n// '+'p'.repeat(48400)+'\n'};
    let workerCalls=0,reviews=0;
    const f=fixture(t,example,{...options,finalReadPolicy:readback,
      backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
        const worker=prompt.startsWith('担当: 実装案'),i=worker?workerCalls++:-1;
        ctx.onBeforeContact();
        if(outcome!=='unsent'||i!==4)ctx.onContact();
        if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
          ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
        if(prompt.startsWith('担当: 実装指示'))return 'test';
        const field=name=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(name+'='))?.slice(name.length+1)??'null');
        const handoff=field('LORD_FILE_READS')??[],part=field('LORD_READ_GROUP'),progress=field('LORD_READ_PROGRESS');
        if(worker){
          if(i===0)assert.equal(progress,null);
          else if(mode==='progress'){
            assert.ok(progress);
            assert.deepEqual(Object.keys(progress).sort(),['confirmed','current','remaining']);
          }else assert.equal(progress,null);
          if(i===0)assert.deepEqual(handoff.map(f=>f.path),names);
          if(i<2){
            const p=names[i];
            return JSON.stringify({action:'write',path:p,before:sha256(example.base[p]),
              edits:[{old:example.base[p],new:solution[p]}]});
          }
          if(i===2)return '{"action":"read-all"}';
          const at=i-3;
          assert.deepEqual(part,{start:at,end:at+1,total:2,next:at===0?'read-next':null});
          assert.deepEqual(handoff.map(f=>f.path),[names[at]]);
          assert.equal(handoff[0].content,solution[names[at]]);
          assert.equal(field('LORD_EDIT_EXCERPTS'),null);
          assert(JSON.parse(prompt.split('\n').at(-1)).every(h=>h.result?.content===undefined));
          if(at===0&&outcome!=='early-done')return '{"action":"read-next"}';
          if(outcome==='changed')fs.appendFileSync(path.join(f.dir,first),'// drift');
          return '{"action":"done","output":"checked"}';
        }
        reviews++;
        assert.equal(part,null);
        assert.equal(progress,null);
        assert.deepEqual(handoff.map(f=>f.path),names);
        return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',
          evidence:names.map(path=>({kind:'read',path,observed:true}))}))});
      }});
    f.adapter.runtimeSerialized=true;
    const run=await finish(f,await start(f));
    const stage=run.stages.find(s=>s.role==='worker');
    const reads=run.fileOperations.filter(o=>o.role==='worker'&&o.action==='read');
    assert.equal(workerCalls,outcome==='early-done'?4:5);
    assert(reads.every(r=>r.batched&&r.complete));
    if(outcome==='complete'){
      verifyDelivery(f,run,{...example,solution});
      assert.equal(run.goalProgress.calls,8);assert.equal(reviews,1);
      assert.equal(stage.workerReadback.status,'verified');
      assert.deepEqual(reads.slice(2).map(r=>r.digest),names.map(p=>sha256(solution[p])));
    }else{
      assert.equal(run.state,'held');assert.equal(f.c.inbox().length,0);
      assert.equal(reviews,0);assert.equal(reads.length,3);
      if(outcome==='early-done'){
        assert.equal(run.hold.code,'final-read-incomplete');
        assert.deepEqual(stage.workerReadback.missing,[second]);
      }
    }
  });
}

test('windowed-batch-v1 discloses full approved-file handoff and explicit reread only to the worker',t=>{
  const f=fixture(t,cases[0],batchOptions);
  const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
  for(const stage of draft.stages){
    assert.equal(stage.permission.shares.some(s=>s.includes('全件の再読')),stage.role==='worker');
    assert(!stage.permission.shares.some(s=>s.includes('実装時はファイルごと')));
  }
});

for(const fault of ['none','missing-contact','drift-after-reply'])
test('windowed-batch-v1 validates the whole updated set before crediting the worker: '+fault,async t=>{
  const example=cases[0],names=Object.keys(example.base).sort();
  let worker=0,reviews=0;
  const f=fixture(t,example,{...batchOptions,backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    const isWorker=prompt.startsWith('担当: 実装案');
    ctx.onBeforeContact();
    if(!(isWorker&&worker===3&&fault==='missing-contact'))ctx.onContact();
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
      ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'test';
    const attached=JSON.parse(prompt.split('\n').find(l=>l.startsWith('LORD_FILE_READS='))?.slice('LORD_FILE_READS='.length)??'[]');
    if(isWorker){
      const i=worker++;
      if(i===0||i===3){
        assert.deepEqual(attached.map(r=>r.path),names);
        const tree=i===0?example.base:example.solution;
        for(const file of attached){
          assert.equal(file.content,tree[file.path]);
          assert.equal(file.digest,sha256(file.content));
          assert.equal(file.next,null);
        }
      }
      if(i<2){
        const file=names[i];
        return JSON.stringify({action:'write',path:file,before:sha256(example.base[file]),
          edits:[{old:example.base[file],new:example.solution[file]}]});
      }
      if(i===2){assert.match(prompt,/"action":"read-all"/);return '{"action":"read-all"}';}
      if(fault==='drift-after-reply')fs.appendFileSync(path.join(f.dir,names[1]),'// changed during call');
      return '{"action":"done","output":"checked"}';
    }
    reviews++;
    assert(!prompt.includes('read-all'));assert.equal(attached.length,2);
    return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',
      evidence:names.map(path=>({kind:'read',path,observed:true}))}))});
  }});
  f.adapter.runtimeSerialized=true;
  const run=await finish(f,await start(f));
  const reads=run.fileOperations.filter(op=>op.role==='worker'&&op.action==='read');
  assert.equal(worker,4);
  assert.deepEqual(reads.slice(0,2).map(o=>o.path),names);
  assert(reads.every(o=>o.batched&&o.complete));
  if(fault==='none'){
    verifyDelivery(f,run,example);
    assert.equal(run.goalProgress.calls,7);assert.equal(reviews,1);
    assert.deepEqual(reads.slice(2).map(o=>o.digest),names.map(p=>sha256(example.solution[p])));
    assert.deepEqual(run.fileOperations.filter(o=>o.role==='reviewer'&&o.action==='read').map(o=>o.path),names);
  }else{
    assert.equal(run.state,'held');assert.equal(reviews,0);
    assert.equal(reads.length,2);assert.equal(f.c.inbox().length,0);
    assert.equal(run.acceptance.delivered,false);
  }
});

for(const [name,contextOptions] of [['focused-v1',focusedOptions],['windowed-v1',windowedOptions],['windowed-pairs-v1',windowedPairsOptions],['windowed-pairs-both-v1',windowedPairsBothOptions],['windowed-excerpts-v1',excerptOptions],['windowed-reuse-v1',reuseOptions],['windowed-batch-v1',batchOptions]])
for(const scenario of ['pass','late-change','reject-review','owner','retry',...([windowedPairsOptions,windowedPairsBothOptions,excerptOptions,reuseOptions,batchOptions].includes(contextOptions)?['no-contact']:[])])test(name+' still requires independent evidence: '+scenario,async t=>{
  const example=cases[1],base=example.base['text.mjs'],seen=[];
  let round=0,workerTurn=0,checks=0;
  const f=fixture(t,example,{...contextOptions,backend:{run:async()=>{checks++;return reply();}},invoke:async(prompt,ctx)=>{
    ctx.onBeforeContact();
    if(scenario!=='no-contact'||!prompt.startsWith('担当: 独立レビュー'))ctx.onContact();
    seen.push(prompt);
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
      ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示')){round++;workerTurn=0;return 'test';}
    if(prompt.startsWith('担当: 実装案')){
      if(workerTurn++||round>1)return JSON.stringify({action:'done',output:'ok'});
      return JSON.stringify({action:'write',path:'text.mjs',before:sha256(base),edits:[{old:'value.trim()',new:"value.trim() || '(empty)'"}]});
    }
    if(scenario==='late-change')fs.appendFileSync(path.join(f.dir,'text.mjs'),'// outsider');
    if(scenario==='reject-review')throw Error('no response');
    const criteria=example.checks.map(({id})=>scenario==='retry'&&round===1?{id,status:'unmet',cause:'retry'}:
      {id,status:'verified',evidence:[{kind:'read',path:'text.mjs',observed:true}]});
    return JSON.stringify({action:'goal-review',criteria,...(scenario==='owner'?{ownerDecision:{needed:true,reason:'ask'}}:{})});
  }});
  if(scenario==='no-contact')f.adapter.runtimeSerialized=true;
  fs.writeFileSync(path.join(f.dir,'other.mjs'),'UNAPPROVED_DATA');
  const run=await finish(f,await start(f));
  assert.equal(run.acceptance.contextMode,name);
  assert.equal(checks,scenario==='retry'?2:1);
  assert.ok(!seen.some(p=>p.includes('UNAPPROVED_DATA')));
  assert.ok(seen.slice(0,2).every(p=>!p.includes('LORD_FILE_READS=')&&!p.includes('LORD_REVIEW_EVIDENCE=')));
  const reviewer=seen.filter(p=>p.startsWith('担当: 独立レビュー'));
  assert.equal(reviewer.length,checks);
  assert.ok(reviewer.every(p=>p.includes('LORD_FILE_READS=')&&p.includes('LORD_REVIEW_EVIDENCE=')&&!p.includes('"afterChanged"')));
  const reads=run.fileOperations.filter(op=>op.role==='reviewer'&&op.action==='read'&&op.complete);
  if(scenario==='pass'||scenario==='retry'){
    verifyDelivery(f,run,example);
    assert.equal(reads.length,checks);
    assert.ok(reads.every(op=>op.digest===sha256(example.solution['text.mjs'])));
    assert.equal(run.goalProgress.calls,scenario==='retry'?8:5);
  }else{
    assert.equal(run.state,'held');
    assert.equal(run.acceptance.delivered,false);
    assert.equal(f.c.inbox().length,0);
    if(scenario==='reject-review'||scenario==='no-contact')assert.equal(reads.length,0);
    if(scenario==='no-contact')assert.match(run.reason,/送信を確認できません/);
  }
});

for(const options of [windowedPairsBothOptions,reuseOptions,batchOptions])test(options.contextMode+' does not grant automatic worker reads without a reported contact',async t=>{
  const example=cases[1],seen=[];
  const f=fixture(t,example,{...options,backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    seen.push(prompt);
    if(!prompt.startsWith('担当: 実装案・成果物の作成')){ctx.onBeforeContact();ctx.onContact();}
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
      ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'test';
    return JSON.stringify({action:'done',output:'unreported worker response'});
  }});
  f.adapter.runtimeSerialized=true;
  const run=await finish(f,await start(f));
  assert.equal(run.state,'held');
  assert.equal(run.acceptance.delivered,false);
  assert.ok(seen.some(prompt=>prompt.startsWith('担当: 実装案・成果物の作成')&&prompt.includes('LORD_FILE_READS=')));
  assert.equal(run.fileOperations.filter(op=>op.role==='worker'&&op.action==='read'&&op.automatic).length,0);
});

test('windowed-pairs-v1 supplies all approved files in one bounded reviewer call',async t=>{
  const example=cases[0],seen=[];
  let worker=0;
  const f=fixture(t,example,{...windowedPairsOptions,backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
    ctx.onBeforeContact();ctx.onContact();seen.push(prompt);
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:example.checks.map(({id,description})=>
      ({id,description,evidence:'read',requiredOperations:['read']})),capabilities:['read','write'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'test';
    if(prompt.startsWith('担当: 実装案')){
      const path=Object.keys(example.base)[worker++];
      return path?JSON.stringify({action:'write',path,before:sha256(example.base[path]),edits:[{old:example.base[path],new:example.solution[path]}]}):JSON.stringify({action:'done',output:'ok'});
    }
    return JSON.stringify({action:'goal-review',criteria:example.checks.map(({id})=>({id,status:'verified',evidence:Object.keys(example.base).map(path=>({kind:'read',path,observed:true}))}))});
  }});
  const run=await finish(f,await start(f));
  verifyDelivery(f,run,example);
  const reviewer=seen.filter(prompt=>prompt.startsWith('担当: 独立レビュー'));
  assert.equal(reviewer.length,1);
  const reads=JSON.parse(reviewer[0].split('\n').find(line=>line.startsWith('LORD_FILE_READS=')).slice('LORD_FILE_READS='.length));
  assert.deepEqual(reads.map(read=>read.path).sort(),Object.keys(example.base).sort());
  assert.ok(reviewer[0].includes('LORD_REVIEW_EVIDENCE='));
});
