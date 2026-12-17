import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceStage,workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';

const paths=['test.mjs','src.mjs','page.jsx'];
const originals=['FIRST_PRIVATE','SECOND_PRIVATE','BULK_PRIVATE'+'あ'.repeat(15000)];
const read=(path,offset=0)=>({action:'read',path,offset});
const append=(i,content=originals[i])=>({action:'write',path:paths[i],before:sha256(content),edits:[{append:'\nDONE'}]});
const done={action:'done',output:'done'};
const review={action:'goal-review',criteria:[]};
const supplied=prompt=>JSON.parse(prompt.split('\n').find(s=>s.startsWith('LORD_FILE_READS='))?.slice('LORD_FILE_READS='.length)??'[]');

function fixture({role='worker',contents=originals,focusedPaths=paths,windowed=false,invoke,turnBudget=6,onRead,check=()=>{},prompt='LEGACY_PROMPT'}={}){
  const records=[],inputs=[],current=new Map(paths.map((k,i)=>[k,contents[i]]));
  const reviewer=role==='reviewer';
  const files={
    read(path){
      if(!current.has(path))throw Error('outside scope');
      const content=current.get(path);onRead?.(path);
      return {path,content,digest:sha256(content)};
    },
    applyChange({path,before,content}){
      assert.equal(sha256(current.get(path)),before);
      current.set(path,content);
      return {path,digest:sha256(content),created:false};
    }
  };
  const run=()=>workspaceStage({role,mode:reviewer?'read':'edit',strictActions:true,registeredPath:paths[0],
    editMode:reviewer?undefined:'diff-v1',focusedPaths,windowed,compactReviewPrompt:reviewer?'COMPACT_REVIEW':undefined,
    permission:{operations:[labels.read,labels.list,...(reviewer?[]:[labels.write,labels.mkdir])],expires:Date.now()+30000},
    turnBudget,prompt,files,check,record:op=>records.push(op),
    invoke:async (prompt,confirmReads)=>{inputs.push(prompt);return JSON.stringify(invoke(inputs.length-1,prompt,current,confirmReads));}});
  return {run,inputs,records,current};
}

test('focused worker sends each file once, preserves write receipts and drops the old bodies',async()=>{
  const f=fixture({invoke:i=>i<3?append(i):done});
  await f.run();
  assert.deepEqual(f.records.filter(r=>r.action==='updated').map(r=>r.path),paths);
  assert.deepEqual(f.inputs.map(s=>supplied(s).map(r=>r.path)),[[paths[0]],[paths[1]],[paths[2]],[]]);
  for(const [i,path] of paths.entries()){
    assert.equal(f.current.get(path),originals[i]+'\nDONE');
    assert.equal(f.inputs.filter(s=>s.includes(originals[i])).length,1);
    assert.ok(f.inputs.at(-1).includes(sha256(f.current.get(path))));
  }
  assert.doesNotMatch(JSON.stringify(f.records),/_PRIVATE/);
  assert.equal(f.records.filter(x=>x.action==='read'&&x.complete).length,3);
});

test('complete reviewer bundle is available even on the final turn and includes every byte',async()=>{
  const f=fixture({role:'reviewer',turnBudget:1,invoke:()=>review});
  await f.run();
  const input=f.inputs[0];
  assert.match(input,/COMPACT_REVIEW/);
  assert.doesNotMatch(input,/LEGACY_PROMPT|確認不能とし/);
  assert.deepEqual(supplied(input).map(r=>[r.path,r.content,r.digest,r.next]),paths.map((p,i)=>[p,originals[i],sha256(originals[i]),null]));
  assert.deepEqual(f.records.map(r=>[r.action,r.path,r.complete]),paths.map(p=>['read',p,true]));
});

test('no automatic read receipt if dispatch, validation or the reply fails',async()=>{
  for(const failure of ['reject','invalid','revoked']){
    let cancel=false;
    const f=fixture({role:'reviewer',check(){if(cancel)throw Error('revoked');},invoke:()=>{
      if(failure==='reject')throw Error('not sent');
      if(failure==='invalid')return 'x'.repeat(65536);
      cancel=true;return review;
    }});
    await assert.rejects(f.run());
    assert.deepEqual(f.records,[]);
  }
});

test('an automatic worker read is revalidated at handoff, before granting edit authority',async()=>{
  const f=fixture({invoke:(i,prompt,current,confirm)=>{
    current.set(paths[0],'foreign edit');
    confirm();
    return append(0);
  }});
  await assert.rejects(f.run(),error=>error.code==='read-mismatch');
  assert.equal(f.current.get(paths[0]),'foreign edit');
  assert.deepEqual(f.records,[]);
});

test('a failed edit keeps enough context to retry without skipping to another file',async()=>{
  const ops=[{...append(0),edits:[{old:'not found',new:'x'}]},append(0),append(1),done];
  const f=fixture({focusedPaths:paths.slice(0,2),invoke:i=>ops[i]});
  await f.run();
  assert.match(f.inputs[1],/FIRST_PRIVATE/);
  assert.doesNotMatch(f.inputs[1],/SECOND_PRIVATE/);
  assert.doesNotMatch(f.inputs[2],/FIRST_PRIVATE/);
  assert.match(f.inputs[2],/SECOND_PRIVATE/);
  assert.equal(f.records.filter(r=>r.action==='updated').length,2);
});

test('a worker can request a related file and both written versions are retired',async()=>{
  const ops=[read(paths[1]),append(0),append(1),append(2),done];
  const f=fixture({invoke:i=>ops[i]});
  await f.run();
  assert.match(f.inputs[1],/FIRST_PRIVATE/);assert.match(f.inputs[1],/SECOND_PRIVATE/);
  assert.doesNotMatch(f.inputs[2],/FIRST_PRIVATE/);
  assert.doesNotMatch(f.inputs[3],/SECOND_PRIVATE/);
  assert.doesNotMatch(f.inputs.at(-1),/_PRIVATE/);
  assert.equal(f.records.filter(r=>r.action==='updated').length,3);
});

test('oversized or heavily escaped reviewer data falls back without fabricated full reads',async()=>{
  for(const text of ['x'.repeat(205000),'\t'.repeat(108000)]){
    const f=fixture({role:'reviewer',contents:[originals[0],originals[1],text],invoke:i=>i===0?read(paths[2]):review});
    await f.run();
    assert.ok(f.inputs.every(s=>s.includes('LEGACY_PROMPT')&&!s.includes('COMPACT_REVIEW')&&Buffer.byteLength(s)<=196608));
    assert.deepEqual(f.records.map(r=>[r.path,r.complete]),[[paths[2],false]]);
    assert.doesNotMatch(f.inputs[0],/FIRST_PRIVATE|SECOND_PRIVATE/);
  }
});

test('oversized worker retains sequential page checks and strips all obsolete pages after writing',async()=>{
  const long='p'.repeat(197000),ops=[];
  for(let offset=0;offset<long.length;offset+=12000)ops.push(read(paths[0],offset));
  ops.push(append(0,long),done);
  const f=fixture({focusedPaths:[paths[0]],contents:[long,'',''],turnBudget:ops.length,invoke:i=>ops[i]});
  await f.run();
  assert.equal(f.current.get(paths[0]),long+'\nDONE');
  assert.equal(f.records.filter(r=>r.action==='read'&&r.complete).length,1);
  assert.ok(f.inputs.every(s=>Buffer.byteLength(s)<=196608));
  assert.doesNotMatch(f.inputs.at(-1),/p{100}/);
});

test('explicit reread returns the new version and a stale digest cannot edit it',async()=>{
  const changed=originals[0]+'\nDONE';
  const ops=[append(0),append(0),read(paths[0]),append(0,changed),done];
  const f=fixture({focusedPaths:[paths[0]],invoke:i=>ops[i]});
  await f.run();
  assert.equal(f.current.get(paths[0]),changed+'\nDONE');
  assert.equal(f.records.filter(r=>r.action==='updated').length,2);
  assert.ok(f.inputs[3].includes(JSON.stringify(changed)));
  assert.doesNotMatch(f.inputs.at(-1),/FIRST_PRIVATE/);
});

test('legacy contracts and a planner never prefetch the source',async()=>{
  for(const opt of [{focusedPaths:null},{role:'planner'},{role:'reviewer',focusedPaths:null}]){
    const f=fixture({...opt,invoke:()=>opt.role==='reviewer'?review:done});
    await f.run();
    assert.deepEqual(f.records,[]);
    assert.doesNotMatch(f.inputs[0],/_PRIVATE|LORD_FILE_READS=|COMPACT_REVIEW/);
  }
});

const historyOf=prompt=>JSON.parse(prompt.split('\n').at(-1));

test('windowed reads retire old pages while preserving small references, offsets and complete-version evidence',async()=>{
  const long=Array.from({length:18},(_,i)=>('segment-'+i+':').padEnd(12000,'x')).join('');
  const ops=[read(paths[0]),...Array.from({length:18},(_,i)=>read(paths[2],i*12000)),read(paths[1]),review];
  const make=windowed=>fixture({role:'reviewer',windowed,contents:[originals[0],originals[1],long],
    turnBudget:ops.length,invoke:i=>ops[i]});
  const old=make(false),f=make(true);
  await old.run();await f.run();
  assert.deepEqual(f.records,old.records);
  const bytes=inputs=>inputs.reduce((n,s)=>n+Buffer.byteLength(s),0);
  assert.ok(bytes(f.inputs)<bytes(old.inputs)*0.7);
  for(const [i,input] of f.inputs.entries()){
    assert.ok(Buffer.byteLength(input)<=196608);
    if(!i)continue;
    const rows=historyOf(input);
    const last=rows.at(-1),request=ops[i-1];
    assert.equal(last.path,request.path);
    assert.equal(last.result.content,f.current.get(last.path).slice(request.offset,request.offset+12000));
    assert.equal(rows.length,i);
    assert.equal(rows[0].result.content,originals[0]);
    for(const row of rows.filter(r=>r.path===paths[2])){
      assert.equal(row.result.digest,sha256(long));
      assert.equal(row.result.next,Math.min(row.offset+12000,long.length)===long.length?null:row.offset+12000);
      assert.equal(!!row.result.evidence,row.result.next===null);
    }
  }
  const end=historyOf(f.inputs.at(-1));
  assert.equal(end[1].result.content,undefined);
  assert.equal(end[1].offset,0);
  assert.equal(end[1].result.next,12000);
  assert.match(end[1].result.omitted,/offset/);
  assert.equal(end.at(-2).result.evidence.observed,true);
  assert.ok(f.inputs.at(-1).includes('LORD')&&f.inputs.at(-1).includes('goal-review'));
});

test('windowed worker permits targeted rereads, keeps write receipts and cannot use a partial or stale read',async()=>{
  const long=Array.from({length:18},(_,i)=>String(i).padEnd(12000,'字')).join('');
  const revised=long+'\nDONE';
  const ops=[read(paths[2]),read(paths[2],24000),append(2,long),
    ...Array.from({length:18},(_,i)=>read(paths[2],i*12000)),read(paths[2],36000),append(2,long),
    read(paths[2],36000),append(2,long),done];
  const f=fixture({windowed:true,contents:['','',long],focusedPaths:[paths[2]],turnBudget:ops.length,invoke:i=>ops[i]});
  await f.run();
  const after=historyOf(f.inputs.at(-1));
  assert.equal(f.current.get(paths[2]),revised);
  assert.equal(f.records.filter(o=>o.action==='updated').length,1);
  assert.equal(f.records.filter(o=>o.action==='read'&&o.complete&&o.digest===sha256(revised)).length,0);
  assert.ok(after.some(o=>o.action==='write'&&o.result.digest===sha256(revised)));
  assert.ok(after.some(o=>o.action==='read'&&o.offset===36000&&o.result.content===revised.slice(36000,48000)));
  assert.ok(!after.some(o=>o.result?.digest===sha256(long)));
  assert.ok(after.at(-1).result.error);
  const before=historyOf(f.inputs.at(-4));
  assert.ok(before.some(o=>o.result?.omitted));
  assert.equal(before.at(-1).result.content,long.slice(36000,48000));
});

test('windowed history keeps the newest heavily escaped page intact even above the replay allowance',async()=>{
  const s='\u0001'.repeat(36000);
  const ops=[read(paths[2]),read(paths[2],12000),read(paths[2],24000),review];
  const f=fixture({role:'reviewer',windowed:true,contents:['','',s],invoke:i=>ops[i]});
  await f.run();
  assert.equal(historyOf(f.inputs.at(-1)).at(-1).result.content,s.slice(24000));
  assert.equal(historyOf(f.inputs.at(-1)).at(-2).result.content,undefined);
  assert.equal(f.records.filter(o=>o.complete).length,1);
});

test('windowed automatic follow-up does not reattach retired pages or discard prior write receipts',async()=>{
  const long='large-start'.padEnd(90000,'z');
  const ops=[...Array.from({length:8},(_,i)=>read(paths[2],12000*i)),append(0),append(1),done];
  const f=fixture({windowed:true,contents:[originals[0],originals[1],long],turnBudget:ops.length,invoke:i=>ops[i]});
  await f.run();
  const follow=f.inputs.at(-2);
  assert.equal(supplied(follow)[0].path,paths[1]);
  assert.ok(historyOf(follow).some(r=>r.action==='write'&&r.result.digest===sha256(originals[0]+'\nDONE')));
  assert.ok(!follow.includes('large-start'));
  assert.equal(historyOf(f.inputs.at(-1)).filter(r=>r.action==='write'&&r.result.digest).length,2);
});

test('windowed review cannot use an omitted newest page when the full prompt does not fit',async()=>{
  const f=fixture({role:'reviewer',windowed:true,prompt:'x'.repeat(190000),contents:['','','r'.repeat(210000)],
    invoke:i=>i?review:read(paths[2])});
  await assert.rejects(f.run(),e=>e.code==='context-limit');
  assert.equal(f.inputs.length,1);
  assert.equal(f.records.filter(o=>o.complete).length,0);
});
