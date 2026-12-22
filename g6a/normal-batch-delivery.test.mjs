import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trustedProjectFiles} from './trusted-project-files.mjs';
import {openNormalReview,pinNormalReview} from './normal-goal-review.mjs';
import {workspaceOperationLabels as labels,workspaceStage} from './trusted-workspace-stage.mjs';

function fixture(t,{many=false,split=false}={}){
  const root=mkdtempSync(join(tmpdir(),'lord-normal-batch-')),project=join(root,'project');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(project,'docs'),{recursive:true});
  writeFileSync(join(project,'a.txt'),'one\n');
  writeFileSync(join(project,'docs','b.txt'),'two\n');
  if(many)for(let n=0;n<101;n++)writeFileSync(join(project,'x'+n+'.txt'),'x\n');
  if(split){
    for(let n=0;n<90;n++)writeFileSync(join(project,'文'.repeat(78)+n),'');
    writeFileSync(join(project,'a.txt'),'a'.repeat(4500));
  }
  const trusted=trustedProjectFiles(root,'project'),pin=pinNormalReview(trusted,['a.txt','docs/b.txt']);
  const session=openNormalReview(trusted,pin),source=session.restrict(trusted);
  return {trusted,source,pin,session,project};
}

test('body pages do not grant partial reads on drift, skipped contact, early completion or exhaustion',async t=>{
  for(const failure of ['drift','no-contact','early','budget','empty']){
    const {trusted,project}=fixture(t);
    writeFileSync(join(project,'a.txt'),'本文🙂'.repeat(6000));
    const pin=pinNormalReview(trusted,['a.txt','docs/b.txt'],24);
    const source=openNormalReview(trusted,pin).restrict(trusted),records=[];
    let calls=0;
    await assert.rejects(workspaceStage({prompt:'work',role:'worker',mode:'edit',strictActions:true,
      turnBudget:failure==='budget'?2:5,files:source,normalBatch:{pin},permission:permission('worker'),
      check(){},record:r=>records.push(r),invoke:async(input,verify)=>{
        calls++;
        if(failure!=='no-contact'||calls!==2)verify();
        if(calls===2&&failure==='drift')writeFileSync(join(project,'a.txt'),'new');
        if(failure==='empty'&&calls===2)return '';
        return failure==='early'?'{"action":"done","output":"early"}':'{"action":"next","note":"checked"}';
      }}));
    assert.equal(calls,failure==='budget'?0:failure==='early'?1:2);
    assert.deepEqual(records,[]);
  }
});

test('structured page notes reject missing concerns, forged observations and oversized text before credit',async t=>{
  for(const extra of [{},{concern:null},{concern:'',ranges:[]},{concern:'',fileFacts:[]},{concern:'語'.repeat(1366)}]){
    const {trusted,project}=fixture(t);
    writeFileSync(join(project,'a.txt'),'原文'.repeat(6000));
    const pin=pinNormalReview(trusted,['a.txt','docs/b.txt'],24);
    const files=openNormalReview(trusted,pin).restrict(trusted),records=[];
    let turns=0;
    await assert.rejects(workspaceStage({prompt:'work',role:'worker',mode:'edit',strictActions:true,
      turnBudget:3,files,normalBatch:{pin,structuredNotes:true},permission:permission('worker'),
      check(){},record:r=>records.push(r),invoke:async(input,verify)=>{
        turns++;verify();return JSON.stringify({action:'next',note:'ok',...extra});
      }}),e=>e.code==='invalid-response');
    assert.equal(turns,1);assert.deepEqual(records,[]);
  }
});

test('split delivery requires both confirmed calls on the same version',async t=>{
  for(const scenario of ['ok','drift','wrong','missing','budget']){
    const {source,pin,project}=fixture(t,{split:true}),records=[];
    let calls=0;
    const task=workspaceStage({prompt:'check',role:'worker',mode:'edit',strictActions:true,
      turnBudget:scenario==='budget'?1:2,files:source,normalBatch:{pin},permission:permission('worker'),
      check(){},record:r=>records.push(r),invoke:async(input,verify)=>{
        calls++;
        assert.equal(records.length,0);
        if(scenario==='budget'){assert.equal(verify,undefined);return '{"action":"done","output":"manual"}';}
        if(calls===1){
          verify();
          assert.match(input,/LORD_BATCH_LISTINGS=/);
          if(scenario==='drift')writeFileSync(join(project,'a.txt'),'changed');
          return scenario==='wrong'?'{"action":"done","output":"early"}':'{"action":"next"}';
        }
        assert.match(input,/呼び出し 2\/2/);
        assert.match(input,/confirmedListings/);
        if(scenario!=='missing')verify();
        return '{"action":"done","output":"ok"}';
      }});
    if(scenario==='ok'){
      assert.equal(await task,'ok');
      assert.deepEqual(records.map(r=>r.turn),[1,1,2,2]);
    }else{
      if(scenario==='budget')assert.equal(await task,'manual');
      else await assert.rejects(task);
      assert.deepEqual(records,[]);
    }
  }
});
const permission=(role)=>({operations:role==='worker'
  ?[labels.list,labels.read,labels.update]:[labels.list,labels.read],expires:Date.now()+60_000});
const automatic=rows=>rows.filter(row=>row.automatic===true);
function recordedPaths(rows,action){
  return rows.filter(row=>row.action===action).map(row=>row.path);
}

test('a new batch follows every update, including reverts and unchanged siblings',async t=>{
  const {source,pin,session}=fixture(t),ops=[],packets=[],receipts=[];
  const reply=await workspaceStage({prompt:'edit twice',role:'worker',mode:'edit',strictActions:true,turnBudget:3,
    files:source,normalBatch:{pin,commit(row,observations){receipts.push(row);ops.push(...observations);}},
    permission:permission('worker'),check:()=>session.confirm(source),record:o=>ops.push(o),
    invoke:async(input,verify)=>{
      verify();
      const packet=JSON.parse(input.split('\n').find(l=>l.startsWith('LORD_WORKSPACE_BATCH=')).split('=').slice(1).join('='));
      packets.push(packet);
      if(packets.length===3)return JSON.stringify({action:'done',output:'checked'});
      return JSON.stringify({action:'write',path:'a.txt',before:packet.files[0].digest,content:packets.length===1?'temporary':'one\n'});
    }});
  assert.equal(reply,'checked');
  assert.deepEqual(packets.map(p=>p.files[0].content),['one\n','temporary','one\n']);
  assert.deepEqual(receipts.map(r=>r.phase),['before','after-write','after-write']);
  assert.equal(receipts[0].batchDigest,receipts[2].batchDigest);
  assert.notEqual(receipts[0].inputDigest,receipts[2].inputDigest);
  assert.deepEqual(ops.filter(o=>o.action==='read'&&o.path==='docs/b.txt').map(r=>r.turn),[1,2,3]);
  assert.equal(ops.filter(o=>o.action==='updated').length,2);
});

test('automatic delivery cannot carry stale digests, unconfirmed sends or extra authority',async t=>{
  for(const reason of ['stale','not-sent','revoked','before-send-drift','permissions']){
    const {trusted,source,pin,project}=fixture(t);
    const records=[],grant=permission('worker');
    if(reason==='permissions')grant.operations.push(labels.delete);
    let count=0;
    const task=workspaceStage({prompt:'edit',role:'worker',mode:'edit',strictActions:true,turnBudget:2,
      files:source,normalBatch:{pin},permission:grant,check(){},record:row=>records.push(row),
      invoke:async(input,verify)=>{
        count++;
        if(reason==='before-send-drift')writeFileSync(join(project,'added.txt'),'late addition');
        if(reason==='revoked')grant.expires=0;
        if(reason==='stale'&&count===2)assert.equal(verify,undefined);
        else if(reason!=='not-sent')verify();
        if(reason==='stale'&&count===1)return JSON.stringify({action:'write',path:'a.txt',before:'a'.repeat(64),content:'bad'});
        return JSON.stringify({action:'done',output:'no change'});
      }});
    if(reason==='stale')assert.equal(await task,'no change');
    else await assert.rejects(task);
    if(reason==='permissions')assert.equal(count,0);
    if(reason!=='stale')assert.deepEqual(records,[]);
    assert(!records.some(r=>r.action==='updated'||r.action==='write-requested'));
    assert.equal(trusted.read('a.txt').content,'one\n');
  }
});

test('a forged reviewer packet cannot supply evidence, including a substituted listing',async t=>{
  for(const field of ['files','listings']){
    const {source,pin,session}=fixture(t),records=[];
    const packet=session.review(source,1).packet;
    if(field==='files')packet.files[0].current='old or unrelated content';
    else packet.listings[0].entries[0].name='forged';
    let called=false;
    await assert.rejects(workspaceStage({prompt:'review\nLORD_NORMAL_REVIEW='+JSON.stringify(packet),role:'reviewer',
      mode:'read',files:source,normalBatch:{pin,packet},permission:permission('reviewer'),strictActions:true,
      check(){},record:r=>records.push(r),invoke:async()=>{called=true;return '{}';}}));
    assert(!called);assert.deepEqual(records,[]);
  }
});

test('the whole input cap takes precedence over an otherwise eligible batch',async t=>{
  const {source,pin}=fixture(t),records=[];
  let visible;
  const reply=await workspaceStage({prompt:'x'.repeat(195600),role:'worker',mode:'edit',
    files:source,normalBatch:{pin},strictActions:true,turnBudget:1,permission:permission('worker'),check(){},record:r=>records.push(r),
    invoke:async input=>{visible=input;return JSON.stringify({action:'done',output:'manual'});}});
  assert.equal(reply,'manual');assert(Buffer.byteLength(visible)<=196608);
  assert(!visible.includes('LORD_WORKSPACE_BATCH='));assert.deepEqual(records,[]);
});

test('normal batch supplies and rechecks the complete approved worker scope around an immediate update',async t=>{
  const {source,pin,session,project}=fixture(t),records=[],inputs=[];
  const next='worker update\n';
  const output=await workspaceStage({prompt:'change the approved file',role:'worker',mode:'edit',strictActions:true,
    files:source,normalBatch:{pin},permission:permission('worker'),turnBudget:2,check:()=>session.confirm(source),
    record:row=>records.push(row),invoke:async(input,verify)=>{
      verify?.();
      inputs.push(input);
      return inputs.length===1
        ?JSON.stringify({action:'write',path:'a.txt',before:pin.files[0].digest,content:next})
        :JSON.stringify({action:'done',output:'updated'});
    }});
  assert.equal(output,'updated');
  assert.equal(readFileSync(join(project,'a.txt'),'utf8'),next);
  assert.equal(session.confirm(source),true);
  assert.equal(inputs.length,2);
  assert(inputs[0].includes(pin.files[0].digest));
  assert(inputs[1].includes(source.read('a.txt').digest));
  assert(inputs[1].includes(source.read('docs/b.txt').digest));
  assert.deepEqual(recordedPaths(records,'list'),['','docs','','docs']);
  assert.deepEqual(recordedPaths(automatic(records),'read'),['a.txt','docs/b.txt','a.txt','docs/b.txt']);
  for(const row of automatic(records).filter(row=>row.action==='read'))assert.equal(row.complete,true);
  assert.deepEqual(records.filter(row=>row.action==='write-requested').map(row=>row.path),['a.txt']);
  assert.deepEqual(records.filter(row=>row.action==='updated').map(row=>row.path),['a.txt']);
  assert.equal(records.filter(row=>row.action==='read'&&row.path==='docs/b.txt').every(row=>row.digest===pin.files[1].digest),true);
});

for(const split of [false,true])test('normal batch gives a reviewer its packet and records its own complete observations after contact, split='+split,async t=>{
  const {source,pin,session}=fixture(t,{split}),records=[],inputs=[];
  const packet=session.review(source,1).packet;
  const answer={action:'goal-review',criteria:[{id:'c1',status:'verified',evidence:[{kind:'read',path:'a.txt',observed:true}]}]};
  const result=await workspaceStage({prompt:'independently review\nLORD_NORMAL_REVIEW='+JSON.stringify(packet),role:'reviewer',mode:'read',strictActions:true,
    files:source,normalBatch:{pin,packet},permission:permission('reviewer'),turnBudget:1,check:()=>session.confirm(source),
    record:row=>records.push(row),invoke:async(input,verify)=>{
      verify?.();inputs.push(input);
      assert(input.includes('\nLORD_NORMAL_REVIEW='+JSON.stringify(packet)));
      return JSON.stringify(answer);
    }});
  assert.deepEqual(JSON.parse(result),answer);
  assert.deepEqual(recordedPaths(records,'list'),['','docs']);
  assert.deepEqual(recordedPaths(automatic(records),'read'),['a.txt','docs/b.txt']);
  assert.deepEqual(records.filter(row=>row.action==='list-complete').map(row=>row.path),['','docs']);
  for(const row of automatic(records).filter(row=>row.action==='read'))assert.equal(row.complete,true);
  assert.equal(inputs.length,1);
  assert.doesNotMatch(inputs[0],/確認不能.*判定/);
});

test('normal batch grants no automatic observation after a failed handoff or live drift',async t=>{
  for(const failure of ['failed','drift']){
    const {trusted,source,pin,session}=fixture(t),records=[];
    await assert.rejects(workspaceStage({prompt:'change',role:'worker',mode:'edit',strictActions:true,
      files:source,normalBatch:{pin},permission:permission('worker'),turnBudget:2,check:()=>session.confirm(source),
      record:row=>records.push(row),invoke:async(_input,verify)=>{
        verify?.();
        if(failure==='failed')throw Error('contact failed');
        const row=trusted.read('a.txt');
        trusted.applyChange({path:'a.txt',before:row.digest,content:'drift\n'});
        return JSON.stringify({action:'done',output:'never accepted'});
      }}));
    assert.deepEqual(records,[],failure);
  }
});

test('a directory beyond one manual page falls back without automatic credit',async t=>{
  const {source,pin,session}=fixture(t,{many:true}),records=[],inputs=[];
  const answer={action:'goal-review',criteria:[{id:'c1',status:'unverifiable',cause:'not read'}]};
  const result=await workspaceStage({prompt:'review',role:'reviewer',mode:'read',strictActions:true,
    files:source,normalBatch:{pin,packet:session.review(source,1).packet},permission:permission('reviewer'),turnBudget:2,
    check:()=>session.confirm(source),record:row=>records.push(row),invoke:async(input,verify)=>{
      verify?.();inputs.push(input);
      return inputs.length===1?JSON.stringify({action:'list',path:'',cursor:0,limit:100}):JSON.stringify(answer);
    }});
  assert.deepEqual(JSON.parse(result),answer);
  assert.deepEqual(automatic(records),[]);
  assert.deepEqual(recordedPaths(records,'list'),['']);
});
