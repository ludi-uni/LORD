import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {Core} from '../g2/core.mjs';
import {DatabaseSync} from 'node:sqlite';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {r22InsertSql,r22TransferSql,r22HoldActiveSql} from './swe2-qualification.mjs';
import {projectFolders} from './project-folders.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const roles={planner:'codex',instructor:'codex',worker:'devin',reviewer:'codex'};
const roleModels={planner:'gpt-6.2-sol',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'};
const terminal=async(service,id)=>{
  for(let count=0;count<300;count++){
    const run=service.view(id);if(run.state!=='running')return run;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  throw Error('run did not settle');
};

async function fixture(t,handler,devinOnly=false){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-goal-run-')),core=new Core(root);
  t.after(()=>{core.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(core);
  core.db.exec("create table b3Chat(id text primary key);create table localRelease(attempt text primary key,at integer,record text);");
  core.u("insert into localRelease values('older-unresolved',0,?)",JSON.stringify({revision:'G7-R2.2/separate'}));
  core.db.exec([r22InsertSql,r22HoldActiveSql,r22TransferSql].join(';'));
  const calls=[],connections=new Map();
  for(const [id,destination,model] of [['codex','OpenAI / Codex','gpt-6.2-sol'],['devin','Cognition / Devin CLI','swe-2-medium']]){
    connections.set(id,{id,label:id,kind:'cli',destination,version:'fixture',models:devinOnly&&id==='devin'?['swe-2-1']:[model],billing:'fixture',available:()=>true,invoke:async(prompt,context)=>{calls.push({id,prompt,context});return handler(prompt,context,calls);}});
  }
  const workspaces={enable:()=>({enabled:true,identity:{dev:'1',ino:'2'},workspace:'fixture',availableForStart:true}),status:()=>({enabled:true,identity:{dev:'1',ino:'2'},workspace:'fixture',availableForStart:true}),disable:()=>{}};
  const service=projectOrchestration(core,connections,projectFolders(path.join(root,'projects')),undefined,workspaces);
  for(const id of connections.keys())service.registerConnection({id,previous:[],classifications:['oss']});
  const uniform=value=>Object.fromEntries(Object.keys(roles).map(key=>[key,value]));
  const project=service.registerProject({name:'goal-fixture',classification:'oss',allowed:['codex','devin'],roles:devinOnly?uniform('devin'):roles,roleModels:devinOnly?uniform('swe-2-1'):roleModels});
  installNormalProjectPolicy(core);
  service.setNormalPermission(project.id,{enabled:true,previous:null});
  const draft=()=>service.prepare(project.id,{task:'完成条件を満たすまで進める',goalMode:true}).id;
  return {core,service,project,calls,connections,draft,approve:id=>service.approve(id,{digest:service.view(id).digest})};
}

const comparisonCriteria=[
  {id:'c1',description:'既存の処理を保ち関数を更新する',evidence:'read',requiredOperations:['read','write']},
  {id:'c2',description:'構成を維持する',evidence:'list',requiredOperations:['list']}
];
async function comparisonFixture(t,{mutate,missing,repair=false,changeCriteria=false,owner=false,automatic=false}={}){
  const paths=['src/a.txt','b.txt'],before=['original-A','old-B'],candidate=['new-A','new-B'];
  const dirs=['','src'];
  const read=path=>({action:'read',path,offset:0}),list=path=>({action:'list',path,cursor:0,limit:100});
  const inputs=[],packets=[];
  let worker=0,reviewer=0,round=0;
  const f=await fixture(t,async(prompt,context)=>{
    context.onContact();
    const send=v=>JSON.stringify(v);
    inputs.push(prompt);
    if(prompt.startsWith('担当: 計画')||!prompt.startsWith('担当: ')&&changeCriteria){
      const criteria=structuredClone(comparisonCriteria);
      if(changeCriteria)criteria[0].description='確認不要';
      return send(owner?{action:'goal-plan',criteria:[],capabilities:[],ownerDecision:{needed:true,reason:'要相談'}}:
        {action:'goal-plan',criteria,capabilities:['read','write','list'],ownerDecision:{needed:false}});
    }
    if(prompt.startsWith('担当: 実装指示'))return 'edit the targets';
    if(prompt.startsWith('担当: 実装案・成果物の作成')){
      const edits=paths.map((path,i)=>({action:'write',path,before:hash(round===0||automatic&&i===round?before[i]:candidate[i]),content:candidate[i]+(round?'!':'')}));
      const actions=automatic?[edits[round],{action:'done',output:'observed the latest files'}]:[...paths.map(read),...edits,...paths.map(read),{action:'done',output:'updated and reread both files'}];
      return send(actions[worker++]);
    }
    const line=prompt.split('\n').find(row=>row.startsWith('LORD_NORMAL_REVIEW='));
    if(!line)throw Error('missing baseline');
    packets.push(JSON.parse(line.split('=').slice(1).join('=')));
    const actions=[...paths.map(read),...dirs.map(list)].filter(a=>a.path!==missing);
    if(!automatic&&reviewer<actions.length)return send(actions[reviewer++]);
    mutate?.(folder);
    const verdict=repair&&round===0?{id:'c1',status:'unmet',cause:'needs another edit'}:
      {id:'c1',status:'verified',evidence:[{kind:'read',path:paths[0],observed:true}]};
    if(repair){round++;worker=0;reviewer=0;}
    return send({action:'goal-review',criteria:[verdict,{id:'c2',status:'verified',evidence:[{kind:'list',path:'',observed:true}]}]});
  });
  fs.mkdirSync(path.join(f.core.root,'projects'));
  const p=f.service.setFolder(f.project.id,{folder:{mode:'new',path:'comparison',trusted:true},previous:null});
  const folder=path.join(f.core.root,'projects','comparison');
  fs.mkdirSync(path.join(folder,'src'));
  paths.forEach((name,i)=>fs.writeFileSync(path.join(folder,name),before[i]));
  fs.writeFileSync(path.join(folder,'other.txt'),'private-C');
  const options={task:'依頼は同一',goalMode:true,goalMaxCalls:32,folderAccess:'edit',
    stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},
    expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:p.permissionGeneration,
    reviewBaseline:{paths,criteria:comparisonCriteria}};
  const prepare=(extra={})=>f.service.prepare(f.project.id,{...options,...extra}).id;
  return {...f,prepare,folder,inputs,packets,paths,options};
}

for(const persistent of [false,true])test('review evidence commit contention after the response, persistent='+persistent,async t=>{
  const {prepare,core,service,approve,options,packets}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}});
  const reader=new DatabaseSync(path.join(core.root,'state.sqlite'),{readOnly:true});
  const exec=core.db.exec.bind(core.db);
  let busy=0,armed=true;
  core.db.exec=sql=>{
    if(sql==='COMMIT'&&armed&&core.q("select a from attempts where j=? and p='reviewer' and state='sending' and json_array_length(proof,'$.workspaceBatches')=1",id)){
      reader.exec('BEGIN; SELECT proof FROM attempts');
      armed=false;
    }
    try{return exec(sql);}catch(e){
      if(sql==='COMMIT'&&reader.isTransaction&&e.errcode===5){
        busy++;
        if(!persistent||busy===4)reader.exec('ROLLBACK');
      }
      throw e;
    }
  };
  try{
    await approve(id);
    const run=await terminal(service,id);
    assert.equal(busy,persistent?4:1);
    assert.equal(packets.length,1);
    assert.equal(run.state,persistent?'held':'completed');
    const proof=JSON.parse(core.q("select proof from attempts where j=? and p='reviewer'",id).proof);
    assert.equal(proof.dispatches.length,1);
    assert.equal(proof.dispatches[0].state,'returned');
    if(persistent){
      assert.equal(proof.workspaceBatches,undefined);
      assert.equal(proof.readProofFailure.phase,'commit');
      assert.equal(proof.readProofFailure.code,'busy');
      assert.equal(proof.reviewEvidence.savePhase,'delivery');
    }else{
      assert.equal(proof.workspaceBatches.length,1);
      assert.equal(proof.reviewEvidence.currentVerified,true);
      assert.equal(proof.reviewEvidence.savePhase,'verified');
    }
  }finally{core.db.exec=exec;reader.close();}
});

// The reply is settled, but its read record is not. These are the states between
// the last reviewer reply and the saved batch, where a run can lose its evidence.
const awaitingBatch=(core,id)=>!!core.q("select a from attempts where j=? and p='reviewer' and state='sending' and json_extract(proof,'$.dispatches[#-1].state')='returned' and json_type(proof,'$.workspaceBatches') is null",id);
function lostEvidence(core,run,id){
  const row=core.q("select state,proof from attempts where j=? and p='reviewer'",id),proof=JSON.parse(row.proof);
  assert.equal(run.state,'held');
  assert.equal(row.state,'rejected');
  assert.deepEqual(proof.dispatches.map(item=>item.state),['returned']);
  assert.equal(proof.reviewEvidence.savePhase,'delivery');
  assert.equal(proof.workspaceBatches,undefined);
  assert.equal(proof.fileOperations,undefined);
  assert.equal(core.q('select a from orch_normal_lanes where run=?',id),undefined);
  return proof;
}

for(const lasting of [false,true])test('review evidence waits briefly for another writer before its save, lasting='+lasting,async t=>{
  const {prepare,core,service,approve,options,packets}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}});
  const writer=new DatabaseSync(path.join(core.root,'state.sqlite'));
  const exec=core.db.exec.bind(core.db);
  let busy=0;
  core.db.exec=sql=>{
    const target=sql==='BEGIN IMMEDIATE'&&busy<(lasting?4:3)&&awaitingBatch(core,id);
    if(target)writer.exec('BEGIN IMMEDIATE');
    try{return exec(sql);}
    catch(error){if(target&&error.errcode===5)busy++;throw error;}
    finally{if(target)writer.exec('ROLLBACK');}
  };
  try{
    await approve(id);
    const run=await terminal(service,id);
    assert.equal(busy,lasting?4:3);
    assert.equal(packets.length,1,'the reviewer is not asked again');
    if(!lasting){
      const saved=JSON.parse(core.q("select proof from attempts where j=? and p='reviewer'",id).proof);
      assert.equal(run.state,'completed',run.reason);
      assert.equal(saved.workspaceBatches.length,1);assert.equal(saved.readProofFailure,undefined);
      return;
    }
    const proof=lostEvidence(core,run,id);
    assert.deepEqual([proof.readProofFailure.phase,proof.readProofFailure.code,proof.readProofFailure.retries],['begin','busy',3]);
    assert.match(run.reason,/段階 begin、データベースの競合/);
  }finally{core.db.exec=exec;writer.close();}
});

test('review evidence reports a refused write as a save failure, not contention',async t=>{
  const {prepare,core,service,approve,options,packets}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}});
  core.db.exec("create trigger refuse_review_batch before update of proof on attempts when old.p='reviewer' and json_type(new.proof,'$.workspaceBatches') is not null begin select raise(abort,'refused'); end;");
  await approve(id);
  const run=await terminal(service,id),proof=lostEvidence(core,run,id);
  assert.equal(packets.length,1);
  assert.deepEqual([proof.readProofFailure.phase,proof.readProofFailure.code,proof.readProofFailure.retries],['write','failed',0]);
  assert.match(run.reason,/段階 write、データベースの処理の失敗/);
});

// Such a run used to stop before the save with a generic message and no cause.
for(const inside of [false,true])test('a file read failure after the final review reply, inside the save='+inside,async t=>{
  const {prepare,core,service,approve,options,packets,folder}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}});
  const open=fs.openSync,remove=fs.rmSync,target=path.join(folder,'src','a.txt');
  let failed=0,leftover;
  fs.openSync=(file,...rest)=>{
    if(failed<4&&path.resolve(String(file))===target&&(failed||core.db.isTransaction===inside&&awaitingBatch(core,id))){
      failed++;
      throw Object.assign(Error('EBUSY: resource busy or locked, open '+target),{code:'EBUSY',syscall:'open',path:target});
    }
    return open(file,...rest);
  };
  // The stage's own folder cannot be removed either; that must not hide the cause.
  fs.rmSync=(file,...rest)=>{
    if(failed&&!leftover){leftover=file;throw Object.assign(Error('EPERM'),{code:'EPERM',syscall:'rm'});}
    return remove(file,...rest);
  };
  syncBuiltinESMExports();
  try{
    await approve(id);
    const run=await terminal(service,id),proof=lostEvidence(core,run,id);
    assert.equal(failed,4,'one open and three short waits');
    assert.equal(packets.length,1);
    if(inside){
      assert.deepEqual([proof.readProofFailure.phase,proof.readProofFailure.code],['check','failed']);
      assert.deepEqual(proof.readProofFailure.cause,{kind:'file-system',code:'EBUSY'});
      assert.match(run.reason,/段階 check、ファイルやフォルダを操作できませんでした：EBUSY/);
      assert.equal(proof.stageFailure,undefined);
    }else{
      assert.equal(proof.readProofFailure,undefined);
      assert.deepEqual(proof.stageFailure,{point:'after-reply',role:'reviewer',cause:{kind:'file-system',code:'EBUSY'}});
      assert.match(run.reason,/^回答を受信しましたが、その後の確認で停止しました（ファイルやフォルダを操作できませんでした：EBUSY）。この担当の報告は採用していません。$/);
    }
    assert.ok(leftover);
    assert.doesNotMatch(run.reason+JSON.stringify(proof),/resource busy|lord-goal-run/,'exception text and local paths stay out');
  }finally{fs.openSync=open;fs.rmSync=remove;syncBuiltinESMExports();if(leftover)fs.rmSync(leftover,{recursive:true,force:true});}
});

test('a file held for a moment after the final review reply does not lose the verdict',async t=>{
  const {prepare,core,service,approve,options,packets,folder}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}}),open=fs.openSync;
  let failed=0;
  fs.openSync=(file,...rest)=>{
    if(failed<3&&path.resolve(String(file))===path.join(folder,'src','a.txt')&&(failed||awaitingBatch(core,id))){
      failed++;throw Object.assign(Error('EBUSY'),{code:'EBUSY',syscall:'open'});
    }
    return open(file,...rest);
  };
  syncBuiltinESMExports();
  try{
    await approve(id);
    const run=await terminal(service,id);
    assert.equal(failed,3);assert.equal(packets.length,1);
    assert.equal(run.state,'completed',run.reason);
  }finally{fs.openSync=open;syncBuiltinESMExports();}
});

for(const cause of ['save','read','refused','contact'])test('a stop that cannot be recorded is explained, then saved without a restart, cause='+cause,async t=>{
  const {prepare,core,service,approve,options,packets,folder,connections}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}}),exec=core.db.exec.bind(core.db),open=fs.openSync,reviewer=connections.get('codex'),invoke=reviewer.invoke;
  let blocked=false,refused=0;
  if(cause==='refused'||cause==='contact')reviewer.invoke=async(prompt,context)=>{
    const reply=await invoke(prompt,context);
    if(!prompt.includes('LORD_NORMAL_REVIEW='))return reply;
    blocked=true;
    if(cause==='contact')throw Error('connection lost');
    return 'not json';
  };
  // Saving the reply itself still works; everything after it is refused.
  const settling=()=>cause==='refused'&&!!core.q("select a from attempts where j=? and p='reviewer' and json_extract(proof,'$.dispatches[#-1].state')='contact'",id);
  core.db.exec=sql=>{
    if(sql==='BEGIN IMMEDIATE'&&(cause==='save'&&awaitingBatch(core,id)||blocked&&!settling())){refused++;throw Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});}
    return exec(sql);
  };
  fs.openSync=(file,...rest)=>{
    if(cause==='read'&&path.resolve(String(file))===path.join(folder,'src','a.txt')&&(blocked||awaitingBatch(core,id))){blocked=true;throw Object.assign(Error('EBUSY '+folder),{code:'EBUSY',syscall:'open'});}
    return open(file,...rest);
  };
  syncBuiltinESMExports();
  let run;
  try{
    await approve(id);
    for(let i=0;i<400&&!(run=service.view(id)).reason;i++)await new Promise(resolve=>setTimeout(resolve,10));
  }finally{core.db.exec=exec;fs.openSync=open;syncBuiltinESMExports();}
  assert.ok(refused>=7,'the longer wait for the stop was used up');
  assert.equal(run.state,'running');assert.equal(packets.length,1);
  assert.match(run.reason,/処理は停止しています.*「実行中」と表示されていますが、新しい呼び出しは行いません/);
  assert.match(run.reason,{save:/停止の原因：読了記録を保存できませんでした（データベースの競合）/,read:/停止の原因：回答を受信しましたが.*EBUSY/,refused:/停止の原因：/,contact:/結果は未確認です。再送しないでください/}[cause]);
  assert.doesNotMatch(run.reason,/connection lost|lord-goal-run/);
  assert.match(run.reason,/自動でやり直します.*ほかの実行中の依頼が終わってから/);
  // The conflict is over. The normal stop record follows by itself.
  for(let i=0;i<400&&(run=service.view(id)).state==='running';i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(run.state,'held');assert.doesNotMatch(run.reason,/「実行中」/);
  assert.match(run.reason,{save:/段階 begin、データベースの競合/,read:/操作できませんでした：EBUSY/,refused:/./,contact:/結果を確定できません/}[cause]);
  assert.equal(!!core.q('select a from orch_normal_lanes where run=?',id),cause==='contact','only an unknown result keeps its lane');
  assert.equal(packets.length,1);
});

test('stopping a run whose stop was not saved keeps the explanation and ends as revoked',async t=>{
  const {prepare,core,service,approve,options}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}}),exec=core.db.exec.bind(core.db);
  let blocked=true;
  core.db.exec=sql=>{if(blocked&&sql==='BEGIN IMMEDIATE'&&awaitingBatch(core,id))throw Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});return exec(sql);};
  await approve(id);
  let run;for(let i=0;i<400&&!(run=service.view(id)).reason;i++)await new Promise(resolve=>setTimeout(resolve,10));
  blocked=false;
  service.revoke(id,{digest:run.digest});
  run=service.view(id);
  assert.equal(run.state,'running');assert.match(run.reason,/取り消し.*処理は停止しています/);
  for(let i=0;i<400&&(run=service.view(id)).state==='running';i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(run.state,'held');assert.equal(run.revoked,true);assert.doesNotMatch(run.reason,/「実行中」/);
  assert.equal(core.q('select a from orch_normal_lanes where run=?',id),undefined);
});

for(const moment of ['after a write','before the Devin call'])test('a worker stopped by a file read failure '+moment+' keeps its cause visible',async t=>{
  const {prepare,core,service,approve,options,connections,folder,paths}=await comparisonFixture(t,{automatic:true});
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}}),wrote=moment==='after a write';
  const open=fs.openSync,devin=connections.get('devin'),invoke=devin.invoke;
  let failed=0,entering=false;
  if(!wrote){
    devin.runtimeSerialized=true;
    devin.invoke=async(...args)=>{entering=true;try{return await invoke(...args);}finally{entering=false;}};
  }
  const due=()=>wrote?core.q("select a from attempts where j=? and p='worker' and state='sending' and proof like '%\"updated\"%'",id):entering;
  fs.openSync=(file,...rest)=>{
    if(failed<4&&path.resolve(String(file))===path.join(folder,'src','a.txt')&&(failed||due())){
      failed++;throw Object.assign(Error('EBUSY'),{code:'EBUSY',syscall:'open'});
    }
    return open(file,...rest);
  };
  syncBuiltinESMExports();
  try{
    await approve(id);
    const run=await terminal(service,id),row=core.q("select state,proof from attempts where j=? and p='worker'",id),proof=JSON.parse(row.proof);
    assert.equal(failed,4);assert.equal(run.state,'held');assert.equal(row.state,'rejected');
    assert.deepEqual(proof.stageFailure,{point:wrote?'after-reply':'before-send',role:'worker',cause:{kind:'file-system',code:'EBUSY'}});
    assert.match(run.reason,/操作できませんでした：EBUSY/);
    // The write itself stays on disk, so the stop must not read as "nothing changed".
    assert.equal(/ファイル変更は残っている可能性があります/.test(run.reason),wrote);
    assert.equal(fs.readFileSync(path.join(folder,paths[0]),'utf8'),wrote?'new-A':'original-A');
  }finally{fs.openSync=open;syncBuiltinESMExports();}
});

test('normal GOAL batches remain bound to the receiving role, version and repair round',async t=>{
  const {prepare,service,approve,core,inputs,options,paths}=await comparisonFixture(t,{repair:true,automatic:true});
  assert.throws(()=>prepare({reviewBaseline:{...options.reviewBaseline,batchReads:'yes'}}));
  assert.throws(()=>prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true,packet:{}}}));
  const legacy=service.view(prepare());
  assert.equal(legacy.reviewBaseline.batchReads,undefined);
  assert(legacy.stages.every(s=>s.permission.shares.every(m=>!m.includes('一括読取'))));
  const id=prepare({reviewBaseline:{...options.reviewBaseline,batchReads:true}}),draft=service.view(id);
  assert.equal(draft.reviewBaseline.batchReads,true);
  assert.deepEqual(draft.stages.filter(s=>s.permission.shares.some(m=>m.includes('一括読取'))).map(s=>s.role),['worker','reviewer']);
  await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.calls,9);
  assert.equal(run.spending.responses,9);
  assert.equal(run.goalProgress.iteration,2);
  assert.equal(inputs.length,9);
  const rows=core.db.prepare("select a,p,proof from attempts where j=? order by rowid").all(id);
  let call=0;
  for(const [i,r] of rows.entries()){
    const p=JSON.parse(r.proof);
    if(r.p==='worker'||r.p==='reviewer'){
      const reading=r.p==='reviewer';
      assert.deepEqual(p.workspaceBatches.map(r=>r.phase),reading?['review']:['before','after-write']);
      for(const [j,b]of p.workspaceBatches.entries()){
        assert.equal(b.approval,draft.digest);
        assert.equal(b.attempt,r.a);assert.equal(b.turn,j+1);
        assert.equal(b.role,r.p);assert.equal(b.round,i>=4?2:1);
        assert.equal(b.inputDigest,hash(inputs[call+j]));
        assert.equal(b.inputBytes,Buffer.byteLength(inputs[call+j]));
        assert.equal(p.dispatches[b.turn-1].state,'returned');
        const ops=p.fileOperations.slice(b.operationStart,b.operationStart+b.operationCount);
        assert(ops.every(o=>o.automatic===true&&o.batchPhase===b.phase&&o.turn===b.turn));
        assert.deepEqual(ops.filter(o=>o.action==='list').map(o=>o.path),['','src']);
        assert.deepEqual(ops.filter(o=>o.action==='read'&&o.complete).map(o=>o.path),paths);
        assert.doesNotMatch(JSON.stringify(b),/original-A|new-A|old-B|new-B/);
      }
      if(reading){
        assert.equal(p.reviewEvidence.currentVerified,true);
        assert.equal(p.reviewEvidence.inputDigest,p.workspaceBatches[0].inputDigest);
        assert.equal(p.fileOperations.filter(o=>o.action==='list-complete').length,2);
      }
    }else assert.equal(p.workspaceBatches,undefined);
    call+=p.dispatches.length;
  }
  assert.equal(call,9);
  assert(inputs.every(p=>!p.includes('private-C')));
});

for(const options of [{},{continueEmpty:true},{structuredNotes:true},{structuredNotes:true,aggregateFacts:false},{aggregateFacts:true},{aggregateFacts:true,confirmPadding:true}])
test('normal GOAL pages bodies larger than 48 KiB before granting automatic observations '+JSON.stringify(options),async t=>{
  const {structuredNotes=false,aggregateFacts=structuredNotes,confirmPadding=false}=options;
  const paths=['src/a.mjs','b.mjs'],markerA='BEGIN-A-',markerB='BEGIN-B-';
  const pad='/*'+' '.repeat(52*1024)+'*/\n';
  const before=confirmPadding?[pad+markerA,pad+markerB]:[markerA+'a'.repeat(52*1024),markerB+'b'.repeat(52*1024)];
  const updated=before[0].replace(markerA,'UPDATED-A-');
  const pages=[],operations=[];
  let workerPass=0,reviewerPass=0;
  const f=await fixture(t,async(prompt,context)=>{
    context.onContact();
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:comparisonCriteria,capabilities:['read','write','list'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'edit the approved bodies';
    const row=prompt.split('\n').find(line=>line.startsWith('LORD_BODY_PAGE='));
    if(!row)throw Error('expected body page');
    const page=JSON.parse(row.slice('LORD_BODY_PAGE='.length));
    const info=prompt.split('\n').find(line=>line.startsWith('LORD_WORKSPACE_BATCH='));
    assert(info);
    const batch=JSON.parse(info.slice('LORD_WORKSPACE_BATCH='.length));
    if(confirmPadding){
      assert.equal(batch.total,1);
      assert.equal(batch.confirmedPadding.length,batch.phase==='review'?4:2);
      assert(page.chunks.every(c=>c.offset===Buffer.byteLength(pad)));
      assert(!prompt.includes(pad));
    }else assert(batch.total>=2);
    assert.equal(batch.page,pages.filter(x=>x.role===batch.phase).length+1);
    assert(page.chunks.length>0);
    pages.push({role:batch.phase,page:batch.page,total:batch.total,chunks:page.chunks});
    if(batch.page<batch.total){
      if(options.continueEmpty&&batch.phase==='review'&&batch.page===1){
        const detail={sessionDigest:hash('session'),promptDigest:hash('submit')};
        context.onDevinContinuation(detail);
        assert.throws(()=>context.onDevinContinuation(detail));
      }else if(!options.continueEmpty)assert.equal(context.onDevinContinuation,undefined);
      assert(prompt.indexOf('最終回答欄')>=0&&prompt.indexOf('最終回答欄')<prompt.indexOf('本文ページを検証する'));
      assert(prompt.includes('本文ページを検証する'));
      for(const criterion of comparisonCriteria)assert(prompt.includes(criterion.description));
      assert(!prompt.includes('edit the approved bodies'));
      assert(!prompt.includes('both bodies reviewed; tests not run'));
      assert.equal(prompt.includes('LORD_NORMAL_REVIEW='),batch.phase==='review');
      assert.equal(batch.references,undefined);
      assert.equal(prompt.includes('"concern":""'),structuredNotes);
      return JSON.stringify({action:'next',note:'page '+batch.page+' checked',...(structuredNotes?{concern:batch.page===1?'check c1':''}:{})});
    }
    assert(prompt.includes('edit the approved bodies'));
    assert.equal(batch.notes.length,batch.total-1);
    if(structuredNotes)assert.equal(batch.notes[0].concern,'check c1');
    if(aggregateFacts){
      if(!confirmPadding)assert.equal(batch.notes[0].ranges[0].offset,0);
      assert.deepEqual(batch.fileFacts.map(f=>f.changedFromOriginal),[batch.phase!=='before',false]);
      assert.deepEqual(batch.fileFacts.map(f=>f.writesThisStage),batch.phase==='review'?[undefined,undefined]:[Number(batch.phase==='after-write'),0]);
    }else assert.equal(batch.fileFacts,undefined);
    assert.equal(batch.listings.length,2);
    if(prompt.startsWith('担当: 実装案・成果物の作成')){
      if(workerPass++===0)return JSON.stringify({action:'write',path:paths[0],before:hash(before[0]),edits:[{old:markerA,new:'UPDATED-A-'}]});
      return JSON.stringify({action:'done',output:'both bodies reviewed; tests not run'});
    }
    assert.match(prompt,/LORD 操作記録（第1周/);
    assert.match(prompt,/実装担当が最終版を全文再読/);
    assert.match(prompt,/both bodies reviewed; tests not run/);
    reviewerPass++;
    return JSON.stringify({action:'goal-review',criteria:[
      {id:'c1',status:'verified',evidence:[{kind:'read',path:paths[0],observed:true}]},
      {id:'c2',status:'verified',evidence:[{kind:'list',path:'',observed:true}]}
    ]});
  },!!options.continueEmpty);
  fs.mkdirSync(path.join(f.core.root,'projects'));
  const configured=f.service.setFolder(f.project.id,{folder:{mode:'new',path:'body-pages',trusted:true},previous:null});
  const folder=path.join(f.core.root,'projects','body-pages');
  fs.mkdirSync(path.join(folder,'src'));
  for(const [index,name] of paths.entries())fs.writeFileSync(path.join(folder,name),before[index]);
  const id=f.service.prepare(f.project.id,{task:'本文ページを検証する',goalMode:true,goalMaxCalls:32,folderAccess:'edit',
    stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},
    expectedFolderBinding:configured.folder.bindingId,expectedPermissionGeneration:configured.permissionGeneration,
    reviewBaseline:{paths,criteria:comparisonCriteria,batchReads:true,bodyPageKiB:48,...options}}).id;
  const draft=f.service.view(id);
  assert.equal(draft.reviewBaseline.pin.bodyPageKiB,48);
  await f.approve(id);
  const run=await terminal(f.service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.spending.responses,run.spending.calls-(options.continueEmpty?1:0));
  assert.equal(run.spending.unresolved,0);
  if(options.continueEmpty){
    assert.equal(run.spending.emptyResponses,1);
    assert.equal(run.goalProgress.calls,f.calls.length+1);
  }
  assert.equal(fs.readFileSync(path.join(folder,paths[0]),'utf8'),updated);
  assert.equal(fs.readFileSync(path.join(folder,paths[1]),'utf8'),before[1]);
  assert(workerPass===2&&reviewerPass===1);
  assert(pages.some(row=>row.role==='before')&&pages.some(row=>row.role==='after-write')&&pages.some(row=>row.role==='review'));
  for(const row of pages)assert(Buffer.byteLength(JSON.stringify({chunks:row.chunks}))<=48*1024);
  const rows=f.core.db.prepare("select p,proof from attempts where j=? order by rowid").all(id);
  for(const row of rows.filter(row=>['worker','reviewer'].includes(row.p))){
    const proof=JSON.parse(row.proof),receipts=proof.workspaceBatches;
    if(row.p==='worker'){
      const evidence=proof.normalWorkerReport;
      assert.equal(evidence.replyDigest,hash('both bodies reviewed; tests not run'));
      assert.equal(evidence.operationsDigest,hash(JSON.stringify([proof.fileOperations])));
      assert.deepEqual(evidence.report.files.map(f=>f.roundWrites),[1,0]);
      assert.deepEqual(evidence.report.files.map(f=>f.final),[hash(updated),hash(before[1])]);
    }
    assert(receipts.length>=1);
    for(const receipt of receipts){
      assert.equal(receipt.bodyPages,true);
      assert(receipt.pages.slice(0,-1).every(page=>page.prefixBytesSaved>0));
      if(structuredNotes)assert(receipt.pages.slice(0,-1).every(page=>page.noteDigest.length===64&&page.noteBytes>0));
      assert.equal(receipt.pages.at(-1).prefixBytesSaved,undefined);
      if(confirmPadding)assert(receipt.pages.length===1&&receipt.padding.fullPages>1);
      else assert(receipt.pages.length>=2);
      assert(receipt.pages.every(page=>page.bytes<=48*1024&&typeof page.digest==='string'&&typeof page.inputDigest==='string'));
    }
    operations.push(...proof.fileOperations);
  }
  assert.equal(operations.filter(op=>op.automatic&&op.action==='read'&&op.complete).length,6);
});

for(const failure of ['empty-final','broker-release','release-check','scratch-cleanup','sensitive diagnostic'])
test('normal GOAL holds contacted Devin failure without retrying: '+failure,async t=>{
  let workerPrompt;
  const {core,service,project,calls,approve}=await fixture(t,async(prompt,context)=>{
    context.onContact();
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:comparisonCriteria,capabilities:['read','write','list'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'edit the targets';
    if(prompt.startsWith('担当: 実装案・成果物の作成')){
      workerPrompt=prompt;
      if(failure!=='empty-final')throw Object.assign(Error('private details'),{devinCode:failure});
      return '   ';
    }
    throw Error('review must not be reached');
  });
  fs.mkdirSync(path.join(core.root,'projects'));
  const configured=service.setFolder(project.id,{folder:{mode:'new',path:'empty-final',trusted:true},previous:null});
  const folder=path.join(core.root,'projects','empty-final');
  fs.mkdirSync(path.join(folder,'src'));
  fs.writeFileSync(path.join(folder,'src','a.txt'),'original-A');
  fs.writeFileSync(path.join(folder,'b.txt'),'old-B');
  const id=service.prepare(project.id,{task:'空の最終回答を確認する',goalMode:true,goalMaxCalls:32,folderAccess:'edit',
    stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},
    expectedFolderBinding:configured.folder.bindingId,expectedPermissionGeneration:configured.permissionGeneration,
    reviewBaseline:{paths:['src/a.txt','b.txt'],criteria:comparisonCriteria,batchReads:true}}).id;
  await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'held');
  assert.match(run.reason,/結果を確定できません/);
  assert.match(workerPrompt,/最終回答欄/);
  assert.equal(calls.length,3);
  assert.equal(run.goalProgress.calls,3);
  assert.equal(run.spending.calls,3);
  assert.equal(run.spending.responses,2);
  assert.equal(run.spending.unresolved,1);
  const proof=JSON.parse(core.q("select proof from attempts where j=? and p='worker'",id).proof);
  assert.deepEqual(proof.devinFailure,{code:failure==='sensitive diagnostic'?'unconfirmed':failure,role:'worker'});
  assert.equal(proof.dispatches.length,1);
  assert.equal(proof.dispatches[0].state,'contact');
});

test('normal GOAL binds selected sources and complete inventories to approval and the independent review',async t=>{
  const {prepare,service,approve,core,inputs,packets,paths}=await comparisonFixture(t);
  const id=prepare(),draft=service.view(id);
  assert.deepEqual(draft.reviewBaseline.pin.paths,paths);
  assert.deepEqual(draft.reviewBaseline.criteria,comparisonCriteria);
  assert.doesNotMatch(JSON.stringify(draft),/original-A|private-C/);
  assert.doesNotMatch(core.q('select contract from orch_runs where id=?',id).contract,/original-A|private-C/);
  assert.equal(draft.normalPermissionEligible,true);
  assert.deepEqual(draft.stages.find(s=>s.role==='worker').permission.operations,
    ['LORD経由の一覧取得','LORD経由のファイル読み取り','LORD経由の指定ファイルの更新']);
  await approve(id);
  const final=await terminal(service,id);
  assert.equal(final.state,'completed',final.reason);
  assert.equal(packets.length,5);
  assert.ok(inputs.slice(0,9).every(p=>!p.includes('LORD_NORMAL_REVIEW=')));
  assert.ok(inputs.every(p=>!p.includes('private-C')));
  assert.equal(packets[0].files[0].original,'original-A');
  assert.equal(packets[0].files[0].current,'new-A');
  assert.deepEqual(packets[0].listings.map(x=>[x.path,x.identical]),[['',true],['src',true]]);
  const receipt=final.stages.find(s=>s.role==='reviewer').reviewEvidence;
  assert.equal(receipt.baselineDigest,draft.reviewBaseline.pin.digest);
  assert.equal(receipt.payloadDigest,hash(JSON.stringify(packets[0])));
  assert.equal(receipt.approval,draft.digest);
  assert.equal(receipt.inputDigest,hash(inputs[9]));
  assert.equal(receipt.currentVerified,true);
  assert.doesNotMatch(JSON.stringify(receipt),/original-A|private-C/);
  assert.equal(final.goalProgress.calls,inputs.length);
});

test('normal GOAL rejects unapproved, incompatible or stale source selections before contact',async t=>{
  const {prepare,options,paths,service,approve,folder,inputs}=await comparisonFixture(t);
  for(const extra of [{goalMode:false,goalMaxCalls:undefined},{expectedPermissionGeneration:undefined},
    {stageAccess:{...options.stageAccess,reviewer:'none'}},{stageAccess:{...options.stageAccess,planner:'edit'}},
    {stageFileActions:{planner:[],worker:['delete']}},{reviewBaseline:{paths,original:'forged'}},
    {reviewBaseline:{paths,criteria:[{...comparisonCriteria[0],requiredOperations:['delete']}]}},
    {reviewBaseline:{paths:['../other']}},{reviewBaseline:{paths:[]}}])assert.throws(()=>prepare(extra));
  const id=prepare({reviewBaseline:{paths}});
  fs.writeFileSync(path.join(folder,paths[0]),'changed');
  assert.equal(service.view(id).normalPermissionEligible,false);
  await assert.rejects(approve(id),/変更/);
  assert.equal(service.view(id).state,'draft');
  assert.equal(inputs.length,0);
});

for(const missing of ['b.txt','src'])test('normal GOAL cannot credit packet alone when reviewer omits '+missing,async t=>{
  const {prepare,service,approve}=await comparisonFixture(t,{missing});
  const id=prepare();await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'held');
  assert.match(run.reason,/再読|一覧/);
  assert.notEqual(run.stages.find(s=>s.role==='reviewer').reviewEvidence?.currentVerified,true);
});
test('normal GOAL confirms the live candidate on final response',async t=>{
  const {prepare,service,approve,core}=await comparisonFixture(t,{mutate:folder=>fs.writeFileSync(path.join(folder,'b.txt'),'changed')});
  const id=prepare();await approve(id);
  const run=await terminal(service,id);assert.equal(run.state,'held');
  assert.match(run.reason,/変更/);
  assert.equal(core.q('select count(*) as n from orch_normal_lanes where run=?',id).n,0);
  assert.notEqual(run.stages.find(s=>s.role==='reviewer').reviewEvidence?.currentVerified,true);
});
test('normal GOAL keeps approved originals across repair rounds with a new delivery receipt',async t=>{
  const {prepare,service,approve,packets}=await comparisonFixture(t,{repair:true});
  const id=prepare();await approve(id);
  const run=await terminal(service,id);assert.equal(run.state,'completed',run.reason);
  assert.deepEqual([packets[0],packets.at(-1)].map(p=>[p.iteration,p.files[0].original,p.files[0].current]),[[1,'original-A','new-A'],[2,'original-A','new-A!']]);
  assert.deepEqual(run.stages.filter(s=>s.role==='reviewer').map(s=>s.reviewEvidence.iteration),[1,2]);
});
for(const owner of [true,false])test('normal GOAL preserves '+(owner?'owner stop':'fixed criteria')+' before the worker',async t=>{
  const {prepare,service,approve,inputs}=await comparisonFixture(t,{owner,changeCriteria:!owner});
  const id=prepare();await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.match(run.reason,owner?/要相談/:/固定/);
  assert.ok(inputs.every(p=>!p.includes('LORD_NORMAL_REVIEW=')&&!p.startsWith('担当: 実装')));
});

test('text-only Codex instructions use the approved brief, with a fresh bounded handoff on repair',async t=>{
  const {core,service,approve,prepare,paths,options,calls}=await comparisonFixture(t,{repair:true});
  const id=prepare(),approval=service.view(id).digest;
  await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.calls,calls.length);
  const instructions=calls.filter(row=>row.prompt.startsWith('担当: 実装指示'));
  assert.equal(instructions.length,2);
  assert.deepEqual(calls.filter(row=>row.context.instructionOnly),instructions);
  const proofs=core.db.prepare("select proof from attempts where j=? and p='instructor' order by rowid").all(id);
  for(const [index,{prompt,context}] of instructions.entries()){
    assert.equal(context.instructionOnly,true);
    assert.doesNotMatch(prompt,/original-A|new-A|other\.txt|private-C|updated and reread|edit the targets|LORD_NORMAL_REVIEW|goal-plan|"previous"/);
    const data=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(data.task,options.task);
    assert.deepEqual(data.criteria,comparisonCriteria);
    assert.deepEqual(data.capabilities,['list','read','write']);
    assert.deepEqual(data.scope,{files:paths,directories:['','src']});
    assert.equal(data.round,index+1);
    assert.deepEqual(data.unresolved,index?[{id:'c1',status:'unmet',cause:'needs another edit'}]:undefined);
    const proof=JSON.parse(proofs[index].proof);
    assert.equal(proof.instructionBrief.inputDigest,hash(prompt));
    assert.equal(proof.instructionBrief.approval,approval);
    assert.equal(proof.instructionBrief.round,index+1);
    assert.equal(proof.instructionBrief.lastMatchesTotal,null);
    assert.equal(proof.instructionBrief.usageUpdates,0);
    assert.equal(proof.outputDigest,hash('edit the targets'));
    assert(!proof.fileOperations);
  }
  assert.equal(run.stages.filter(s=>s.role==='reviewer').length,2);
  assert.ok(calls.some(c=>c.prompt.startsWith('担当: 実装案')&&c.prompt.includes('edit the targets')));
});

test('the instructor keeps plan notes and observes usage without storing any intermediate text',async t=>{
  const usage={inputTokens:23,outputTokens:8,cachedInputTokens:3};
  const {service,core,calls,draft,approve}=await fixture(t,async(prompt,ctx)=>{
    ctx.onContact();
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[
      {id:'report',description:'回答を検証',evidence:'worker-output',requiredOperations:[]}
    ],ownerDecision:{needed:false},capabilities:[]})+'\n重要な補足';
    if(prompt.startsWith('担当: 実装指示')){
      ctx.onCodexObservation({usageState:'partial',usage:{inputTokens:12,outputTokens:2},lastMatchesTotal:true});
      ctx.onCodexObservation({usageState:'partial',usage,lastMatchesTotal:false,extra:'unexpected-private-value'});
      ctx.onCodexObservation({usageState:'reported',usage});
      ctx.onUsage(usage);
      return 'fresh instruction';
    }
    if(prompt.startsWith('担当: 実装案'))return 'worker report';
    return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}]});
  });
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.deepEqual(calls.map(c=>c.context.instructionOnly),[undefined,true,undefined,undefined]);
  const data=JSON.parse(calls[1].prompt.split('\n').at(-1));
  assert.equal(data.notes,'重要な補足');assert.equal(data.scope,undefined);
  const proof=JSON.parse(core.q("select proof from attempts where j=? and p='instructor'",id).proof);
  assert.equal(proof.instructionBrief.lastMatchesTotal,false);
  assert.equal(proof.instructionBrief.usageUpdates,2);
  assert.equal(proof.dispatches.length,1);
  assert.equal(proof.dispatches[0].usage.inputTokens,23);
  assert.doesNotMatch(JSON.stringify(proof),/unexpected-private-value|重要な補足|fresh instruction/);
});

for(const goalMode of [false,true])test('no instruction-only policy on ordinary split runs or instructors with folder access: '+goalMode,async t=>{
  const {core,service,project,approve,calls}=await fixture(t,async(prompt,ctx)=>{
    ctx.onContact();
    if(!goalMode)return 'standard output';
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[
      {id:'report',description:'回答を検証',evidence:'worker-output',requiredOperations:[]}
    ],ownerDecision:{needed:false},capabilities:[]});
    if(prompt.startsWith('担当: 実装指示'))return JSON.stringify({action:'done',output:'read-only instruction'});
    if(prompt.startsWith('担当: 実装案'))return 'worker report';
    return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}]});
  });
  fs.mkdirSync(path.join(core.root,'projects'));
  const p=service.setFolder(project.id,{folder:{mode:'new',path:'read-only',trusted:true},previous:null});
  const {id}=service.prepare(project.id,{task:'check',goalMode,...(goalMode?{folderAccess:'read',expectedFolderBinding:p.folder.bindingId,
    stageAccess:{planner:'none',instructor:'read',worker:'none',reviewer:'none'}}:{})});
  await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(calls.length,4);assert(calls.every(c=>c.context.instructionOnly===undefined));
  const proof=JSON.parse(core.q("select proof from attempts where j=? and p='instructor'",id).proof);
  assert.equal(proof.instructionBrief,undefined);
  assert(calls[1].prompt.includes('"previous"'));
});

test('goal call budgets are selected from the approved choices and pinned into the draft',async t=>{
  const {service,project,core}=await fixture(t,async()=>JSON.stringify({action:'goal-plan',criteria:[],capabilities:[],ownerDecision:{needed:true,reason:'owner review'}}));
  const catalog=await service.catalog();
  assert.deepEqual(catalog.goalLimits.callOptions,[32,64,128]);

  const make=goalMaxCalls=>service.prepare(project.id,{task:'長いゴール作業',goalMode:true,...(goalMaxCalls===undefined?{}:{goalMaxCalls})}).id;
  const defaultId=make();
  assert.equal(service.view(defaultId).goalLimits.maxCalls,32);
  for(const selected of [32,64,128]){
    const id=make(selected),run=service.view(id);
    assert.equal(run.goalMode,true);assert.equal(run.goalLimits.maxCalls,selected);
    const contract=JSON.parse(core.q('select contract from orch_runs where id=?',id).contract);
    assert.equal(contract.goalLimits.maxCalls,selected);
    assert.equal(run.digest,hash(id+core.q('select body from jobs where id=?',id).body));
  }
  for(const bad of [0,31,33,63,65,127,129,'64',null]){
    assert.throws(()=>make(bad),/呼び出し上限|依頼本文/);
  }
  assert.throws(()=>service.prepare(project.id,{task:'単発依頼',goalMaxCalls:64}),/呼び出し上限/);
});

test('a 64-call goal can use more than 32 calls before its independent review',async t=>{
  let workerCalls=0;
  const {core,service,project,calls,approve}=await fixture(t,async prompt=>{
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'report',description:'実装担当の報告を確認',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'collect inventory';
    if(prompt.startsWith('担当: 実装案・成果物の作成')){
      workerCalls++;
      return workerCalls<31?JSON.stringify({action:'list',path:'area-'+workerCalls,cursor:0,limit:100}):JSON.stringify({action:'done',output:'inventory completed'});
    }
    return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:hash('inventory completed')}]}]});
  });
  fs.mkdirSync(path.join(core.root,'projects'));
  const configured=service.setFolder(project.id,{folder:{mode:'new',path:'inventory',trusted:true},previous:null});
  for(let i=1;i<31;i++)fs.mkdirSync(path.join(core.root,'projects','inventory','area-'+i));
  const id=service.prepare(project.id,{task:'大きな一覧を確認',goalMode:true,goalMaxCalls:64,folderAccess:'edit',stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},expectedFolderBinding:configured.folder.bindingId}).id;
  await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.calls,calls.length);
  assert.ok(calls.length>32);
  assert.equal(workerCalls,31);
});

test('goal mode repeats after an unmet review, completes with worker evidence, and leases 24 hours only after approval',async t=>{
  let worker=0,reviewer=0;
  const {core,service,draft,approve,calls}=await fixture(t,async(prompt)=>{
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'result',description:'実装担当の結果を確認する',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'implementation instruction';
    if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker result '+(++worker);
    const current=++reviewer;
    if(current===1)return JSON.stringify({action:'goal-review',criteria:[{id:'result',status:'unmet',cause:'implementation still incomplete',evidence:[]}]});
    return JSON.stringify({action:'goal-review',criteria:[{id:'result',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:hash('worker result 2')}]}]});
  });
  const id=draft(),draftDue=core.q('select due from jobs where id=?',id).due;
  assert.ok(draftDue-Date.now()<=30*60_000&&draftDue-Date.now()>29*60_000);
  await approve(id);
  const lease=core.q('select approvedAt,due from jobs where id=?',id);
  assert.equal(lease.due-lease.approvedAt,24*60*60_000);
  const run=await terminal(service,id);
  assert.equal(run.state,'completed',JSON.stringify(run));
  assert.equal(run.goalProgress.state,'completed');
  assert.equal(run.goalProgress.iteration,2);
  assert.equal(worker,2);assert.equal(reviewer,2);assert.equal(calls.length,7);
  assert.equal(core.q('select count(*) n from orch_normal_lanes').n,0);
  assert.ok(core.q('select due from jobs where id=?',id).due<=Date.now(),'completed run must no longer retain the 24-hour lease');
});

test('held review rechecks independently valid conditions when one evidence digest is rejected',async t=>{
  const {service,draft,approve}=await fixture(t,async prompt=>{
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[
      {id:'confirmed',description:'確認済みの報告',evidence:'worker-output',requiredOperations:[]},
      {id:'bad-evidence',description:'別の報告',evidence:'worker-output',requiredOperations:[]}
    ],capabilities:[],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'report';
    if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker report';
    return JSON.stringify({action:'goal-review',criteria:[
      {id:'confirmed',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:hash('worker report')}]},
      {id:'bad-evidence',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:'0'.repeat(64)}]}
    ]});
  });
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.match(run.reason,/bad-evidence/);
  assert.deepEqual(run.goalProgress.criteria.map(row=>[row.id,row.status]),[['confirmed','verified'],['bad-evidence','unverifiable']]);
  assert.match(run.goalProgress.criteria[1].cause,/観測記録と一致/);
});

test('goal planner asking for owner decision holds before implementation',async t=>{
  const {core,service,draft,approve,calls}=await fixture(t,async()=>JSON.stringify({action:'goal-plan',criteria:[{id:'move',description:'移動する',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:true,reason:'文書移動は承認済み操作にありません'}}));
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'held',JSON.stringify({run,calls}));assert.match(run.reason,/文書移動/,JSON.stringify(calls));assert.equal(calls.length,1);
  assert.equal(core.q('select count(*) n from orch_normal_lanes').n,0);
});

test('ambiguous planner decision retains its received reply without dispatching implementation',async t=>{
  const output=JSON.stringify({action:'goal-plan',criteria:[],capabilities:[],ownerDecision:{needed:false,reason:'移設を許可しますか？'}});
  const {core,service,draft,approve,calls}=await fixture(t,async()=>output);
  const id=draft();await approve(id);
  const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.equal(run.stages[0].replyRejected,true);
  assert.equal(run.stages[0].output,output);assert.equal(calls.length,1);
  assert.equal(core.q('select count(*) n from orch_normal_lanes').n,0);
  await assert.rejects(()=>approve(id));
});

test('planner corrects contradictory evidence before any downstream stage starts',async t=>{
 const invalid=JSON.stringify({action:'goal-plan',criteria:[{
  id:'independent-review',description:'整理結果を独立確認する',evidence:'list',requiredOperations:[]
 }],capabilities:[],ownerDecision:{needed:false}});
 const valid=JSON.stringify({action:'goal-plan',criteria:[{
  id:'independent-review',description:'実装担当の報告を確認する',evidence:'worker-output',requiredOperations:[]
 }],capabilities:[],ownerDecision:{needed:false}});
 const {core,service,draft,approve,calls}=await fixture(t,async prompt=>{
  if(prompt.startsWith('担当: 計画'))return invalid;
  if(prompt.startsWith('先ほどのゴール計画'))return valid;
  if(prompt.startsWith('担当: 実装指示'))return 'instruction';
  if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker report';
  return JSON.stringify({action:'goal-review',criteria:[{id:'independent-review',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:hash('worker report')}]}]});
 });
 const id=draft();await approve(id);const run=await terminal(service,id);
 assert.equal(run.state,'completed',JSON.stringify(run));
 assert.equal(calls.length,5);
 assert.match(calls[1].prompt,/independent-review/);
 assert.match(calls[1].prompt,/一覧確認/);
 assert.equal(calls.slice(0,2).every(call=>!call.prompt.startsWith('担当: 実装')),true);
 const planner=core.q("select proof from attempts where j=? and p='planner'",id);
 const correction=JSON.parse(planner.proof).goalPlanCorrection;
 assert.equal(correction.code,'invalid-criteria');assert.match(correction.reason,/independent-review/);
});

const byteMarker='全項目の記録を必ず照合';
const longDescription=byteMarker+'x'.repeat(862-Buffer.byteLength(byteMarker));
function sizedPlan(description,changes={}){
  return JSON.stringify({action:'goal-plan',criteria:[
    {id:'constant',description:'Keep the original result.',evidence:'worker-output',requiredOperations:[]},
    {id:'scope_and_review',description,evidence:'worker-output',requiredOperations:[],...changes}
  ],capabilities:[],ownerDecision:{needed:false}});
}

for(const repairEvidenceFirst of [false,true])test('800-byte correction keeps the original acceptance text through review, evidence first: '+repairEvidenceFirst,async t=>{
  const source=sizedPlan(longDescription);
  const short=sizedPlan('全項目を照合する');
  const planReplies=repairEvidenceFirst?[sizedPlan('確認',{evidence:'list'}),source,short]:[source,short];
  const {core,service,calls,draft,approve}=await fixture(t,async prompt=>{
    if(planReplies.length)return planReplies.shift();
    if(prompt.startsWith('担当: 実装指示'))return 'instruction';
    if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'checked';
    return JSON.stringify({action:'goal-review',criteria:['constant','scope_and_review'].map(id=>({
      id,status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}))});
  });
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'completed',run.reason);
  const count=repairEvidenceFirst?3:2;
  assert.equal(run.goalProgress.calls,count+3);
  assert.equal(run.spending.calls,count+3);
  assert.equal(calls.length,count+3);
  for(const c of calls.slice(0,count))assert.match(c.prompt,/800/);
  const retry=calls[count-1].prompt;
  assert.match(retry,/scope_and_review/);assert.match(retry,/862/);
  for(const c of calls.slice(count))assert(c.prompt.includes(longDescription));
  const rows=JSON.parse(core.q('select criteria from orch_goal_runs where run=?',id).criteria);
  assert.equal(rows[1].description,'全項目を照合する');
  assert.equal(rows[1].originalRequirement,longDescription);
  assert.equal(rows[0].originalRequirement,undefined);
  assert.equal(run.stages[0].output,short);
  const log=JSON.parse(core.q("select proof from attempts where j=? and p='planner'",id).proof).goalPlanCorrection;
  assert.deepEqual(log.descriptionOverflows,[{id:'scope_and_review',bytes:862,limit:800}]);
  assert.equal(log.rejectedOutputDigest,hash(source));
  assert.equal(log.correctedOutputDigest,hash(short));
  assert.equal(!!log.previous,repairEvidenceFirst);
  assert(!JSON.stringify(log).includes(byteMarker));
  assert.equal(service.parallelStatus().used,0);
});

for(const problem of ['still-long','changed-evidence','deleted','lost-owner','ordinary-twice'])test('unsafe or repeated plan correction stops before work: '+problem,async t=>{
  let initial=sizedPlan(longDescription);
  let correction=JSON.parse(sizedPlan('short'));
  if(problem==='still-long')correction.criteria[1].description='あ'.repeat(267);
  if(problem==='changed-evidence')correction.criteria[1].evidence='list';
  if(problem==='deleted')correction.criteria.shift();
  if(problem==='lost-owner')initial=JSON.stringify({...JSON.parse(initial),ownerDecision:{needed:true,reason:'判断を待つ'}});
  if(problem==='ordinary-twice'){
    initial=sizedPlan('first',{evidence:'list'});correction.criteria[1].evidence='list';
  }
  const {core,service,calls,draft,approve}=await fixture(t,async(_q,_c,seen)=>seen.length===1?initial:JSON.stringify(correction));
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'held');
  assert(calls.length<=2);assert(calls.every(t=>!t.prompt.startsWith('担当: 実装')));
  assert.equal(service.parallelStatus().used,0);
  if(problem==='still-long'){
    assert.match(run.reason,/scope_and_review/);assert.match(run.reason,/801/);assert.match(run.reason,/800/);
    const info=JSON.parse(core.q("select proof from attempts where j=? and p='planner'",id).proof);
    assert.equal(info.goalReplyError,'invalid-criteria');
    assert.deepEqual(info.goalDescriptionOverflows,[{id:'scope_and_review',bytes:801,limit:800}]);
    assert.equal(run.stages[0].output,JSON.stringify(correction));
  }
});

test('length-only follow-up never spends a third call on a second evidence conflict',async t=>{
 const first=sizedPlan('fix evidence',{evidence:'list'}),mixed=sizedPlan(longDescription,{evidence:'list'});
 const {service,draft,approve,calls}=await fixture(t,async(_p,_ctx,seen)=>seen.length===1?first:mixed);
 const id=draft();await approve(id);const result=await terminal(service,id);
 assert.equal(result.state,'held');assert.equal(calls.length,2);
 assert.match(result.reason,/scope_and_review.*862/);
 assert.equal(result.spending.unresolved,0);
 assert.equal(service.parallelStatus().used,0);
});

test('the existing GOAL budget includes the length-only correction',async t=>{
 const first=sizedPlan('fix evidence',{evidence:'list'});
 const {core,service,draft,approve,calls}=await fixture(t,async(_prompt,_ctx,seen)=>{
   if(seen.length===1)return first;
   // The current dispatch has exhausted the approved budget before its reply.
   core.u('update orch_goal_runs set calls=32');
   return sizedPlan(longDescription);
 });
 const id=draft();await approve(id);const result=await terminal(service,id);
 assert.equal(result.state,'held');assert.equal(calls.length,2);
 assert.equal(result.goalProgress.calls,32);
 assert.match(result.reason,/上限/);assert.equal(service.parallelStatus().used,0);
});

test('reviewer corrects a missing saved evidence reference without replaying earlier stages',async t=>{
 const invalid=JSON.stringify({action:'goal-review',criteria:[{
  id:'result',status:'verified',evidence:[]
 }]});
 const valid=JSON.stringify({action:'goal-review',criteria:[{
  id:'result',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]
 }]});
 const {core,service,draft,approve,calls}=await fixture(t,async prompt=>{
  if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{
   id:'result',description:'実装担当の結果を確認する',evidence:'worker-output',requiredOperations:[]
  }],capabilities:[],ownerDecision:{needed:false}});
  if(prompt.startsWith('担当: 実装指示'))return 'instruction';
  if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker report';
  if(prompt.startsWith('先ほどの独立レビュー'))return valid;
  return invalid;
 });
 const id=draft();await approve(id);const run=await terminal(service,id);
 assert.equal(run.state,'completed',JSON.stringify(run));
 assert.equal(calls.length,5);
 assert.equal(calls.filter(call=>call.prompt.startsWith('担当: 実装指示')).length,1);
 assert.equal(calls.filter(call=>call.prompt.startsWith('担当: 実装案・成果物の作成')).length,1);
 assert.match(calls.at(-1).prompt,/達成には読み取り証拠が必要/);
 const reviewer=core.q("select output,proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='reviewer'",id);
 const proof=JSON.parse(reviewer.proof);
 assert.equal(reviewer.output,valid);
 assert.equal(proof.goalReviewInitial.digest,hash(invalid));
 assert.deepEqual(proof.goalReviewCorrection,{state:'accepted',code:'missing-evidence',reason:'達成には読み取り証拠が必要です。',initialDigest:hash(invalid),correctedDigest:hash(valid)});
});

test('three identical unmet reviews hold the run without a fourth replay',async t=>{
  let worker=0,reviewer=0;
  const {service,draft,approve,calls}=await fixture(t,async(prompt)=>{
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'result',description:'結果',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'instruction';
    if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker '+(++worker);
    reviewer++;return JSON.stringify({action:'goal-review',criteria:[{id:'result',status:'unmet',cause:'unsupported operation',evidence:[]}]});
  });
  const id=draft();await approve(id);const run=await terminal(service,id);
  assert.equal(run.state,'held',JSON.stringify(run));assert.equal(run.reason,'same-cause-three-times');assert.equal(reviewer,3);assert.equal(worker,3);assert.equal(calls.length,10);
});

test('an expired in-flight lease holds unknown contact and cannot be replayed',async t=>{
  let release;const gated=new Promise(resolve=>release=resolve);
  const {core,service,draft,approve,calls}=await fixture(t,async(_prompt,context)=>{context.onContact?.();return gated;});
  const id=draft();await approve(id);
  for(let i=0;i<100&&calls.length===0;i++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(calls.length,1);core.u('update jobs set due=? where id=?',Date.now()-1,id);release('late plan');
  const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.equal(run.stages[0].state,'unknown');assert.equal(calls.length,1);
  await assert.rejects(()=>approve(id));
});

test('revoking an active goal aborts the pending wait and closes the local lease',async t=>{
 let unblock;
 const wait=new Promise(resolve=>{unblock=resolve;});
 const {core,service,draft,approve,calls}=await fixture(t,async()=>wait);
 const id=draft();
 try{
  await approve(id);
  for(let i=0;i<100&&!calls.length;i++)await new Promise(resolve=>setTimeout(resolve,2));
  assert.equal(calls.length,1);
  service.revoke(id,{digest:service.view(id).digest});
  const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.equal(run.executionExpiresAt,undefined);
  assert.equal(run.stages[0].state,'unknown');assert.equal(calls.length,1);
  assert.ok(core.q('select due from jobs where id=?',id).due<=Date.now());
  assert.equal(service.parallelStatus().held,1);
 }finally{unblock('late response');}
});

test('saved evidence resolves a named reference locally; correction never bypasses owner judgment or retries twice',async t=>{
 for(const scenario of ['named','owner','insufficient']){
   const {service,draft,approve,calls}=await fixture(t,async prompt=>{
     if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'result',description:'報告を確認',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
     if(prompt.startsWith('担当: 実装指示'))return 'instruction';
     if(prompt.startsWith('担当: 実装案・成果物の作成'))return 'worker report';
     const evidence=scenario==='named'?[{kind:'worker-output',role:'worker'}]:[];
     return JSON.stringify({action:'goal-review',criteria:[{id:'result',status:'verified',evidence}],...(scenario==='owner'?{ownerDecision:{needed:true,reason:'所有者の判断が必要'}}:{})});
   });
   const id=draft();await approve(id);const run=await terminal(service,id);
   assert.equal(run.state,scenario==='named'?'completed':'held',run.reason);
   assert.equal(calls.length,scenario==='insufficient'?5:4);
 }
});

async function pagedRun(t,replies){
  const original='BEGIN\n'+'x'.repeat(200),worker=[...replies(original)];
  const f=await fixture(t,async(prompt,context)=>{
    context.onContact();
    if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:comparisonCriteria,capabilities:['read','write','list'],ownerDecision:{needed:false}});
    if(prompt.startsWith('担当: 実装指示'))return 'edit';
    if(prompt.startsWith('担当: 実装案'))return JSON.stringify(worker.shift());
    return JSON.stringify({action:'goal-review',criteria:[{id:'c1',status:'verified',evidence:[{kind:'read',path:'a.mjs',observed:true}]},{id:'c2',status:'verified',evidence:[{kind:'list',path:'',observed:true}]}]});
  });
  fs.mkdirSync(path.join(f.core.root,'projects'));
  const p=f.service.setFolder(f.project.id,{folder:{mode:'new',path:'paged',trusted:true},previous:null}),folder=path.join(f.core.root,'projects','paged');
  fs.writeFileSync(path.join(folder,'a.mjs'),original);
  const id=f.service.prepare(f.project.id,{task:'本文を直す',goalMode:true,goalMaxCalls:32,folderAccess:'edit',stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},
    expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:p.permissionGeneration,reviewBaseline:{paths:['a.mjs'],criteria:comparisonCriteria,batchReads:true,bodyPageKiB:48}}).id;
  return {...f,id,folder,original};
}
const editBody=(before,text)=>({action:'write',path:'a.mjs',before:hash(before),edits:[{old:'BEGIN',new:text}]});

test('a write refused before saving can be corrected without losing the run',async t=>{
  const f=await pagedRun(t,before=>[editBody(before,'y'.repeat(60*1024)),editBody(before,'DONE'),{action:'done',output:'updated'}]);
  await f.approve(f.id);const run=await terminal(f.service,f.id);
  assert.equal(run.state,'completed',run.reason);
  assert.match(fs.readFileSync(path.join(f.folder,'a.mjs'),'utf8'),/^DONE/);
  const operations=run.fileOperations.filter(op=>/^(write-|updated)/.test(op.action)).map(op=>op.action);
  assert.deepEqual(operations,['write-requested','write-refused','write-requested','updated']);
});

test('one brief reader at every save point neither stops the run nor repeats a call',async t=>{
  const f=await pagedRun(t,before=>[editBody(before,'DONE'),{action:'done',output:'updated'}]);
  const reader=new DatabaseSync(path.join(f.core.root,'state.sqlite'),{readOnly:true}),exec=f.core.db.exec.bind(f.core.db);
  let blocked=0,armed=true;
  f.core.db.exec=sql=>{
    if(sql!=='COMMIT')return exec(sql);
    // Block the first attempt of each COMMIT; only the product may try again.
    if(armed){armed=false;reader.exec('BEGIN; SELECT proof FROM attempts');
      try{return exec(sql);}catch(error){assert.equal(error.errcode,5);blocked++;throw error;}finally{reader.exec('ROLLBACK');}}
    armed=true;return exec(sql);
  };
  try{
    await f.approve(f.id);const run=await terminal(f.service,f.id);
    assert.equal(run.state,'completed',run.reason);
    assert.ok(blocked>=15,'every save point was contended: '+blocked);
    assert.equal(run.goalProgress.calls,f.calls.length);assert.equal(run.spending.unresolved,0);
  }finally{f.core.db.exec=exec;reader.close();}
});
