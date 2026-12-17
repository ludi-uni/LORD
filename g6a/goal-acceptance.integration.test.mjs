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
import {sha256} from './tree-store-v2.mjs';
import {checkedEvidence} from './acceptance-run.mjs';
import {canonicalDigest} from './runner-profile.mjs';
import {acceptanceView} from './goal-acceptance.mjs';
import {cases} from './fixtures/p0-cases.mjs';
import {openBenchmarkDesk} from './fixtures/p0-desk.mjs';

function fixture(t,example,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-accept-goal-'));
  const adapter={id:'fixture',kind:'cli',label:'Test',destination:'test',billing:'offline',version:'1',
    models:['mock'],available:()=>true,invoke:options.invoke??(()=>assert.fail('unexpected call'))};
  const f=openBenchmarkDesk({root,id:example.id,adapter,model:'mock',backend:options.backend,git:!!options.git,promptStyle:options.promptStyle,editMode:options.editMode,contextMode:options.contextMode});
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
const windowedOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-v1'};
const windowedPairsOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-pairs-v1'};
const windowedPairsBothOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-pairs-both-v1'};
const excerptOptions={...windowedPairsBothOptions,contextMode:'windowed-excerpts-v1'};

for(const [name,options,prior] of [
  ['focused-v1',focusedOptions,{...focusedOptions,contextMode:undefined}],
  ['windowed-v1',windowedOptions,focusedOptions],
  ['windowed-pairs-v1',windowedPairsOptions,windowedOptions],
  ['windowed-pairs-both-v1',windowedPairsBothOptions,windowedPairsOptions],
  ['windowed-excerpts-v1',excerptOptions,windowedPairsBothOptions]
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
  for(const options of [windowedPairsBothOptions,excerptOptions]){
    const f=fixture(t,cases[1],options);
    const draft=f.s.view(f.s.prepare(f.project.id,f.body).id);
    for(const stage of draft.stages){
      assert.equal(stage.permission.shares.some(s=>s.includes('原文の抜粋')),
        options===excerptOptions&&stage.role==='worker');
      assert.equal(stage.permission.shares.some(s=>s.includes('最大2ページ')),
        stage.role==='worker'||stage.role==='reviewer');
    }
  }
});

for(const [name,contextOptions] of [['focused-v1',focusedOptions],['windowed-v1',windowedOptions],['windowed-pairs-v1',windowedPairsOptions],['windowed-pairs-both-v1',windowedPairsBothOptions],['windowed-excerpts-v1',excerptOptions]])
for(const scenario of ['pass','late-change','reject-review','owner','retry',...([windowedPairsOptions,windowedPairsBothOptions,excerptOptions].includes(contextOptions)?['no-contact']:[])])test(name+' still requires independent evidence: '+scenario,async t=>{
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

test('windowed-pairs-both-v1 does not grant automatic worker reads without a reported contact',async t=>{
  const example=cases[1],seen=[];
  const f=fixture(t,example,{...windowedPairsBothOptions,backend:{run:async()=>reply()},invoke:async(prompt,ctx)=>{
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
