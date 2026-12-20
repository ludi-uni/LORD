import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceStage,workspaceOperationLabels as ops} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';
import {assessWorkerReadback} from './worker-readback.mjs';

const first='a.mjs',target='b.mjs',other='c.mjs',paths=[first,target,other];
const read=(offset=0,path=target)=>({action:'read',path,offset});
const append=(before,path=target)=>({action:'write',path,before:sha256(before),edits:[{append:'!'}]});
const done={action:'done',output:'finished'};
const history=s=>JSON.parse(s.split('\n').at(-1));
const last=s=>history(s).at(-1);
const attached=s=>JSON.parse(s.split('\n').find(l=>l.startsWith('LORD_FILE_READS='))?.slice('LORD_FILE_READS='.length)??'[]');

function worker(text,actions,options={}){
  const data=new Map([[first,'first'],[target,text],[other,'another']]);
  const records=[],inputs=[],writes=[],loads=[];
  const permission={operations:[ops.list,ops.read,ops.mkdir,ops.write],expires:Date.now()+60000};
  const files={
    read(path){
      assert.ok(paths.includes(path));
      loads.push(path);
      const content=data.get(path);
      return {path,digest:sha256(content),content};
    },
    applyChange(change){
      assert.equal(sha256(data.get(change.path)),change.before);
      writes.push(change);data.set(change.path,change.content);
      return {path:change.path,digest:sha256(change.content),created:false};
    }
  };
  const run=()=>workspaceStage({
    role:'worker',mode:'edit',strictActions:true,editMode:'diff-v1',registeredPath:first,
    focusedPaths:paths,windowed:true,pairWorkerPages:true,prompt:'x'.repeat(options.pad??0)+'worker',
    turnBudget:actions.length,permission,files,record:o=>records.push(o),check:()=>{},
    invoke:async(input,confirm)=>{
      assert.ok(Buffer.byteLength(input)<=196608);
      const i=inputs.push(input)-1;
      options.before?.(i,data,permission);
      confirm?.();
      const answer=actions[i];
      if(typeof answer==='function')return answer({data,records,permission});
      return JSON.stringify(answer);
    },
    ...options.stage
  });
  return {run,inputs,data,records,writes,loads,permission};
}

test('a worker can edit only after the exact final range arrives, then has to reread the new version',async()=>{
  const content='prefix'.padEnd(23999,'x')+'😀end',changed=content+'!';
  const f=worker(content,[read(),append(content),read(23999),append(content),
    append(content),read(),read(23999),append(changed),done]);
  await f.run();
  const reads=f.records.filter(r=>r.action==='read'&&r.path===target);
  assert.deepEqual(reads.map(r=>[r.offset,r.end,r.pages,r.complete,r.digest]),[
    [0,23999,2,false,sha256(content)],[23999,content.length,1,true,sha256(content)],
    [0,23999,2,false,sha256(changed)],[23999,changed.length,1,true,sha256(changed)]]);
  assert.deepEqual(f.writes.map(w=>w.content),[changed,changed+'!']);
  assert.equal(last(f.inputs[1]).result.next,23999);
  assert.ok(last(f.inputs[2]).result.error);
  assert.equal(last(f.inputs[3]).result.content,'😀end');
  assert.equal(last(f.inputs[3]).result.evidence,undefined);
  assert.deepEqual(attached(f.inputs[4]).map(r=>r.path),[other]);
  assert.equal(last(f.inputs[4]).result.digest,sha256(changed));
  assert.ok(last(f.inputs[5]).result.error);
  assert.equal(last(f.inputs[7]).result.content,'😀end!');
  assert.equal(last(f.inputs[7]).result.digest,sha256(changed));
  for(const i of [4,5,8])assert.ok(!f.inputs[i].includes('prefix'));
  assert.equal(history(f.inputs.at(-1)).filter(r=>r.action==='write'&&r.result.digest).length,2);
  assert.equal(f.records.filter(r=>r.action==='write-requested').length,2);
  assert.doesNotMatch(JSON.stringify(f.records),/prefix/);
});

test('a rejected diff preserves the observed version for retry without advancing automatic reads',async()=>{
  const text='元の内容'.padEnd(20100,'あ');
  const f=worker(text,[read(),{...append(text),edits:[{old:'missing',new:'bad'}]},append(text),done],{stage:{turnBudget:5}});
  await f.run();
  assert.equal(f.data.get(target),text+'!');
  assert.equal(f.writes.length,1);
  assert.ok(last(f.inputs[2]).result.error);
  assert.equal(attached(f.inputs[2]).length,0);
  assert.equal(history(f.inputs[2]).find(i=>i.path===target).result.content,text);
  assert.equal(attached(f.inputs[3])[0].path,other);
  assert.equal(f.records.filter(r=>r.action==='read'&&r.path===target).length,1);
});

test('handoff, reply and late digest failures cannot authorize any edits',async()=>{
  const text='a'.repeat(21000);
  for(const fault of ['before','after','revoked','unsent','empty']){
    const f=worker(text,[read(),({data,records})=>{
      assert.ok(!records.some(o=>o.path===target));
      if(fault==='after')data.set(target,'new');
      if(fault==='unsent')throw Error('delivery failed');
      if(fault==='empty')return '';
      return JSON.stringify(append(text));
    },done],{before(i,data,permission){
      if(i!==1)return;
      if(fault==='before')data.set(target,'new');
      if(fault==='revoked')permission.expires=0;
    }});
    await assert.rejects(f.run(),e=>({before:'read-mismatch',after:'read-mismatch',revoked:'permission',
      empty:'invalid-response'}[fault]??'delivery failed')===(e.code??e.message));
    assert.equal(f.writes.length,0);assert.ok(!f.records.some(o=>o.path===target),fault);
  }
});

test('no skipped, overlapping or out-of-scope read can grant write authority',async()=>{
  const text='a'.repeat(30000);
  for(const requests of [[read(12000)],[read(),read(24001)],[read(),read(18000)],[read(0,'outside.mjs')]]){
    const f=worker(text,[...requests,append(text),done]);
    await f.run();
    assert.equal(f.writes.length,0);
    assert.ok(!f.records.some(o=>o.path===target&&o.complete));
    assert.ok(last(f.inputs.at(-1)).result.error);
  }
});

test('escaped worker data falls back to a full single page and retains mutation receipts',async()=>{
  const content='\u0001'.repeat(24000);
  const make=pad=>worker(content,[read(),read(12000),append(content),done],{pad});
  const f=make(60000);await f.run();
  assert.equal(last(f.inputs[1]).result.next,12000);
  assert.equal(last(f.inputs[2]).result.content.length,12000);
  assert.deepEqual(f.records.filter(r=>r.path===target&&r.action==='read').map(r=>r.pages),[1,1]);
  assert.equal(f.writes.length,1);
  const blocked=make(130000);
  await assert.rejects(blocked.run(),{code:'context-limit'});
  assert.equal(blocked.inputs.length,1);
  assert.ok(!blocked.records.some(r=>r.path===target));
});

test('R09 worker reads are unchanged and pairing never spends calls reserved for the reviewer',async()=>{
  const body='x'.repeat(23000);
  const old=worker(body,[read(),read(12000),done],{stage:{pairWorkerPages:false,pairReviewPages:true}});
  const fresh=worker(body,[read(),append(body),done]);
  await old.run();await fresh.run();
  assert.equal(last(old.inputs[1]).result.next,12000);
  assert.equal(last(fresh.inputs[1]).result.next,null);
  assert.equal(old.inputs[0],fresh.inputs[0]);
  for(const pairWorkerPages of [false,true]){
    const large='z'.repeat(205000);
    const f=worker(large,[read(),read(24000),done],{stage:{pairWorkerPages,
      reviewReservation:{paths:[target],remaining:21,focused:true}}});
    await assert.rejects(f.run(),{code:'turn-budget-exhausted'});
    assert.equal(f.inputs.length,2);
    assert.equal(f.writes.length,0);
  }
});
test('a previously read version is checked again before applying a worker diff',async()=>{
  const original='x'.repeat(16000);
  const f=worker(original,[read(),append(original),done],{stage:{
    record(op){if(op.action==='read'&&op.path===target)f.data.set(target,'changed-after-delivery');}
  }});
  await f.run();
  assert.equal(f.writes.length,0);
  assert.equal(f.data.get(target),'changed-after-delivery');
  assert.ok(last(f.inputs[2]).result.error);
});

test('a complete automatic worker input still fits at the old byte ceiling',async()=>{
  const text='a'.repeat(16000);
  const make=(pad,pairWorkerPages)=>worker(text,[append(text),done],{
    pad,stage:{pairWorkerPages,focusedPaths:[target],registeredPath:target}
  });
  const probe=make(0,false);await probe.run();
  const pad=196608-Buffer.byteLength(probe.inputs[0]);
  const old=make(pad,false),fresh=make(pad,true);
  await old.run();await fresh.run();
  assert.equal(Buffer.byteLength(fresh.inputs[0]),196608);
  assert.ok(old.inputs[0]===fresh.inputs[0]);
  assert.equal(fresh.records[0].automatic,true);
  assert.equal(fresh.writes.length,1);
});

test('an unacknowledged automatic worker read cannot enable an update',async()=>{
  const f=worker('text',[({data})=>{data.set(first,'out of date');return JSON.stringify(append('first',first));},done]);
  await assert.rejects(f.run(),{code:'read-mismatch'});
  assert.equal(f.writes.length,0);assert.deepEqual(f.records,[]);
});

test('windowed batch sends approved files once in canonical order and rereads all only on read-all',async()=>{
  const f=worker('target',[append('target'),{action:'read-all'},done],{stage:{
    reuseWorkerReads:true,batchWorkerReads:true,turnBudget:3
  }});
  await f.run();
  assert.deepEqual(attached(f.inputs[0]).map(row=>row.path),paths);
  assert.deepEqual(attached(f.inputs[2]).map(row=>row.path),paths);
  assert.ok(!f.inputs[2].includes('target!')||attached(f.inputs[2]).some(row=>row.content==='target!'));
  const reads=f.records.filter(row=>row.action==='read');
  assert.deepEqual(reads.map(row=>[row.path,row.batched,row.automatic]),[
    [first,true,true],[target,true,true],[other,true,true],
    [first,true,undefined],[target,true,undefined],[other,true,undefined]
  ]);
  assert.equal(f.writes.length,1);
});

test('windowed batch overflow falls back without partial batch evidence',async()=>{
  const f=worker('x'.repeat(50000),[read(0,first),done],{stage:{
    reuseWorkerReads:true,batchWorkerReads:true,turnBudget:2
  }});
  await f.run();
  assert.equal(f.records.some(row=>row.batched),false);
  assert.deepEqual(attached(f.inputs[0]).map(row=>row.path),[first]);
  assert.equal(f.records[0].automatic,true);
});

test('windowed batch split sends one bounded consecutive group per exact read-next',async()=>{
  const f=worker('x'.repeat(49000),[{action:'read-next'},{action:'read-next'},done],{stage:{
    reuseWorkerReads:true,batchWorkerReads:true,splitWorkerReads:true,turnBudget:3
  }});
  await f.run();
  const groups=f.inputs.map(input=>JSON.parse(input.split('\n').find(line=>line.startsWith('LORD_READ_GROUP='))?.slice('LORD_READ_GROUP='.length)??'null'));
  assert.deepEqual(groups.map(group=>[group.start,group.end,group.total,group.next]),[
    [0,1,3,'read-next'],[1,2,3,'read-next'],[2,3,3,null]
  ]);
  for(const input of f.inputs){
    assert.ok(Buffer.byteLength(attached(input).length?JSON.stringify(attached(input)):'' )<=49152);
    assert.equal(history(input).some(row=>row.action==='read'&&typeof row.result?.content==='string'),false);
    assert.equal(input.includes('LORD_EDIT_EXCERPTS='),false);
  }
  const reads=f.records.filter(row=>row.action==='read');
  assert.deepEqual(reads.map(row=>[row.path,row.batched,row.automatic]),[
    [first,true,true],[target,true,undefined],[other,true,undefined]
  ]);
});

test('windowed batch split rejects a different action before the next group',async()=>{
  const f=worker('x'.repeat(49000),[append('first',first),done],{stage:{
    reuseWorkerReads:true,batchWorkerReads:true,splitWorkerReads:true,turnBudget:2
  }});
  await f.run();
  assert.equal(f.writes.length,0);
  assert.equal(f.records.some(row=>row.batched),false);
  assert.ok(last(f.inputs[1]).result.error);
});

const splitStage={reuseWorkerReads:true,batchWorkerReads:true,splitWorkerReads:true};
const group=input=>JSON.parse(input.split('\n').find(l=>l.startsWith('LORD_READ_GROUP='))?.slice('LORD_READ_GROUP='.length)??'null');
const nextGroup={action:'read-next'};
const readAll={action:'read-all'};
function boundaryText(bytes){
  const prefix='境界😀\r\n"\\';
  const body=paths.map((path,i)=>{
    const content=['first',prefix,'another'][i];
    return {path,content,digest:sha256(content),next:null};
  });
  return prefix+'z'.repeat(bytes-Buffer.byteLength(JSON.stringify(body)));
}
const readbackFor=(f,ops)=>assessWorkerReadback({paths,operations:ops,report:'finished',read:path=>{
  const content=f.data.get(path);
  return {path,content,digest:sha256(content)};
}});

const progressStage={...splitStage,progressWorkerReads:true};
const progress=input=>JSON.parse(input.split('\n').find(line=>line.startsWith('LORD_READ_PROGRESS='))?.slice('LORD_READ_PROGRESS='.length)??'null');

const editStage={...progressStage,editReadTargets:[0]};
const editStatus=input=>JSON.parse(input.split('\n').find(s=>s.startsWith('LORD_EDIT_PROGRESS='))?.slice('LORD_EDIT_PROGRESS='.length)??'null');

test('edit progress distinguishes omitted complete files from visible repair source without changing handoffs',async()=>{
  const text=boundaryText(49153);
  const actions=[nextGroup,read(0,first),read(),read(24000),read(48000),append('first',first),readAll,nextGroup,done];
  const old=worker(text,actions,{stage:progressStage}),guided=worker(text,actions,{stage:editStage});
  await old.run();await guided.run();
  assert(old.inputs.every(s=>!editStatus(s)));
  assert.equal(editStatus(guided.inputs[0]),null);
  assert.deepEqual(editStatus(guided.inputs[1]),{confirmed:[0,1],current:[2],remaining:[],visible:[2],repair:[0]});
  assert.deepEqual(editStatus(guided.inputs[2]),{confirmed:[0,1,2],current:[],remaining:[],visible:[0,1,2],repair:[0]});
  assert.deepEqual(editStatus(guided.inputs[3]).remaining,[[1,24000]]);
  assert.deepEqual(editStatus(guided.inputs[4]).remaining,[[1,48000]]);
  const lastInput=guided.inputs[5];
  assert.deepEqual(editStatus(lastInput).current,[1]);
  assert(editStatus(lastInput).visible.includes(0));
  assert.match(lastInput,/修正候補の全文/);
  assert(guided.inputs.slice(6).every(s=>!editStatus(s)&&progress(s)));
  assert.deepEqual(guided.inputs.map(history),old.inputs.map(history));
  assert.deepEqual(guided.inputs.map(attached),old.inputs.map(attached));
  assert.deepEqual(guided.loads,old.loads);
  assert.deepEqual(guided.records,old.records);
  assert.equal(readbackFor(guided,guided.records).status,'verified');
  assert.deepEqual(readbackFor(guided,guided.records.slice(0,-1)).missing,[other]);
});

test('edit progress preserves explicit rereads, fresh per-attempt state and UTF-16 page boundaries',async()=>{
  const text='x'.repeat(23999)+'😀'+'y'.repeat(35000);
  const actions=[nextGroup,read(23999),read(47999),read(0,other),read(),read(23999),read(47999),done];
  const f=worker(text,actions,{stage:editStage});
  await f.run();
  assert.equal(editStatus(f.inputs[0]),null);
  const steps=f.inputs.slice(1).map(editStatus);
  assert.deepEqual(steps[0].confirmed,[0]);
  assert.deepEqual(steps[0].remaining,[[1,23999],[2,0]]);
  assert.deepEqual(steps[1].remaining,[[1,47999],[2,0]]);
  assert.deepEqual(steps[2].current,[1]);
  assert(!steps[2].visible.includes(1));
  assert.deepEqual(steps[3].remaining,[]);
  assert.deepEqual(steps[4].remaining,[[1,23999]]);
  assert.equal(last(f.inputs[5]).result.content,'x'.repeat(23999));
  assert.deepEqual(steps.at(-1).remaining,[]);
  assert.equal(f.records.filter(r=>r.path===target&&r.complete).length,2);
  const fresh=worker('new',[done],{stage:{...editStage,turnBudget:2}});
  await fresh.run();
  assert.deepEqual(editStatus(fresh.inputs[0]).confirmed,[]);
  assert.deepEqual(editStatus(fresh.inputs[0]).current,[0,1,2]);
  assert.equal(readbackFor(fresh,fresh.records).status,'no-write');
});

test('edit progress yields to both byte ceilings and never shortens the original group',async()=>{
  const text=boundaryText(49152);
  const original=worker(text,[done],{stage:{...progressStage,turnBudget:2}});
  await original.run();
  const guide=worker(text,[done],{stage:{...editStage,turnBudget:2}});
  await guide.run();
  assert.deepEqual(editStatus(guide.inputs[0]).visible,[0,1,2]);
  assert.equal(Buffer.byteLength(JSON.stringify(attached(guide.inputs[0]))),49152);
  const pad=196608-Buffer.byteLength(original.inputs[0]);
  const tight=worker(text,[done],{pad,stage:{...editStage,turnBudget:2}});
  await tight.run();
  assert.equal(Buffer.byteLength(tight.inputs[0]),196608);
  assert.equal(editStatus(tight.inputs[0]),null);
  assert.equal(tight.inputs[0],'x'.repeat(pad)+original.inputs[0]);
  assert.deepEqual(tight.records,original.records);
});

test('edit progress in the first round follows only real reads and ignores optional fragments',async()=>{
  const text='needle\n'+'長'.repeat(16500);
  const f=worker(text,[nextGroup,read(0,other),done],{stage:{...editStage,editReadTargets:[],excerptTask:'needle'}});
  await f.run();
  assert.equal(editStatus(f.inputs[0]),null);
  assert.equal(group(f.inputs[0]).next,'read-next');
  assert.deepEqual(editStatus(f.inputs[1]).remaining,[[2,0]]);
  assert.deepEqual(editStatus(f.inputs[2]).visible,[0,2]);
  assert.deepEqual(editStatus(f.inputs[2]).repair,[]);
  assert.equal(last(f.inputs[2]).result.content,'another');
  assert(excerpts(f.inputs[2]).some(row=>row.path===target&&row.fragments.some(part=>part.text.includes('needle'))));
  assert(!f.inputs[2].includes('長'.repeat(800)));
});

test('edit progress does not authorize a partial, expired, stale or unsent source',async()=>{
  for(const fault of ['partial','expired','before','after','unsent']){
    const text=boundaryText(49153);
    const f=worker(text,[nextGroup,()=>{
      if(fault==='after')f.data.set(other,'externally changed');
      if(fault==='unsent')throw Error('unsent');
      return JSON.stringify(read());
    },append(text),done],{stage:editStage,before(i,data,permission){
      if(i!==1)return;
      if(fault==='expired')permission.expires=0;
      if(fault==='before')data.set(first,'externally changed');
    }});
    if(fault==='partial'){
      await f.run();
      assert.deepEqual(editStatus(f.inputs[2]).remaining,[[1,24000]]);
      assert(last(f.inputs[3]).result.error);
    }else{
      await assert.rejects(f.run(),e=>(e.code??e.message)===(fault==='expired'?'permission':fault==='unsent'?'unsent':'read-mismatch'));
      assert.deepEqual(f.records.map(r=>r.path),[first,target]);
    }
    assert.equal(f.writes.length,0);
  }
});

test('edit progress stops on a successful write while R26 still requires the missing changes',async()=>{
  let reported;
  const status={required:[0,1],changed:[0],missing:[1]};
  const f=worker('small',[append('small'),readAll,{...done,changed:[0]}],{stage:{
    ...editStage,changeReport:{status:()=>status,declare:value=>{reported=value;}}
  }});
  await f.run();
  assert(f.inputs[0].includes('LORD_CHANGE_STATUS=')&&editStatus(f.inputs[0]));
  assert(f.inputs.slice(1).every(s=>!editStatus(s)&&progress(s)&&s.includes('LORD_CHANGE_STATUS=')));
  assert.match(f.inputs[2],/変更必須の対象/);
  assert.doesNotMatch(f.inputs[2],/重ねて読み直さず/);
  assert.deepEqual(reported,[0]);
});

test('read progress distinguishes confirmed from current split reads without changing authority',async()=>{
  const text=boundaryText(49152),actions=[append(text),readAll,nextGroup,done];
  const old=worker(text,actions,{stage:splitStage}),now=worker(text,actions,{stage:progressStage});
  await old.run();await now.run();
  assert(old.inputs.every(s=>!progress(s)));
  assert.equal(now.inputs[0],old.inputs[0]);
  assert.deepEqual(now.inputs.slice(1).map(progress),[
    {confirmed:[],current:[],remaining:[[0,0],[1,0],[2,0]]},
    {confirmed:[],current:[0,1],remaining:[[2,0]]},
    {confirmed:[0,1],current:[2],remaining:[]}
  ]);
  assert.match(now.inputs[3],/重ねて読み直さず/);
  assert.deepEqual(now.inputs.map(attached),old.inputs.map(attached));
  assert.deepEqual(now.inputs.map(history),old.inputs.map(history));
  assert.deepEqual(now.records,old.records);
  assert.deepEqual(now.loads,old.loads);
  assert.equal(readbackFor(now,now.records).status,'verified');
  assert.deepEqual(readbackFor(now,now.records.slice(0,-1)).missing,[other]);
});

test('read progress leaves intentional rereads available and resets all files on another successful write',async()=>{
  const f=worker('before',[append('before'),readAll,read(),append('before!'),readAll,done],{stage:progressStage});
  await f.run();
  assert.deepEqual(progress(f.inputs[2]),{confirmed:[],current:[0,1,2],remaining:[]});
  assert.deepEqual(progress(f.inputs[3]),{confirmed:[0,1,2],current:[],remaining:[]});
  assert.equal(last(f.inputs[3]).result.content,'before!');
  assert.deepEqual(progress(f.inputs[4]),{confirmed:[],current:[],remaining:[[0,0],[1,0],[2,0]]});
  assert.equal(f.writes.length,2);
  assert.deepEqual(readbackFor(f,f.records.slice(0,-3)).missing,paths);
  assert.equal(readbackFor(f,f.records).status,'verified');
});

test('read progress cannot join a pre-write prefix to a post-write tail or count an out-of-order page',async()=>{
  const text='a'.repeat(23999)+'😀'+'b'.repeat(10000);
  const f=worker(text,[append('first',first),read(23999),read(0,first),read(),read(23999),read(0,other),done],{stage:progressStage});
  await f.run();
  assert.deepEqual(progress(f.inputs[2]),{confirmed:[],current:[],remaining:[[0,0],[1,0],[2,0]]});
  assert.deepEqual(progress(f.inputs[4]),{confirmed:[0],current:[],remaining:[[1,23999],[2,0]]});
  assert.deepEqual(progress(f.inputs[5]),{confirmed:[0],current:[1],remaining:[[2,0]]});
  assert.deepEqual(progress(f.inputs[6]),{confirmed:[0,1],current:[2],remaining:[]});
  assert.equal(readbackFor(f,f.records).status,'verified');
});

test('read progress yields to an exact 192 KiB handoff and keeps every receipt',async()=>{
  const text='é'.repeat(10500),actions=[append(text),readAll,done];
  const probe=worker(text,actions,{stage:splitStage});
  await probe.run();
  const pad=196608-Buffer.byteLength(probe.inputs[2]);
  const legacy=worker(text,actions,{stage:splitStage,pad}),advised=worker(text,actions,{stage:progressStage,pad});
  await legacy.run();await advised.run();
  assert.equal(Buffer.byteLength(advised.inputs[2]),196608);
  assert.equal(advised.inputs[2],legacy.inputs[2]);
  assert.equal(progress(advised.inputs[2]),null);
  assert.deepEqual(advised.records,legacy.records);
  assert.equal(readbackFor(advised,advised.records).status,'verified');
});

test('read progress credits neither a failed handoff nor a reply that breaks a split chain',async()=>{
  const text=boundaryText(49152);
  for(const cause of ['missing-contact','stale','expired','malformed']){
    const f=worker(text,[append(text),readAll,()=>{
      if(cause==='missing-contact')throw Error('unsent');
      if(cause==='malformed')return JSON.stringify({action:'read-next',offset:0});
      return JSON.stringify(nextGroup);
    },done],{stage:progressStage,before(n,data,permission){
      if(n!==2)return;
      if(cause==='stale')data.set(first,'drift');
      if(cause==='expired')permission.expires=0;
    }});
    if(cause==='malformed'){
      await f.run();
      assert.deepEqual(progress(f.inputs[3]),{confirmed:[],current:[],remaining:[[0,0],[1,0],[2,0]]});
    }else await assert.rejects(f.run(),err=>(err.code??err.message)===(
      cause==='stale'?'read-mismatch':cause==='expired'?'permission':'unsent'));
    assert.equal(f.records.at(-1).action,'updated');
    assert.deepEqual(readbackFor(f,f.records).missing,paths);
  }
});

test('read progress cannot hide R24 feedback or count a host check as a read',async()=>{
  const f=worker('test',[append('test'),readAll,done],{stage:{...progressStage,
    precheckTest:async()=>({status:'mismatch',line:3})}});
  await f.run();
  assert.equal(progress(f.inputs[1]).confirmed.length,0);
  assert.deepEqual(progress(f.inputs[2]).current,[0,1,2]);
  assert.match(f.inputs[2],/LORD_TEST_FEEDBACK=/);
  assert.match(f.inputs[2],/テストの指摘を先に/);
  assert.doesNotMatch(f.inputs[2],/重ねて読み直さず/);
  assert.deepEqual(readbackFor(f,f.records.slice(0,-3)).missing,paths);
});

test('split mode keeps the R20 input through the exact byte boundary, then delivers contiguous whole files',async()=>{
  for(const bytes of [49151,49152,49153]){
    const text=boundaryText(bytes);
    const f=worker(text,bytes<49153?[done]:[nextGroup,done],{stage:{...splitStage,turnBudget:3,
      reviewReservation:{paths,remaining:10,focused:true}}});
    await f.run();
    if(bytes<=49152){
      const prior=worker(text,[done],{stage:{...splitStage,splitWorkerReads:false,turnBudget:3,
        reviewReservation:{paths,remaining:10,focused:true}}});
      await prior.run();
      assert.deepEqual(f.inputs,prior.inputs);
      assert.deepEqual(f.records,prior.records);
      assert.equal(group(f.inputs[0]),null);
    }else{
      assert.deepEqual(f.inputs.map(group),[
        {start:0,end:2,total:3,next:'read-next'},{start:2,end:3,total:3,next:null}
      ]);
      assert.deepEqual(f.inputs.flatMap(attached).map(x=>x.path),paths);
      assert.deepEqual(f.records.map(r=>r.path),paths);
      assert(f.inputs.every(input=>Buffer.byteLength(JSON.stringify(attached(input)))<=49152));
    }
  }
});

test('split accounts for the complete 192 KiB input even when the file array fits in 48 KiB',async()=>{
  const make=async(pad,actions)=>{
    const f=worker('b'.repeat(12000),actions,{pad,stage:{...splitStage,turnBudget:4,
      reviewReservation:{paths,remaining:10,focused:true}}});
    f.data.set(first,'a'.repeat(12000));
    f.data.set(other,'c'.repeat(16000));
    await f.run();
    assert.deepEqual(f.records.map(r=>r.path),paths);
    assert(f.records.every(r=>r.batched&&r.complete));
    return f;
  };
  const plain=await make(0,[done]);
  assert.equal(attached(plain.inputs[0]).length,3);
  assert.ok(Buffer.byteLength(JSON.stringify(attached(plain.inputs[0])))<49152);
  const probe=await make(168000,[nextGroup,done]);
  const pad=168000+196608-Buffer.byteLength(probe.inputs[0]);
  const exact=await make(pad,[nextGroup,done]);
  assert.equal(Buffer.byteLength(exact.inputs[0]),196608);
  assert.deepEqual(exact.inputs.map(i=>group(i).end),[2,3]);
  const over=await make(pad+1,[nextGroup,nextGroup,done]);
  assert.deepEqual(over.inputs.map(i=>group(i).end),[1,2,3]);
  assert.deepEqual(over.inputs.flatMap(attached),attached(plain.inputs[0]));
});

test('expectation precheck warns after a committed write, never grants reads and clears a corrected version',async()=>{
  const inspected=[];
  const f=worker('original',[append('original'),read(),append('original!'),readAll,done],{stage:{...splitStage,
    precheckTest:async(path,digest)=>{
      assert.equal(path,target);
      assert.equal(digest,sha256(f.data.get(path)));
      assert.equal(f.records.at(-1).action,'updated');
      inspected.push(digest);
      return inspected.length===1?{status:'mismatch',line:6,secret:'private bytes'}:{status:'clear',line:null};
    }}});
  await f.run();
  assert.deepEqual(inspected,[sha256('original!'),sha256('original!!')]);
  assert.deepEqual(f.inputs.map(input=>input.includes('LORD_TEST_FEEDBACK=')),[false,true,true,false,false]);
  assert(f.inputs[1].includes('"line":6')&&f.inputs[1].includes('期待値'));
  assert(f.inputs.every(input=>!input.includes('private bytes')));
  assert.equal(readbackFor(f,f.records.slice(0,-3)).missing.length,3);
  assert.equal(readbackFor(f,f.records).pass,true);
});

test('split read-all credits only acknowledged files after the last write, even when a one-byte edit crosses the limit',async()=>{
  const text=boundaryText(49152);
  const f=worker(text,[append(text),readAll,nextGroup,done],{stage:splitStage});
  await f.run();
  assert.equal(group(f.inputs[0]),null);
  assert.deepEqual(f.inputs.slice(2).flatMap(attached).map(r=>r.path),paths);
  assert(f.inputs.slice(2).every(input=>history(input).some(e=>e.action==='write'&&e.result.digest===sha256(text+'!'))));
  assert.deepEqual(readbackFor(f,f.records.slice(0,-1)).missing,[other]);
  assert(readbackFor(f,f.records).pass);
  assert.equal(f.records.filter(o=>o.batched&&o.automatic).length,3);
});

test('split continuation cannot accept an expired, changed or unsent group',async()=>{
  for(const fault of ['earlier','later','after','unsent','revoked']){
    const f=worker(boundaryText(49153),[nextGroup,({data})=>{
      if(fault==='unsent')throw Error('no contact');
      if(fault==='after')data.set(other,'changed');
      return JSON.stringify(done);
    }],{stage:splitStage,before(i,data,permission){
      if(i!==1)return;
      if(fault==='earlier')data.set(first,'changed');
      if(fault==='later')data.set(other,'changed');
      if(fault==='revoked')permission.expires=0;
    }});
    await assert.rejects(f.run(),e=>(e.code??e.message)===(fault==='revoked'?'permission':fault==='unsent'?'no contact':'read-mismatch'));
    assert.deepEqual(f.records.map(o=>o.path),[first,target]);
    assert.equal(f.writes.length,0);
  }
});

test('split never lets the caller choose a cursor or continue after an unrelated reply',async()=>{
  const f=worker(boundaryText(49153),[{action:'read-next',start:2},nextGroup,done],{stage:splitStage});
  await f.run();
  assert.deepEqual(f.records,[]);
  assert.equal(attached(f.inputs[1]).length+attached(f.inputs[2]).length,0);
  const legacy=worker('small',[nextGroup,done],{stage:{...splitStage,splitWorkerReads:false}});
  await legacy.run();
  assert(last(legacy.inputs[1]).result.error);
  const short=worker('x'.repeat(49000),[nextGroup,nextGroup],{stage:splitStage});
  await assert.rejects(short.run(),{code:'turn-budget-exhausted'});
  assert(!short.records.some(r=>r.path===other));
});

test('a file that cannot fit in its own group continues with real pages, including a UTF-16 boundary',async()=>{
  const long='a'.repeat(23999)+'😀'+'z'.repeat(30000);
  const f=worker(long,[nextGroup,read(23999),read(47999),read(0,other),done],{stage:splitStage});
  await f.run();
  assert.deepEqual(attached(f.inputs[0]).map(r=>r.path),[first]);
  assert.equal(last(f.inputs[1]).result.next,23999);
  assert.equal(last(f.inputs[2]).result.next,47999);
  assert.equal(last(f.inputs[3]).result.next,null);
  assert.deepEqual(f.records.filter(o=>o.path===target).map(o=>[!!o.batched,o.offset,o.complete]),
    [[false,0,false],[false,23999,false],[false,47999,true]]);
  assert.deepEqual(f.records.filter(o=>o.complete).map(o=>o.path),paths);
});

test('windowed batch checks every attached file and permission before granting receipts',async()=>{
  for(const fault of ['non-first change','expired']){
    const f=worker('target',[done,done],{stage:{reuseWorkerReads:true,batchWorkerReads:true},before(i,data,permission){
      if(i!==0)return;
      if(fault==='non-first change')data.set(other,'changed outside the first file');
      else permission.expires=0;
    }});
    await assert.rejects(f.run(),{code:fault==='expired'?'permission':'read-mismatch'});
    assert.equal(f.records.length,0);
    assert.equal(f.writes.length,0);
  }
});

test('read-all rejects extra fields without creating a batch receipt',async()=>{
  const f=worker('target',[{action:'read-all',path:target},done],{stage:{reuseWorkerReads:true,batchWorkerReads:true,turnBudget:2}});
  await f.run();
  assert.equal(f.records.filter(row=>row.batched).length,paths.length);
  assert.ok(last(f.inputs[1]).result.error);
});

test('an explicit batch overflow reports the safe regular-read route in the next input',async()=>{
  const f=worker('target',[append('target'),({data})=>{
    data.set(other,'x'.repeat(50000));return JSON.stringify({action:'read-all'});
  },done],{stage:{reuseWorkerReads:true,batchWorkerReads:true,turnBudget:3}});
  await f.run();
  assert.match(f.inputs[2],/通常の read/);
  assert.equal(f.records.filter(row=>row.batched).length,paths.length);
});

test('read-all on the last turn is rejected instead of returning an undefined stage result',async()=>{
  const f=worker('target',[append('target'),{action:'read-all'}],{stage:{reuseWorkerReads:true,batchWorkerReads:true,turnBudget:2}});
  await assert.rejects(f.run(),{code:'turn-budget-exhausted'});
});

test('batch rejects duplicate paths and an expired permission before loading any group file',async()=>{
  const duplicate=worker('target',[done],{stage:{reuseWorkerReads:true,batchWorkerReads:true,focusedPaths:[first,target,target]}});
  await assert.rejects(duplicate.run(),{code:'batch-read-invalid'});
  assert.equal(duplicate.inputs.length,0);
  assert.equal(duplicate.records.length,0);
  const expired=worker('target',[done,done],{stage:{reuseWorkerReads:true,batchWorkerReads:true}});
  expired.permission.expires=0;
  await assert.rejects(expired.run(),{code:'permission'});
  assert.equal(expired.loads.length,0);
  assert.equal(expired.records.length,0);
});

test('batch eligibility counts serialized UTF-8 bytes including filenames, escaping and metadata',async()=>{
  const prefix='文字😀\r\n"\\';
  const size=text=>Buffer.byteLength(JSON.stringify(paths.map((path,i)=>{
    const content=['first',text,'another'][i];
    return {path,content,digest:sha256(content),next:null};
  })));
  const exact=prefix+'z'.repeat(49152-size(prefix));
  assert.equal(size(exact),49152);
  for(const [text,eligible] of [[exact,true],[exact+'z',false],[exact.slice(0,-1)+'😀',false]]){
    const f=worker(text,[done],{stage:{turnBudget:2,reuseWorkerReads:true,batchWorkerReads:true,
      reviewReservation:{paths,remaining:6,focused:true}}});
    await f.run();
    const rows=attached(f.inputs[0]);
    assert.deepEqual(rows.map(r=>r.path),eligible?paths:[first]);
    if(eligible)assert.equal(rows[1].content,text);
    assert.equal(f.records.filter(r=>r.batched).length,eligible?3:0);
    // A failed size check must not read a second speculative copy of the group.
    assert.equal(f.loads.filter(p=>p===other).length,eligible?3:1);
  }
});

test('batch keeps one copy per handoff and preserves the edited version, receipts and unrelated original',async()=>{
  const text='NEW_BODY_MARKER'.padEnd(15000,'x');
  const f=worker(text,[append(text),read(),read(0,other),{action:'read-all'},append(text+'!'),done],
    {stage:{reuseWorkerReads:true,batchWorkerReads:true,excerptTask:'NEW_BODY_MARKER'}});
  await f.run();
  const input=f.inputs[4];
  assert.equal(attached(input).find(r=>r.path===target).content,text+'!');
  assert.equal(input.split('NEW_BODY_MARKER').length,2);
  assert.ok(!input.includes('LORD_EDIT_EXCERPTS='));
  assert(history(input).every(r=>r.action!=='read'||r.result.content===undefined));
  assert(history(input).some(r=>r.action==='write'&&r.result.digest===sha256(text+'!')));
  assert.deepEqual(f.writes.map(w=>w.content),[text+'!',text+'!!']);
});

test('a batch never spends the last worker-only turn or grants a partial read under a tight input limit',async()=>{
  const stage={reuseWorkerReads:true,batchWorkerReads:true};
  const lastOnly=worker('target',[done],{stage});
  await lastOnly.run();
  assert.deepEqual(attached(lastOnly.inputs[0]),[]);
  assert.deepEqual(lastOnly.records,[]);
  const large=worker('p'.repeat(16000),[done],{pad:184000,stage:{...stage,turnBudget:2}});
  await large.run();
  assert.ok(Buffer.byteLength(large.inputs[0])<=196608);
  assert.deepEqual(attached(large.inputs[0]).map(row=>row.path),[first]);
  assert.deepEqual(large.records.map(row=>row.path),[first]);
  assert.equal(large.records[0].batched,undefined);
});

test('read-all cannot be enabled on an older contract or with pairing disabled',async()=>{
  for(const stage of [{reuseWorkerReads:true},{batchWorkerReads:true,reuseWorkerReads:false},
    {batchWorkerReads:true,reuseWorkerReads:true,pairWorkerPages:false}]){
    const f=worker('v',[{action:'read-all'},done],{stage});
    await f.run();
    assert.equal(f.records.some(r=>r.batched),false);
    assert.deepEqual(attached(f.inputs[0]).map(r=>r.path),[first]);
    assert.ok(last(f.inputs[1]).result.error);
  }
});

const excerptStage={excerptTask:'Update report.since and report.until in the selected file.'};
const excerptLine='const start = report.since ?? "old-start";';
const source=excerptLine+'\r\n'+'// unrelated-body-marker\r\n'.padEnd(48000-excerptLine.length-2,' ')+'const end = report.until;\r\n'.padEnd(22000,' ');
const scan=[read(),read(24000),read(48000)];
const excerpts=input=>JSON.parse(input.split('\n').find(line=>line.startsWith('LORD_EDIT_EXCERPTS='))?.slice('LORD_EDIT_EXCERPTS='.length)??'[]');

test('only the opted-in worker can reuse exact omitted originals on the first complete pass',async()=>{
  const replacement=excerptLine.replace('old-start','new-start');
  const change={action:'write',path:target,before:sha256(source),edits:[{old:excerptLine,new:replacement}]};
  const f=worker(source,[...scan,change,change,...scan,done],{stage:excerptStage});
  const baseline=worker(source,[...scan,done]);
  await baseline.run();await f.run();
  assert.deepEqual(excerpts(baseline.inputs[3]),[]);
  assert.ok(!baseline.inputs[3].includes('old-start'));
  assert.ok(f.inputs.slice(0,3).every(input=>excerpts(input).length===0));
  const [row]=excerpts(f.inputs[3]);
  assert.equal(row?.path,target);
  assert.equal(row.digest,sha256(source));
  assert.ok(row.fragments.some(x=>x.text.includes(excerptLine)));
  for(const {offset,text} of row.fragments)assert.equal(text,source.slice(offset,offset+text.length));
  assert.ok(row.fragments.every(x=>!x.text.includes('report.until')));
  assert.ok(!f.inputs[3].includes('unrelated-body-marker'));
  assert.equal(last(f.inputs[3]).result.next,null);
  assert.deepEqual(f.writes.map(w=>w.content),[source.replace(excerptLine,replacement)]);
  assert.ok(f.inputs.slice(4).every(input=>!input.includes('old-start')));
  assert.ok(last(f.inputs[5]).result.error);
  const [updated]=excerpts(f.inputs.at(-1));
  assert.equal(updated?.digest,sha256(f.data.get(target)));
  assert.ok(updated.fragments.some(x=>x.text.includes(replacement)));
  assert.ok(!JSON.stringify(f.records).includes('old-start'));
  assert.equal(f.records.filter(op=>op.action==='read'&&op.path===target).length,6);
});

test('excerpt-only replays recheck the original file and permission on handoff and reply',async()=>{
  const invalid={...append(source),edits:[{old:'absent',new:'no-op'}]};
  for(const fault of ['before','after','revoked','pass']){
    const f=worker(source,[...scan,invalid,({data})=>{
      if(fault==='after')data.set(target,'replaced during handoff');
      return JSON.stringify(append(source));
    },done],{stage:excerptStage,before(i,data,permission){
      if(i!==4)return;
      if(fault==='before')data.set(target,'replaced before handoff');
      if(fault==='revoked')permission.expires=0;
    }});
    if(fault==='pass')await f.run();
    else await assert.rejects(f.run(),{code:fault==='revoked'?'permission':'read-mismatch'});
    assert.ok(last(f.inputs[4]).result.error);
    assert.equal(excerpts(f.inputs[4])[0]?.digest,sha256(source));
    assert.equal(f.writes.length,fault==='pass'?1:0);
    assert.equal(f.records.filter(o=>o.path===target&&o.action==='read').length,3);
  }
});

test('excerpts cannot bypass a restarted read, a missing page, the approved scope or the worker mode',async()=>{
  for(const actions of [
    [read(),read(48000)],[read(24000),read(48000)],
    [read(0,'unregistered.mjs')],[...scan,read()]
  ]){
    const f=worker(source,[...actions,append(source),done],{stage:excerptStage});
    await f.run();
    assert.equal(f.writes.length,0);
    assert.deepEqual(excerpts(f.inputs.at(-2)),[]);
    assert.ok(last(f.inputs.at(-1)).result.error);
  }
  const old=worker(source,[read(),read(12000),read(24000),read(36000),read(48000),read(60000),done],
    {stage:{...excerptStage,pairWorkerPages:false}});
  await old.run();
  assert.ok(old.inputs.every(input=>excerpts(input).length===0));
});

test('keep the original across other reads, but stop repeating an edited file on unrelated operations',async()=>{
  const f=worker(source,[...scan,read(0,other),append(source),...scan,read(0,other),done],{stage:excerptStage});
  await f.run();
  assert.equal(excerpts(f.inputs[4])[0]?.digest,sha256(source));
  assert.equal(excerpts(f.inputs[8])[0]?.digest,sha256(source+'!'));
  assert.equal(last(f.inputs[9]).path,other);
  assert.deepEqual(excerpts(f.inputs[9]),[]);
});

test('a summarized rewritten short file remains explicitly rereadable for a direct-digest correction',async()=>{
  const original='short version'.repeat(22);
  const once=original+'!';
  const f=worker(original,[read(),append(original),read(),read(0,other),read(),append(once),done],
    {stage:{reuseWorkerReads:true}});
  await f.run();
  const summary=history(f.inputs[4]).find(r=>r.action==='read'&&r.path===target);
  assert.ok(summary.result.omitted);
  assert.equal(summary.result.content,undefined);
  assert.equal(summary.result.digest,sha256(once));
  assert.equal(summary.result.next,null);
  assert.ok(!f.inputs[4].includes(once));
  // An explicit read restores the exact digest and body for the next diff.
  assert.ok(f.inputs[5].includes(once));
  assert.deepEqual(f.writes.map(write=>write.content),[once,once+'!']);
  assert.equal(f.writes[1].before,sha256(once));
  assert.equal(f.records.filter(op=>op.action==='read'&&op.path===target).length,3);
});

test('reuse keeps delivery-time drift protection for an immediate continuation or diff',async()=>{
  const text='x'.repeat(24001);
  const f=worker(text,[read(),read(24000),append(text),done],{stage:{reuseWorkerReads:true},before(i,data){
    if(i===2)data.set(target,'drifted');
  }});
  await assert.rejects(f.run(),{code:'read-mismatch'});
  assert.equal(f.writes.length,0);
});

test('worker reuse saves redundant physical loads only within a single validated handoff',async()=>{
  const text='p'.repeat(24000)+'😀';
  const actions=[read(),read(24000),append(text),done];
  const run=async reuseWorkerReads=>{
    const f=worker(text,actions,{stage:{reuseWorkerReads,reviewReservation:{paths,remaining:12,focused:true}}});
    await f.run();return f;
  };
  const prior=await run(false),fresh=await run(true);
  assert.deepEqual(fresh.inputs,prior.inputs);
  assert.deepEqual(fresh.records,prior.records);
  assert.deepEqual(fresh.writes,prior.writes);
  // Reserve -> automatic read, contiguous next page, and immediate diff base.
  assert.equal(prior.loads.length-fresh.loads.length,3);
  assert.equal(fresh.loads.filter(name=>name===target).length,6);
  assert.equal(fresh.loads.filter(name=>name===first).length,3);
});

test('an updated file is not hidden until the entire new version is read',async()=>{
  const text='a'.repeat(24001);
  const f=worker(text,[read(),read(24000),append(text),read(),read(0,other),append(text+'!'),done],
    {stage:{reuseWorkerReads:true}});
  await f.run();
  const page=history(f.inputs[5]).find(r=>r.action==='read'&&r.path===target);
  assert.equal(page.result.next,24000);
  assert.equal(page.result.content,'a'.repeat(24000));
  assert.equal(f.writes.length,1);
  assert.ok(last(f.inputs[6]).result.error);
});

test('a smaller replay never backfills a large previously omitted page or changes excerpts',async()=>{
  const text='const start = report.since;\n'.padEnd(44000,'x');
  const actions=[read(),read(24000),read(0,first),append('x'.repeat(9000),first),read(0,first),read(0,other),done];
  const make=async reuseWorkerReads=>{
    const f=worker(text,actions,{stage:{...excerptStage,reuseWorkerReads}});
    f.data.set(first,'x'.repeat(9000));
    await f.run();return f;
  };
  const prior=await make(false),fresh=await make(true);
  const old=history(prior.inputs.at(-1)),now=history(fresh.inputs.at(-1));
  const absent=old.findIndex(r=>r.path===target&&r.result.omitted);
  assert.ok(absent>=0);
  assert.deepEqual(now[absent],old[absent]);
  assert.deepEqual(excerpts(fresh.inputs.at(-1)),excerpts(prior.inputs.at(-1)));
  assert.ok(Buffer.byteLength(fresh.inputs.at(-1))<Buffer.byteLength(prior.inputs.at(-1)));
  assert.deepEqual(fresh.records,prior.records);
});

test('a failed handoff or a late change cannot authorize reuse of a reserved first file',async()=>{
  for(const kind of ['revoked','before','after','unsent']){
    const f=worker('v',[({data})=>{
      if(kind==='unsent')throw Error('unsent');
      if(kind==='after')data.set(first,'late');
      return JSON.stringify(append('first',first));
    },done],{stage:{reuseWorkerReads:true,reviewReservation:{paths,remaining:6,focused:true}},
      before(turn,data,permission){
        if(turn)return;
        if(kind==='before')data.set(first,'drift');
        if(kind==='revoked')permission.expires=0;
      }});
    await assert.rejects(f.run(),e=>kind==='unsent'?e.message==='unsent':e.code===(kind==='revoked'?'permission':'read-mismatch'));
    assert.deepEqual(f.records,[]);
    assert.deepEqual(f.writes,[]);
  }
});

test('optional excerpts never displace the latest page, a mutation receipt or the byte ceiling',async()=>{
  const text=('report.since="日時😀";\r\n'+' '.repeat(200)+'\r\n').repeat(300);
  const actions=[append('first',first),...scan,done];
  const off=worker(text,actions);
  await off.run();
  const pad=196608-Math.max(...off.inputs.map(x=>Buffer.byteLength(x)));
  const tight=worker(text,actions,{pad,stage:excerptStage});
  await tight.run();
  assert.equal(Math.max(...tight.inputs.map(x=>Buffer.byteLength(x))),196608);
  assert.equal(last(tight.inputs.at(-1)).result.next,null);
  assert.ok(history(tight.inputs.at(-1)).some(x=>x.action==='write'&&x.result.digest===sha256('first!')));
  for(const input of tight.inputs){
    const pageBytes=history(input).reduce((n,row)=>n+(row.result?.content?Buffer.byteLength(JSON.stringify(row.result.content)):0),0);
    const rows=excerpts(input);
    if(rows.length){
      const bytes=Buffer.byteLength(JSON.stringify(rows));
      assert.ok(bytes<=8192&&bytes+pageBytes<=48*1024);
    }
  }
});

test('worker pairing is disabled without the registered windowed diff contract',async()=>{
  for(const stage of [{windowed:false},{strictActions:false},{editMode:undefined},{registeredPath:undefined}]){
    const f=worker('x'.repeat(24001),[read(),done],{stage});
    await f.run();
    assert.equal(last(f.inputs[1]).result.next,12000);
    assert.ok(f.records.every(r=>r.pages===undefined));
  }
});
