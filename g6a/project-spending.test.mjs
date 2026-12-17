import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {buildConnections} from './orchestration-connections.mjs';

const ready=()=>({state:'available',eligible:true,additionalSpend:false,credits:false});
const strict={fundingMode:'included-only'};
const offer={...strict,alternative:{role:'planner',connection:'second',model:'m2'}};
function desk(t,options={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-spending-')),c=new Core(root);
  t.after(()=>{c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(c);
  installNormalProjectPolicy(c);
  const calls=[],probes=[];
  const adapters=buildConnections(['first','second'].map((id,i)=>({
    id,kind:'sdk',label:id,destination:'fixture/'+id,billing:'test contract',version:'v1',
    models:['m1','m2'],model:i?'m2':'m1',available:()=>true,
    ...(!options.noCheck?{checkFunding:async context=>{
      probes.push({id,...context});return (options[id]??ready)(context);
    }}:{}),
    invoke:async(text,context)=>{
      calls.push(id);
      if(options.invoke)return options.invoke(context,calls.length);
      return 'accepted';
    }
  })));
  const s=projectOrchestration(c,adapters);
  for(const id of ['first','second'])s.registerConnection({id,previous:[],classifications:['oss']});
  const p=s.registerProject({name:'budget',classification:'oss',allowed:['first','second'],
    roles:{planner:'first',worker:'first',reviewer:'first'}});
  s.setNormalPermission(p.id,{enabled:true,previous:null});
  const create=(extra={})=>s.prepare(p.id,{task:'synthetic private request',...extra}).id;
  const approve=id=>s.approve(id,{digest:s.view(id).digest});
  async function terminal(id){
    for(let i=0;i<200;i++){
      const run=s.view(id);if(run.state!=='running')return run;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.fail('not settled');
  }
  return {s,c,p,adapters,calls,probes,create,approve,terminal};
}

test('local chat-completion API captures reported model and counters, never an inferred price',async t=>{
  const server=createServer((req,res)=>{
    req.resume();
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({model:'reported-2026',private:'never-store',
      choices:[{finish_reason:'stop',message:{content:'complete'}}],
      usage:{prompt_tokens:47,completion_tokens:3,prompt_tokens_details:{cached_tokens:32}},
      billed:0,cost:999}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const f=desk(t);
  const entries=buildConnections([{id:'first',label:'first',kind:'api',version:'v2',billing:'local',
    model:'m1',destination:'test',url:'http://127.0.0.1:'+server.address().port+'/chat/completions'}]);
  const s=projectOrchestration(f.c,entries);
  s.setNormalPermission(f.p.id,{previous:JSON.parse(f.c.q('select data from orch_projects where id=?',f.p.id).data).normalPermissionId,enabled:false});
  s.setNormalPermission(f.p.id,{previous:null,enabled:true});
  const id=s.prepare(f.p.id,{task:'offline local'}).id;
  await s.approve(id,{digest:s.view(id).digest});
  const run=await f.terminal(id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.spending.inputTokens,141);
  assert.equal(run.spending.outputTokens,9);
  assert.equal(run.spending.estimatedUSD,null);
  assert.equal(run.spending.confirmedJPY,null);
  assert.equal(run.spending.stages[0].reportedModel,'reported-2026');
  assert.equal(f.c.q("select count(*) n from attempts where proof like '%never-store%'").n,0);
});

test('registered contract records dispatches, observed model and estimate separately from billing',async t=>{
  const f=desk(t,{invoke:async(ctx,n)=>{
    ctx.onUsage?.({model:'m1',inputTokens:n,outputTokens:2,estimatedUSD:0.05,confirmedJPY:42,raw:'sensitive'});
    return 'done';
  }});
  const id=f.create(),draft=f.s.view(id);
  assert.equal(draft.spending.mode,'registered');
  assert.equal(draft.spending.confirmedJPY,null);
  assert.equal(draft.spending.calls,0);
  assert.equal(f.probes.length,0);
  await f.approve(id);
  const run=await f.terminal(id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.spending.calls,3);
  assert.equal(run.spending.responses,3);
  assert.equal(run.spending.inputTokens,6);
  assert.equal(run.spending.outputTokens,6);
  assert.ok(Math.abs(run.spending.estimatedUSD-0.15)<1e-9);
  assert.equal(run.spending.confirmedJPY,null);
  assert.equal(run.spending.stages[0].reportedModel,'m1');
  assert.equal(run.spending.stages[0].destination,'fixture/first');
  assert.ok(run.spending.stages.every(x=>x.matchesApproval));
  assert.ok(!JSON.stringify(run.spending).includes('sensitive'));
  assert.equal(f.c.q("select count(*) n from attempts where proof like '%sensitive%'").n,0);
});

test('quota-only is tested after approval and at each dispatch, no prompt in the probes',async t=>{
  const f=desk(t),id=f.create(strict);
  assert.equal(f.s.view(id).spending.mode,'included-only');
  assert.deepEqual(f.probes,[]);
  await f.approve(id);const run=await f.terminal(id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(f.probes.length,3);
  assert.ok(f.probes.every(probe=>probe.model==='m1'&&probe.mode==='included-only'));
  assert.ok(!JSON.stringify(f.probes).includes('private request'));
  assert.equal(run.spending.confirmedJPY,null);
  assert.equal(run.spending.inputTokens,null);
});

for(const [label,options,code] of [
  ['absent provider capability',{noCheck:true},'funding-unknown'],
  ['eligibility not confirmed',{first:()=>({...ready(),eligible:null})},'eligibility-unknown'],
  ['spend unconfirmed',{first:()=>({...ready(),additionalSpend:null})},'funding-unknown'],
  ['credits available',{first:()=>({...ready(),credits:true})},'funding-unknown'],
  ['unconfirmed cost at exhaustion',{first:()=>({...ready(),state:'exhausted',additionalSpend:null})},'funding-unknown'],
  ['provider probe failed',{first:()=>{throw Error('private error');}},'funding-unknown'],
  ['quota uncertain',{first:()=>({...ready(),state:'unknown'})},'quota-unknown'],
]){
  test('no dispatch or automatic fallback: '+label,async t=>{
    const f=desk(t,options),id=f.create(offer);await f.approve(id);
    const run=await f.terminal(id);
    assert.equal(run.state,'held');
    assert.deepEqual(f.calls,[]);
    assert.equal(run.spending.stop.code,code);
    assert.equal(run.spending.candidate,null);
    assert.equal(f.s.parallelStatus().used,0);
    assert.ok(!JSON.stringify(run).includes('private error'));
  });
}

test('exhaustion can show a previously approved and verified alternative but never dispatches it',async t=>{
  const f=desk(t,{first:()=>({...ready(),state:'exhausted'})}),id=f.create(offer);
  assert.equal(f.s.view(id).spending.alternative.connection,'second');
  await f.approve(id);
  const run=await f.terminal(id);
  assert.equal(run.state,'held');
  assert.equal(run.spending.stop.code,'quota-exhausted');
  assert.deepEqual(run.hold,{role:'planner',code:'quota'});
  assert.deepEqual(f.s.listPage({offset:0,query:''}).runs[0].hold,run.hold);
  assert.equal(run.spending.candidate.connection,'second');
  assert.equal(run.spending.candidate.model,'m2');
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.probes.map(x=>x.id),['first','second']);
  await assert.rejects(f.approve(id));
  assert.equal(f.s.parallelStatus().used,0);
});

test('disconnect after hand-off remains unsettled across recovery, never suggests another destination',async t=>{
  const f=desk(t,{invoke:async()=>{throw Error('lost connection');}}),id=f.create(offer);
  await f.approve(id);await f.terminal(id);f.s.recoverInterrupted();
  const run=f.s.view(id);
  assert.equal(run.state,'held');assert.equal(run.stages[0].state,'unknown');
  assert.deepEqual(run.hold,{role:'planner',code:'result-unconfirmed'});
  assert.equal(run.spending.unresolved,1);
  assert.equal(run.spending.candidate,null);
  assert.equal(run.spending.confirmedJPY,null);
  assert.equal(f.s.parallelStatus().held,1);
  assert.deepEqual(f.calls,['first']);
});

test('approval refuses invalid spending choices and an alternative never approved for the project',t=>{
  const f=desk(t);
  for(const input of [{fundingMode:'pay'}, {alternative:offer.alternative},
    {...strict,alternative:{...offer.alternative,connection:'codex'}},
    {...strict,alternative:{...offer.alternative,model:'not-listed'}},
    {...strict,alternative:{...offer.alternative,role:'other'}},
    {...strict,alternative:{...offer.alternative,connection:'first'}},
    {...strict,alternative:{...offer.alternative,billing:'free'}}])assert.throws(()=>f.create(input));
  assert.equal(f.calls.length,0);
});

for(const change of ['model','classification','destination','billing']){
  test('stop before contact when '+change+' changes during preflight',async t=>{
    const f=desk(t,{first:()=>{
      const project=JSON.parse(f.c.q('select data from orch_projects where id=?',f.p.id).data);
      if(change==='classification')project.classification='closed';
      if(change==='model')project.roleModels.worker='m2';
      if(change==='destination'||change==='billing')f.adapters.get('first')[change]='changed';
      f.c.u('update orch_projects set data=? where id=?',JSON.stringify(project),f.p.id);
      return ready();
    }});
    const id=f.create(strict);await f.approve(id);const run=await f.terminal(id);
    assert.equal(run.state,'held');
    assert.equal(f.calls.length,0);
    assert.equal(run.spending.stop.code,'approval-changed');
    assert.match(run.spending.changes.join(' '),({classification:/公開区分/,model:/モデル/,billing:/利用条件/,destination:/送信先/})[change]);
    assert.equal(run.spending.candidate,null);
    assert.equal(f.s.parallelStatus().used,0);
  });
}

test('a cancelled request cannot dispatch after a late funding reply or offer an alternate',async t=>{
  let release,started;
  const gate=new Promise(resolve=>release=resolve),pending=new Promise(resolve=>started=resolve);
  const f=desk(t,{first:async()=>{started();return gate;}});
  const id=f.create(offer);await f.approve(id);await pending;
  f.s.revoke(id,{digest:f.s.view(id).digest});release(ready());
  const run=await f.terminal(id);
  assert.equal(run.revoked,true);assert.equal(run.state,'held');
  assert.equal(run.spending.candidate,null);assert.equal(f.s.parallelStatus().used,0);
  assert.equal(f.calls.length,0);
});

test('a confirmed alternative disappears after its registration or class permission changes',async t=>{
  const f=desk(t,{first:()=>({...ready(),state:'exhausted'})});
  const id=f.create(offer);await f.approve(id);const run=await f.terminal(id);
  assert.equal(run.spending.candidate.connection,'second');
  f.s.registerConnection({id:'second',previous:['oss'],classifications:[]});
  assert.equal(f.s.view(id).spending.candidate,null);
  assert.equal(f.calls.length,0);
});

test('no suggestion when alternate eligibility, quota, or costs cannot be established',async t=>{
  for(const alternative of [null,{...ready(),state:'exhausted'},{...ready(),credits:true}]){
    const f=desk(t,{first:()=>({...ready(),state:'exhausted'}),second:()=>alternative});
    const id=f.create(offer);await f.approve(id);const run=await f.terminal(id);
    assert.equal(run.state,'held');
    assert.equal(run.spending.candidate,null);
    assert.equal(f.calls.length,0);
  }
});

test('a later exhausted stage can suggest the approved role only and keeps the earlier result',async t=>{
  let count=0;
  const f=desk(t,{first:()=>++count===1?ready():{...ready(),state:'exhausted'}});
  const id=f.create({...offer,alternative:{...offer.alternative,role:'worker'}});
  await f.approve(id);const run=await f.terminal(id);
  assert.deepEqual(f.calls,['first']);
  assert.equal(run.spending.candidate.role,'worker');
  assert.equal(run.spending.stages[0].responses,1);
  assert.equal(run.stages[1].state,'rejected');
  assert.equal(run.stages[2].state,'waiting');
  assert.equal(run.spending.confirmedJPY,null);
});

test('a crash after dispatch keeps the original uncertain observation and no second request',async t=>{
  let release,started,finished;
  const gate=new Promise(resolve=>release=resolve),pending=new Promise(resolve=>started=resolve),ended=new Promise(resolve=>finished=resolve);
  const f=desk(t,{invoke:async()=>{started();await gate;finished();return 'late';}});
  const id=f.create(offer);await f.approve(id);await pending;
  f.s.recoverInterrupted();release();await ended;
  await new Promise(resolve=>setImmediate(resolve));
  const service=projectOrchestration(f.c,f.adapters);
  service.recoverInterrupted();
  const run=service.view(id);
  assert.equal(run.state,'held');assert.equal(run.spending.unresolved,1);
  assert.equal(run.spending.responses,0);assert.equal(run.spending.candidate,null);
  assert.equal(run.spending.calls,1);assert.deepEqual(f.calls,['first']);
  assert.equal(service.parallelStatus().held,1);
  await assert.rejects(service.approve(id,{digest:run.digest}));
});

test('old records stay readable without a fabricated cost or provider report',async t=>{
  const f=desk(t);
  const id=f.create();
  const spec=JSON.parse(f.c.q('select contract from orch_runs where id=?',id).contract);
  delete spec.spending;
  f.c.u('update orch_runs set contract=? where id=?',JSON.stringify(spec),id);
  assert.equal(f.s.view(id).spending,undefined);
  assert.equal(f.calls.length,0);
});

test('partial or invalid usage never produces a misleading total',async t=>{
  const f=desk(t,{invoke:async(ctx,n)=>{
    ctx.onUsage(n===1?{inputTokens:0,outputTokens:1,model:'reported-variant',estimatedUSD:0}:
      {inputTokens:-4,outputTokens:0,model:'private content with spaces',estimatedUSD:Infinity});
    return 'ok';
  }});
  const id=f.create();await f.approve(id);const run=await f.terminal(id);
  assert.equal(run.spending.stages[0].inputTokens,0);
  assert.equal(run.spending.stages[0].reportedModel,'reported-variant');
  assert.equal(run.spending.stages[1].reportedModel,null);
  assert.equal(run.spending.inputTokens,null);
  assert.equal(run.spending.outputTokens,1);
  assert.equal(run.spending.estimatedUSD,null);
  assert.equal(run.spending.confirmedJPY,null);
});

test('a changed charge mode or approval contract cannot be reported as a match',async t=>{
  const f=desk(t),id=f.create(strict);
  await f.approve(id);const run=await f.terminal(id);
  assert.ok(run.spending.stages.every(s=>s.matchesApproval));
  const {a,proof}=f.c.q("select a,proof from attempts where j=? and p='worker'",id);
  const altered=JSON.parse(proof);
  altered.dispatches[0].mode='registered';
  f.c.u('update attempts set proof=? where a=?',JSON.stringify(altered),a);
  assert.equal(f.s.view(id).spending.stages[1].matchesApproval,false);
  f.c.u('update attempts set proof=? where a=?',proof,a);
  const contract=JSON.parse(f.c.q('select contract from orch_runs where id=?',id).contract);
  contract.task='unapproved text';
  f.c.u('update orch_runs set contract=? where id=?',JSON.stringify(contract),id);
  const view=f.s.view(id);
  assert.ok(view.spending.stages.every(s=>!s.matchesApproval));
  assert.ok(view.spending.unknowns.some(x=>x.includes('承認内容')));
});

test('queued handoff fails closed after the funding proof expires',async t=>{
  let actualSends=0;
  const f=desk(t,{invoke:async context=>{
    const now=Date.now();
    const clock=t.mock.method(Date,'now',()=>now+31000);
    try{context.onBeforeContact();context.onContact();actualSends++;return 'late';}
    finally{clock.mock.restore();}
  }});
  f.adapters.get('first').runtimeSerialized=true;
  const id=f.create(strict);
  await f.approve(id);const run=await f.terminal(id);
  assert.equal(run.state,'held');
  assert.equal(run.spending.stop.code,'funding-expired');
  assert.equal(actualSends,0);assert.equal(run.spending.calls,0);
  assert.equal(f.s.parallelStatus().used,0);
});
