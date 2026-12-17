import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceStage,workspaceOperationLabels} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';

const target='sample.mjs',other='long.mjs',limit=196608;
const read=(offset,path=target)=>({action:'read',path,offset});
const review={action:'goal-review',criteria:[]};
const history=input=>JSON.parse(input.split('\n').at(-1));
const last=input=>history(input).at(-1);
const page=12000;

function reviewer(content,actions,options={}){
  const bodies=new Map([[target,content],[other,'NO_OTHER_FILE_BODY'.repeat(14000)]]);
  const inputs=[],records=[];
  let active=true;
  const files={read(path){
    if(!bodies.has(path))throw Error('outside scope');
    const value=bodies.get(path);
    return {path,digest:sha256(value),content:value};
  }};
  const run=()=>workspaceStage({
    role:'reviewer',mode:'read',strictActions:true,windowed:true,pairReviewPages:true,
    registeredPath:target,focusedPaths:[target,other],compactReviewPrompt:'all files',
    prompt:'x'.repeat(options.pad??0)+'review',turnBudget:actions.length,
    permission:{operations:[workspaceOperationLabels.list,workspaceOperationLabels.read],expires:Date.now()+60000},
    check:()=>{if(!active)throw Error('revoked');},record:op=>{records.push(op);options.onRecord?.(op,bodies);},files,
    invoke:async(input,confirm)=>{
      assert.ok(Buffer.byteLength(input)<=limit);
      assert.ok(!input.includes('NO_OTHER_FILE_BODY'));
      const n=inputs.push(input)-1;
      options.beforeContact?.(n,bodies);
      confirm?.();
      const answer=actions[n];
      if(typeof answer==='function')return answer({bodies,records,cancel:()=>{active=false;}});
      return JSON.stringify(answer);
    },
    ...options.stage
  });
  return {run,inputs,records,bodies};
}

test('pairs consecutive pages of just the requested file, delivering the final page before the final verdict',async()=>{
  const body='a'.repeat(page)+'b'.repeat(page)+'終'.repeat(100);
  const f=reviewer(body,[read(0),read(24000),({records})=>{
    assert.equal(records.length,1);
    assert.equal(records[0].complete,false);
    return JSON.stringify(review);
  }]);
  await f.run();
  assert.equal(last(f.inputs[1]).result.next,24000);
  assert.equal(last(f.inputs[1]).result.content,body.slice(0,24000));
  assert.equal(last(f.inputs[1]).result.evidence,undefined);
  const end=last(f.inputs[2]);
  assert.equal(end.offset,24000);assert.equal(end.result.next,null);
  assert.equal(end.result.content,body.slice(24000));
  assert.deepEqual(end.result.evidence,{kind:'read',path:target,observed:true});
  assert.match(f.inputs[2],/読み取り済み証拠の参照/);
  assert.deepEqual(f.records.map(r=>[r.path,r.offset,r.end,r.pages,r.complete]),[
    [target,0,24000,2,false],[target,24000,24100,1,true]]);
  assert.ok(f.records.every(r=>r.digest===sha256(body)&&!('content' in r)));
});

test('exact serialized terminal prompt fits two pages at the byte ceiling; one extra byte falls back without evidence',async()=>{
  const body='\u0001'.repeat(24000);
  const measure=async pad=>{
    const f=reviewer(body,[read(0),review],{pad});await f.run();return f;
  };
  const base=await measure(0);
  assert.equal(last(base.inputs[1]).result.content,body);
  const padding=limit-Buffer.byteLength(base.inputs[1]);
  const exact=await measure(padding);
  assert.equal(Buffer.byteLength(exact.inputs[1]),limit);
  assert.equal(exact.records[0].complete,true);
  const reduced=await measure(padding+1);
  assert.equal(last(reduced.inputs[1]).result.next,page);
  assert.equal(last(reduced.inputs[1]).result.content,body.slice(0,page));
  assert.equal(last(reduced.inputs[1]).result.evidence,undefined);
  assert.doesNotMatch(reduced.inputs[1],/読み取り済み証拠の参照/);
  assert.deepEqual(reduced.records.map(r=>[r.pages,r.complete]),[[1,false]]);
  const none=reviewer(body,[read(0),review],{pad:130000});
  await assert.rejects(none.run(),{code:'context-limit'});
  assert.equal(none.inputs.length,1);assert.deepEqual(none.records,[]);
});

test('a fallback page is followed from its true next offset; no partial second page or broken Unicode',async()=>{
  const body='\t'.repeat(11999)+'😀'+'\u0002'.repeat(15000)+'終';
  const f=reviewer(body,[read(0),read(11999),read(23999),review],{pad:115000});
  await f.run();
  const chunks=f.inputs.slice(1).map(s=>last(s).result);
  assert.deepEqual(chunks.map(c=>c.next),[11999,23999,null]);
  assert.ok(chunks.every(c=>c.content.isWellFormed()));
  assert.equal(chunks.map(c=>c.content).join(''),body);
  assert.equal(f.records.filter(e=>e.complete).length,1);
});

test('long lines, escaped text, empty files and non-BMP boundaries preserve every code unit',async()=>{
  for(const text of ['', '語'.repeat(12001),'\\'.repeat(12000)+'\r\n"', 'x'.repeat(23999)+'😀終']){
    const end=text.length>24000?23999:null;
    const f=reviewer(text,[read(0),...(end?[read(end)]:[]),review]);
    await f.run();
    const chunks=f.inputs.slice(1).map(i=>last(i).result.content);
    assert.equal(chunks.join(''),text);assert.ok(chunks.every(c=>c.isWellFormed()));
    assert.equal(f.records.at(-1).complete,true);
    assert.equal(f.records.at(-1).end,text.length);
  }
});

test('an omitted, skipped, overlapping or unapproved range cannot become complete',async()=>{
  for(const requests of [[read(12000)],[read(0),read(24001)],[read(0),read(18000)],[read(0,'elsewhere')]]){
    const f=reviewer('a'.repeat(31000),[...requests,review]);
    await f.run();assert.ok(!f.records.some(r=>r.complete));
    assert.ok(!last(f.inputs.at(-1)).result.evidence);
    assert.doesNotMatch(f.inputs.at(-1),/読み取り済み証拠の参照/);
  }
});

test('no paired read proof for an unreturned call, invalid response, revocation or changed candidate',async()=>{
  for(const failure of ['unsent','empty','oversized','cancelled','before-contact','after-contact']){
    const f=reviewer('x'.repeat(23000),[read(0),({bodies,cancel})=>{
      if(failure==='unsent')throw Error('connection rejected');
      if(failure==='empty')return '';
      if(failure==='oversized')return 'y'.repeat(65537);
      if(failure==='cancelled')cancel();
      if(failure==='after-contact')bodies.set(target,'new value');
      return JSON.stringify(review);
    }],{beforeContact(n,bodies){if(n===1&&failure==='before-contact')bodies.set(target,'new value');}});
    await assert.rejects(f.run(),e=>failure.includes('contact')?e.code==='read-mismatch':true);
    assert.deepEqual(f.records,[],failure);
  }
});

test('a version change while asking for the next chunk never splices two file versions',async()=>{
  const f=reviewer('a'.repeat(25000),[read(0),read(24000),review],{
    onRecord(op,bodies){if(!op.complete)bodies.set(target,'z'.repeat(25000));}
  });
  await assert.rejects(f.run(),{code:'read-mismatch'});
  assert.ok(!f.records.some(r=>r.complete));
});

test('ordinary and correction reads are not paired; small all-in-one reviews still work',async()=>{
  for(const override of [{pairReviewPages:false},{windowed:false},{registeredPath:undefined},{correctingReview:true}]){
    const f=reviewer('x'.repeat(24000),[read(0),review],{stage:override});
    await f.run();
    assert.equal(last(f.inputs[1]).result.content.length,page);
    assert.equal(f.records[0].complete,false);
  }
  const f=reviewer('x'.repeat(16000),[review],{stage:{focusedPaths:[target]}});
  await f.run();
  assert.match(f.inputs[0],/LORD_FILE_READS=/);
  assert.equal(f.records[0].automatic,true);
});

test('pairing cannot push an already-fitting complete reviewer bundle over the limit',async()=>{
  const fixture=(pairReviewPages,compactReviewPrompt)=>reviewer('x'.repeat(180000),[review],
    {stage:{focusedPaths:[target],pairReviewPages,compactReviewPrompt}});
  const probe=fixture(false,'compact');
  await probe.run();
  const header='compact'+'h'.repeat(limit-Buffer.byteLength(probe.inputs[0]));
  const one=fixture(false,header),two=fixture(true,header);
  await one.run();await two.run();
  assert.equal(Buffer.byteLength(one.inputs[0]),limit);
  assert.ok(two.inputs[0]===one.inputs[0]);
  assert.equal(two.records[0].automatic,true);
});

test('no review observation if the read permission expires at the handoff',async()=>{
  const permission={operations:[workspaceOperationLabels.read,workspaceOperationLabels.list],expires:Date.now()+60000};
  const f=reviewer('x'.repeat(22000),[read(0),review],{
    stage:{permission},beforeContact(index){if(index===1)permission.expires=0;}
  });
  await assert.rejects(f.run(),{code:'permission'});
  assert.deepEqual(f.records,[]);
});
