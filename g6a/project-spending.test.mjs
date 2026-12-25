import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {enableNormalDevinWorkspace} from './normal-devin-workspace.mjs';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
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
  // The default workspace code edits the real Devin profile of this machine.
  const workspace=()=>({enabled:true,identity:{dev:'1',ino:'2'},workspace:'fixture',availableForStart:true});
  const s=projectOrchestration(c,adapters,undefined,undefined,{enable:workspace,status:workspace,disable(){}});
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

// Same registered kind, model, per-attempt approval and handoff callbacks as
// the built-in adapter. No provider or user credential is used in these tests.
function codexDesk(t,invoke){
  const f=desk(t),original=f.adapters.get('codex');
  let sent=0;
  f.adapters.set('codex',{...original,available:()=>true,invoke:async(prompt,ctx)=>{
    const handoff=ctx.onContact;
    return invoke({...ctx,onContact:()=>{handoff();sent++;}},sent);
  }});
  f.s.registerConnection({id:'codex',previous:[],classifications:['oss']});
  const p=f.s.registerProject({name:'normal codex',classification:'oss',allowed:['codex'],
    roles:{planner:'codex',instructor:'codex',worker:'codex',reviewer:'codex'}});
  f.s.setNormalPermission(p.id,{enabled:true,previous:null});
  const {id}=f.s.prepare(p.id,{task:'ordinary private task'});
  const proof=()=>JSON.parse(f.c.q("select proof from attempts where j=? order by rowid desc limit 1",id).proof);
  return {...f,id,proof,sent:()=>sent,run:async()=>{await f.approve(id);return f.terminal(id);}};
}

// Mirrors a normal registered Devin route. The adapter is local so no CLI,
// credential, or provider contact occurs in this regression test.
function devinDesk(t,invoke){
  const f=desk(t),original=f.adapters.get('devin');
  let sent=0;
  f.adapters.set('devin',{...original,available:()=>true,invoke:async(prompt,ctx)=>{
    const handoff=ctx.onContact;
    return invoke({...ctx,onContact:()=>{handoff();sent++;}},sent);
  }});
  f.s.registerConnection({id:'devin',previous:[],classifications:['oss']});
  const p=f.s.registerProject({name:'normal devin',classification:'oss',allowed:['devin'],
    roles:{planner:'devin',instructor:'devin',worker:'devin',reviewer:'devin'},
    roleModels:{planner:'swe-2-1',instructor:'swe-2-1',worker:'swe-2-1',reviewer:'swe-2-1'}});
  f.s.setNormalPermission(p.id,{enabled:true,previous:null});
  const {id}=f.s.prepare(p.id,{task:'ordinary private task'});
  const proof=()=>JSON.parse(f.c.q("select proof from attempts where j=? order by rowid desc limit 1",id).proof);
  return {...f,id,proof,sent:()=>sent,run:async()=>{await f.approve(id);return f.terminal(id);}};
}

for(const lasting of [false,true])test('Devin stage transition keeps the original attempt until commit: '+lasting,async t=>{
  let busy=0;
  const f=devinDesk(t,ctx=>{ctx.onContact();return 'ok';});
  const exec=f.c.db.exec.bind(f.c.db);
  f.c.db.exec=sql=>{
    if(sql==='COMMIT'&&(!busy||lasting)&&f.c.q("select a from attempts where j=? and p='instructor' and state='reserved'",f.id)){
      busy++;
      throw Object.assign(Error('fixture busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
    }
    return exec(sql);
  };
  const run=await f.run();
  assert.equal(busy,lasting?4:1);
  assert.equal(run.state,lasting?'held':'completed');
  assert.equal(f.sent(),lasting?1:4);
  assert.equal(f.s.parallelStatus().used,0);
  assert.equal(f.c.q("select state from attempts where j=? and p='planner'",f.id).state,lasting?'rejected':'verified');
});

for(const lasting of [false,true])
test('busy Devin pre-send commit retries only the commit: '+(lasting?'persists':'clears'),async t=>{
  let busy=0,intents=0;
  const f=devinDesk(t,(ctx,n)=>{
    if(n){ctx.onContact();return 'ok';}
    const reader=new DatabaseSync(path.join(f.c.root,'state.sqlite'),{readOnly:true});
    const exec=f.c.db.exec.bind(f.c.db),write=f.c.u.bind(f.c);
    reader.exec('BEGIN;SELECT proof FROM attempts');
    f.c.db.exec=sql=>{
      try{return exec(sql);}catch(error){
        if(sql==='COMMIT'&&reader.isTransaction&&error.errcode===5){
          busy++;
          if(!lasting)reader.exec('ROLLBACK');
        }
        throw error;
      }
    };
    f.c.u=(sql,...args)=>{
      if(sql.startsWith('update attempts set proof=')&&args[0].includes('"state":"contact"'))intents++;
      return write(sql,...args);
    };
    try{ctx.onContact();}finally{reader.close();f.c.db.exec=exec;f.c.u=write;}
    return 'ok';
  });
  const run=await f.run();
  assert.equal(intents,1);assert.equal(busy,lasting?4:1);
  assert.equal(run.state,lasting?'held':'completed');
  assert.equal(f.sent(),lasting?0:4);
  assert.equal(run.spending.calls,lasting?0:4);
  assert.equal(run.spending.unresolved,0);
  const planner=JSON.parse(f.c.q("select proof from attempts where j=? and p='planner'",f.id).proof);
  if(lasting)assert.deepEqual(planner.devinFailure,{role:'planner',code:'dispatch-busy'});
  else assert.equal(planner.dispatches[0].preSendBusyRetries,1);
  assert.equal(f.s.parallelStatus().used,0);
});

for(const code of ['skill-catalog','profile-preflight','broker-failure','broker-release','release-check','scratch-cleanup'])
test('Devin pre-send diagnostic is allowlisted: '+code,async t=>{
  const f=devinDesk(t,()=>{throw Object.assign(Error('private-'+code),{devinCode:code});});
  const run=await f.run();
  assert.equal(run.state,'held');
  assert.equal(f.sent(),0);assert.equal(run.spending.calls,0);
  assert.equal(f.s.parallelStatus().used,0);
  const planner=JSON.parse(f.c.q("select proof from attempts where j=? and p='planner'",f.id).proof);
  assert.deepEqual(planner.devinFailure,{role:'planner',code});
  assert(!JSON.stringify([run,f.proof()]).includes('private-'));
});

test('confirmed Devin empty result remains unreceived and never triggers another send',async t=>{
  const f=devinDesk(t,ctx=>{
    ctx.onContact();
    throw Object.assign(Error('private output'),{devinCode:'provider-empty'});
  });
  const run=await f.run();
  assert.equal(f.sent(),1);
  assert.equal(run.state,'held');
  assert.equal(run.spending.responses,0);
  assert.equal(run.spending.unresolved,1);
  assert.deepEqual(f.proof().devinFailure,{role:'planner',code:'provider-empty'});
  assert.match(run.reason,/最終回答が空/);
  assert(!JSON.stringify([run,f.proof()]).includes('private output'));
});

test('foreign Devin pre-send diagnostic is persisted as unclassified',async t=>{
  const f=devinDesk(t,()=>{throw Object.assign(Error('private-cause'),{devinCode:'foreign'});});
  const run=await f.run();
  assert.equal(run.state,'held');assert.equal(f.sent(),0);
  const planner=JSON.parse(f.c.q("select proof from attempts where j=? and p='planner'",f.id).proof);
  assert.deepEqual(planner.devinFailure,{role:'planner',code:'unclassified'});
  assert(!JSON.stringify([run,f.proof()]).includes('private-cause'));
});

test('normal Codex failure keeps measured tokens separate from an unconfirmed answer',async t=>{
  let late;
  const f=codexDesk(t,(ctx,n)=>{
    ctx.onBeforeContact();ctx.onContact();
    if(n===0){ctx.onUsage({inputTokens:30,outputTokens:5,cachedInputTokens:10});return 'plan';}
    late=ctx.onCodexObservation;
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:7,outputTokens:1}});
    ctx.onCodexObservation({code:'final-ambiguous',text:'discard-me',stderr:'discard-me',usageState:'reported',
      usage:{inputTokens:22,outputTokens:8,cachedInputTokens:3,model:'discard-me',estimatedUSD:17}});
    throw Error('discard-me');
  });
  const run=await f.run();
  assert.equal(run.state,'held');assert.equal(run.stages[1].state,'unknown');
  assert.deepEqual(run.hold,{role:'instructor',code:'result-unconfirmed'});
  assert.equal(f.sent(),2);assert.equal(f.s.parallelStatus().held,1);
  const saved=f.proof(),call=saved.dispatches[0];
  assert.equal(call.state,'contact');assert.equal(call.returnedAt,undefined);
  assert.equal(call.usage.inputTokens,22);
  assert.equal(run.spending.calls,2);assert.equal(run.spending.responses,1);
  assert.equal(run.spending.unresolved,1);assert.equal(run.spending.candidate,null);
  assert.equal(run.spending.inputTokens,52);assert.equal(run.spending.outputTokens,13);
  assert.equal(run.spending.cachedInputTokens,13);assert.equal(run.spending.confirmedJPY,null);
  assert.equal(run.spending.estimatedUSD,null);
  const failure=run.spending.codexFailures[0];
  assert.equal(failure.code,'final-ambiguous');assert.equal(failure.role,'instructor');
  assert.equal(failure.usageState,'reported');assert.equal(failure.inputTokens,22);
  assert.equal(failure.outputTokens,8);assert.equal(failure.cachedInputTokens,3);
  assert.equal(failure.contacted,true);
  assert(!JSON.stringify([saved,run]).includes('discard-me'));
  late({code:'turn-failed',usageState:'reported',usage:{inputTokens:900,outputTokens:700}});
  const again=projectOrchestration(f.c,f.adapters);again.recoverInterrupted();
  assert.deepEqual(f.proof(),saved);assert.deepEqual(again.view(f.id).spending,run.spending);
  await assert.rejects(f.approve(f.id));assert.equal(f.sent(),2);
});

test('only provisional token counts survive an interrupted Codex turn, not a fabricated total',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:21,outputTokens:0,cachedInputTokens:11}});
    ctx.onCodexObservation({code:'stream-error'});
    throw Error('unavailable');
  });
  const {spending}=await f.run();
  assert.equal(spending.inputTokens,null);assert.equal(spending.outputTokens,null);
  assert.equal(spending.unresolved,1);
  const failure=spending.codexFailures[0];
  assert.equal(failure.code,'stream-error');assert.equal(failure.usageState,'partial');
  assert.equal(failure.inputTokens,21);assert.equal(failure.outputTokens,0);
  assert.equal(failure.cachedInputTokens,11);
});

test('Codex preflight errors persist without claiming usage, issuing a call or retaining the lane',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onCodexObservation({code:'config-rejected',usageState:'reported',usage:{inputTokens:12}});
    throw Error('never-store');
  });
  const run=await f.run();
  assert.equal(run.state,'held');assert.equal(run.spending.calls,0);assert.equal(f.sent(),0);
  assert.equal(f.s.parallelStatus().used,0);
  const failure=run.spending.codexFailures[0];
  assert.equal(failure.contacted,false);assert.equal(failure.code,'config-rejected');
  assert.equal(failure.inputTokens,null);assert.equal(failure.usageState,'unavailable');
  assert(!JSON.stringify(run).includes('never-store'));
});

test('invalid counters, foreign codes and metadata cannot become Codex diagnostics',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    ctx.onCodexObservation({code:'private-cause',usageState:'reported',usage:{inputTokens:1,outputTokens:7,cachedInputTokens:50}});
    throw Error('private-cause');
  });
  const run=await f.run();
  assert.equal(run.spending.inputTokens,null);assert.equal(run.spending.outputTokens,null);
  assert.equal(run.spending.codexFailures[0].usageState,'unavailable');
  assert.equal(run.spending.codexFailures[0].code,'transport-error');
  assert(!JSON.stringify([f.proof(),run]).includes('private-cause'));
  const saved=f.proof();
  saved.dispatches[0].approval='different';
  saved.dispatches[0].usage={inputTokens:777,outputTokens:888};
  f.c.u('update attempts set proof=? where j=?',JSON.stringify(saved),f.id);
  const altered=f.s.view(f.id);
  assert.equal(altered.spending.inputTokens,null);
  assert.equal(altered.spending.codexFailures?.length??0,0);
  assert.equal(altered.spending.unresolved,1);
});

test('normal Codex counts and clears each successful observation once, with no stale failure',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    const usage={inputTokens:13,cachedInputTokens:5,outputTokens:7};
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:1}});
    ctx.onCodexObservation({usageState:'reported',usage});ctx.onUsage(usage);return 'ok';
  });
  const run=await f.run();
  assert.equal(run.state,'completed');assert.equal(f.sent(),4);
  assert.equal(run.spending.inputTokens,52);assert.equal(run.spending.cachedInputTokens,20);
  assert.equal(run.spending.outputTokens,28);assert.equal(run.spending.unresolved,0);
  assert.equal(run.spending.codexFailures?.length??0,0);
});

test('a failed commit of the returned Codex response records usage without claiming settlement',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    const usage={inputTokens:0,outputTokens:6,cachedInputTokens:0};
    ctx.onCodexObservation({usageState:'reported',usage});ctx.onUsage(usage);
    const update=f.c.u.bind(f.c);let once=true;
    t.mock.method(f.c,'u',(sql,...args)=>{
      if(once&&sql.startsWith('update attempts set proof=')&&args[0].includes('"state":"returned"')){
        once=false;throw Error('private-database-detail');
      }
      return update(sql,...args);
    });
    return 'must not settle';
  });
  const r=await f.run();
  assert.equal(r.state,'held');assert.equal(r.hold.code,'save-unconfirmed');
  assert.equal(r.spending.codexFailures[0].code,'save-failed');
  assert.equal(r.spending.inputTokens,0);assert.equal(r.spending.outputTokens,6);
  assert.equal(r.spending.unresolved,1);assert.equal(f.s.parallelStatus().held,1);
  assert(!JSON.stringify(f.proof()).includes('private-database-detail'));
});

test('revocation retains the latest counters even if the process reports its failure late',async t=>{
  let ready,finish;
  const started=new Promise(r=>ready=r);
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:9,outputTokens:4}});
    ready();
    return new Promise(r=>{finish=()=>{ctx.onCodexObservation({usageState:'reported',usage:{inputTokens:33,outputTokens:54}});r('late');};});
  });
  await f.approve(f.id);await started;
  f.s.revoke(f.id,{digest:f.s.view(f.id).digest});
  const r=await f.terminal(f.id);
  assert.equal(r.state,'held');assert.equal(r.revoked,true);
  assert.equal(r.spending.unresolved,1);
  assert.equal(r.spending.codexFailures[0].code,'aborted');
  assert.equal(r.spending.codexFailures[0].inputTokens,9);
  assert.equal(r.spending.codexFailures[0].usageState,'partial');
  const snapshot=f.proof();finish();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.proof(),snapshot);assert.equal(f.s.parallelStatus().held,1);
});

test('a missing or foreign terminal usage notification never carries earlier provisional tokens into totals',async t=>{
  const f=codexDesk(t,ctx=>{
    ctx.onContact();ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:9,outputTokens:2}});
    ctx.onCodexObservation({code:'scope-mismatch',usageState:'unavailable'});
    throw Error('unrelated turn');
  });
  const r=await f.run();
  assert.equal(r.spending.inputTokens,null);
  assert.equal(r.spending.codexFailures[0].code,'scope-mismatch');
  assert.equal(r.spending.codexFailures[0].usageState,'unavailable');
  assert.equal(f.proof().dispatches[0].usage,undefined);
});

test('recovery preserves the last scoped Codex usage without accepting a late response',async t=>{
  let start,resume;
  const pending=new Promise(resolve=>start=resolve);
  const f=codexDesk(t,ctx=>{
    ctx.onContact();
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:20,outputTokens:1,stderr:'never-save'}});
    ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:23,outputTokens:3,estimatedUSD:55}});
    start();
    return new Promise(resolve=>{resume=()=>{ctx.onCodexObservation({usageState:'reported',usage:{inputTokens:31,outputTokens:7}});resolve('late');};});
  });
  await f.approve(f.id);await pending;
  const recovery=projectOrchestration(f.c,f.adapters);
  recovery.recoverInterrupted();const snapshot=f.proof();
  resume();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.proof(),snapshot);assert(!JSON.stringify(snapshot).includes('never-save'));
  const r=recovery.view(f.id);
  assert.equal(r.state,'held');assert.equal(r.spending.unresolved,1);assert.equal(r.spending.inputTokens,null);
  const fail=r.spending.codexFailures[0];
  assert.equal(fail.code,'interrupted');assert.equal(fail.inputTokens,23);assert.equal(fail.outputTokens,3);
  assert.equal(fail.usageState,'partial');assert.equal(f.sent(),1);assert.equal(recovery.parallelStatus().held,1);
});

for(const lasting of [false,true])test('busy Codex pre-send commit never repeats the handoff: '+(lasting?'persists':'clears'),async t=>{
  let busy=0,intents=0;
  const f=codexDesk(t,(ctx,n)=>{
    if(n){ctx.onContact();return 'ok';}
    const reader=new DatabaseSync(path.join(f.c.root,'state.sqlite'),{readOnly:true});
    const exec=f.c.db.exec.bind(f.c.db),write=f.c.u.bind(f.c);
    reader.exec('BEGIN;SELECT proof FROM attempts');
    f.c.db.exec=sql=>{
      try{return exec(sql);}catch(error){
        if(sql==='COMMIT'&&reader.isTransaction&&error.errcode===5){
          busy++;
          if(!lasting)reader.exec('ROLLBACK');
        }
        throw error;
      }
    };
    f.c.u=(sql,...args)=>{
      if(sql.startsWith('update attempts set proof=')&&args[0].includes('"state":"contact"'))intents++;
      return write(sql,...args);
    };
    try{ctx.onContact();}finally{reader.close();f.c.db.exec=exec;f.c.u=write;}
    return 'ok';
  });
  const run=await f.run();
  assert.equal(intents,1);assert.equal(busy,lasting?4:1);
  assert.equal(run.state,lasting?'held':'completed');
  assert.equal(run.spending.calls,lasting?0:4);
  assert.equal(run.spending.unresolved,0);assert.equal(f.sent(),lasting?0:4);
  assert.equal(f.s.parallelStatus().used,0);
});

test('a test run cannot change the real Devin profile of this machine',()=>{
  assert.throws(()=>enableNormalDevinWorkspace('00000000-0000-4000-8000-000000000001'),/試験から/);
});
