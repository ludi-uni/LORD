import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceStage,workspaceOperationLabels as ops} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';

const first='a.mjs',target='b.mjs',other='c.mjs',paths=[first,target,other];
const read=(offset=0,path=target)=>({action:'read',path,offset});
const append=(before,path=target)=>({action:'write',path,before:sha256(before),edits:[{append:'!'}]});
const done={action:'done',output:'finished'};
const history=s=>JSON.parse(s.split('\n').at(-1));
const last=s=>history(s).at(-1);
const attached=s=>JSON.parse(s.split('\n').find(l=>l.startsWith('LORD_FILE_READS='))?.slice('LORD_FILE_READS='.length)??'[]');

function worker(text,actions,options={}){
  const data=new Map([[first,'first'],[target,text],[other,'another']]);
  const records=[],inputs=[],writes=[];
  const permission={operations:[ops.list,ops.read,ops.mkdir,ops.write],expires:Date.now()+60000};
  const files={
    read(path){
      assert.ok(paths.includes(path));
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
  return {run,inputs,data,records,writes};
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
