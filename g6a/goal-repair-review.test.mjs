import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceStage,workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {manifest,sha256} from './tree-store-v2.mjs';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {repairPagePrompt,reviewEvidencePrompt} from './goal-stage-prompt.mjs';

function fixture(base,previous,current){
  const limits={maxFiles:6,maxEntries:6,maxBytes:2e6,maxFileBytes:1e6},objects=new Map();
  const store={limits,get:f=>{const bytes=objects.get(f.sha256);assert.equal(sha256(bytes),f.sha256);return bytes;}};
  const make=texts=>manifest(texts.map((text,i)=>{
    const body=Buffer.from(text),h=sha256(body);objects.set(h,body);
    return {path:i+'.txt',size:body.length,mode:'100644',sha256:h};
  }),limits);
  const baseline=make(base),previousCandidate=make(previous),candidate=make(current);
  const policy={paths:candidate.files.map(t=>t.path),planDigest:'plan',baselineDigest:baseline.digest,checks:[{id:'scope'}]};
  const record={...policy,candidateDigest:candidate.digest,iteration:2,attempt:'now',approval:'approved',
    digest:'checking',rows:[{id:'scope',pass:true}]};
  const previousInspection={iteration:1,attempt:'prior',digest:'bound'};
  return ()=>repairHandoff({record,previousInspection,previousCandidate,candidate,baseline,store,policy});
}
const packet=(session,compact=false)=>reviewEvidencePrompt(session.data(compact),compact,true,true);
const send=(session,page)=>session.received(repairPagePrompt(page,true));

test('only the version of the primary packet actually dispatched supplies coverage',()=>{
  const many=token=>Array.from({length:1100},(_,i)=>'a'+i+'\n'+token+'\n').join('');
  const create=fixture(['a'],[many('X')],[many('Y')]),s=create();
  const normal=packet(s),compact=packet(s,true);
  assert(normal.includes('"status":"complete"')&&compact.includes('"status":"truncated"'));
  assert.equal(s.receipt().deliveries.length,0);
  assert.throws(()=>s.next());
  assert.throws(()=>s.received('LORD_REVIEW_EVIDENCE={"repair":{"status":"complete"}}'));
  s.received(compact);
  assert.equal(s.receipt().complete,false);
  assert.deepEqual(s.receipt().missing,['0.txt']);
  const forged=s.receipt();forged.missing.length=0;
  assert.equal(s.receipt().complete,false);
  s.received(normal);
  assert.equal(s.receipt().complete,true);assert.equal(s.next(),null);
  assert.deepEqual(s.receipt().deliveries.map(d=>d.form),['compact','normal']);
});

for(const compact of [false,true])for(const remaining of [0,190]){
  test('repair pages recover an omitted '+(remaining?'file list':'repair marker')+' compact='+compact,()=>{
    const make=n=>fixture(['a'.repeat(n)],['c'.repeat(5000)],['b'])();
    const {repair,...base}=make(40000).data(compact);
    const s=make(40000+49152-Buffer.byteLength(JSON.stringify(base))-remaining);
    const input=packet(s,compact),data=JSON.parse(input.split('LORD_REVIEW_EVIDENCE=')[1]);
    assert.ok(remaining?data.repair&&!data.repair.files:!data.repair);
    assert(input.includes('read-repair'));s.received(input);
    assert.equal(s.receipt().complete,false);
    const page=s.next();assert(page.last);send(s,page);
    assert.equal(s.receipt().complete,true);
  });
}

test('two omitted files require every page and reject stale or unrequested fragments',()=>{
  const s=fixture(['a','b','c'],['q'.repeat(60000),'€'.repeat(19000),'d'],['x','y','e'])();
  s.received(packet(s,true));
  assert.deepEqual(s.receipt().missing,['0.txt','1.txt']);
  const first=s.next();
  assert(!first.last);assert.throws(()=>s.next());
  for(const invalid of [{...first,last:true},{...first,path:'outside'},{...first,candidateDigest:'other'}])
    assert.throws(()=>send(s,invalid));
  send(s,first);
  assert.deepEqual(s.receipt().missing,['0.txt','1.txt']);
  const second=s.next();
  assert.throws(()=>send(s,first));send(s,second);
  assert.deepEqual(s.receipt().missing,['1.txt']);
  const rest=s.next();
  assert.equal(rest.path,'1.txt');send(s,rest);send(s,s.next());
  assert.equal(s.receipt().complete,true);assert.equal(s.next(),null);
  assert.throws(()=>send(s,first));
  assert.doesNotMatch(JSON.stringify(s.receipt()),/qqqq|€|parts/);
});

test('a truncated cumulative delta alone does not block a fully disclosed repair',()=>{
  const s=fixture(['a'.repeat(60000)],['prior'],['current'])();
  const primary=packet(s,true),out=JSON.parse(primary.split('LORD_REVIEW_EVIDENCE=')[1]);
  assert(out.files[0].truncated);assert.equal(out.repair.status,'complete');
  s.received(primary);
  assert.equal(s.receipt().complete,true);
  assert.equal(s.next(),null);
});

test('a repair request cannot exceed the last turn or choose the previous file or offset',async()=>{
  const options={role:'reviewer',mode:'read',files:{},registeredPath:'x',strictActions:true,prompt:'test',
    check:()=>{},permission:{operations:[labels.list,labels.read],expires:Date.now()+30000},
    record:()=>assert.fail('no new file read'),repairSupplement:()=>assert.fail('unexpected disclosure')};
  let calls=0;
  await assert.rejects(workspaceStage({...options,turnBudget:1,invoke:async()=>{
    calls++;return '{"action":"read-repair"}';
  }}),e=>e.code==='turn-budget-exhausted');
  assert.equal(calls,1);
  const done='{"action":"goal-review","criteria":[]}';
  const value=await workspaceStage({...options,turnBudget:2,invoke:async()=>{
    calls++;return calls===2?'{"action":"read-repair","path":"outside","offset":9}':done;
  }});
  assert.equal(value,done);assert.equal(calls,3);
});

test('the context cap applies before a supplement is handed off',async()=>{
  let calls=0;
  await assert.rejects(workspaceStage({role:'reviewer',mode:'read',files:{},registeredPath:'x',strictActions:true,prompt:'test',
    check:()=>{},permission:{operations:[labels.list,labels.read],expires:Date.now()+30000},
    record:()=>assert.fail('no read'),repairSupplement:()=>({path:'x',digest:'version',prompt:'日'.repeat(65536)}),
    turnBudget:2,invoke:async()=>{calls++;return '{"action":"read-repair"}';}}),e=>e.code==='context-limit');
  assert.equal(calls,1);
});

test('a missing repair never overwrites a visible failure, unknown or explicit owner request',()=>{
  const missing={complete:false},scope={id:'scope',status:'verified'},test={id:'fails',status:'verified'};
  const ok={criteria:[scope,test]};
  assert.equal(requireRepairEvidence(ok,{complete:true}),ok);
  const result=requireRepairEvidence(ok,missing);
  assert.deepEqual(result.criteria.map(t=>t.status),['unverifiable','verified']);
  assert.equal(scope.status,'verified');
  for(const review of [
    {criteria:[scope,{...test,status:'unmet',cause:'specific failure'}]},
    {criteria:[{...scope,status:'unverifiable',cause:'unknown'},test]},
    {...ok,ownerDecision:{needed:true,reason:'ask'}}
  ])assert.equal(requireRepairEvidence(review,missing),review);
});
