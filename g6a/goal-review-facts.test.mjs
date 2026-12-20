import assert from 'node:assert/strict';
import test from 'node:test';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {reviewEvidencePrompt,repairPagePrompt} from './goal-stage-prompt.mjs';
import {manifest,sha256} from './tree-store-v2.mjs';
import {nextGoalDecision,parseGoalReview} from './goal-loop.mjs';

const item=(s,k)=>JSON.parse(s.split('\n').find(l=>l.startsWith(k+'='))?.slice(k.length+1)??'null');
const more={action:'read-repair'};
function prepare(second='AB45',compact=true){
  const objects=new Map(),limits={maxFiles:6,maxEntries:10,maxBytes:500000,maxFileBytes:200000};
  const store={limits,get:f=>objects.get(f.sha256)};
  function tree(values){
    return manifest(values.map((s,i)=>{
      const b=Buffer.from(s),d=sha256(b);objects.set(d,b);
      return {path:'m'+i,mode:'100644',size:b.length,sha256:d};
    }),limits);
  }
  const table=v=>'/* old\n'+'q'.repeat(37000)+'\nBUILD_TAG='+v+'\n'+'z'.repeat(17000)+'\n*/\n';
  const current=['test\n','source\n','next\n','same\n'];
  const baseline=tree(['a','b','c','same\n']),candidate=tree(current);
  const previousCandidate=tree(['test\n'+table('AB45'),table(second)+'source\n','old\n','same\n']);
  const checks=[{id:'scope',description:'Both removed BUILD_TAG values must be equal.'},{id:'other',description:'test'}];
  const policy={paths:candidate.files.map(t=>t.path),checks,repairReview:'previous-v3',baselineDigest:baseline.digest,planDigest:'v3'};
  const record={iteration:2,rows:checks.map(v=>({...v,pass:true})),planDigest:'v3',candidateDigest:candidate.digest,baselineDigest:baseline.digest};
  const s=repairHandoff({record,previousCandidate,candidate,baseline,store,policy,previousInspection:{iteration:1}});
  const c=s.continuity,packet=s.data(compact);
  const start=reviewEvidencePrompt(packet,compact,true,true,true,true)+'\n[]';
  const reads=candidate.files.map(t=>({path:t.path,digest:t.sha256}));
  s.received(start);
  function deliver(op=more,limit=196608,view=t=>t){
    assert.deepEqual(c.handle(op,reads),more);
    const page=s.next();
    const prompt=repairPagePrompt(page,!page.last||s.receipt().missing.length>1,true,true)+'\n[]';
    const text=c.attach(prompt,limit);
    assert(Buffer.byteLength(text)<=196608);
    assert(Buffer.byteLength(JSON.stringify(page))+Buffer.byteLength(JSON.stringify(item(text,'LORD_REVIEW_STATE')))<=49152);
    s.received(view(text));
    return item(text,'LORD_REVIEW_STATE');
  }
  const accept=op=>parseGoalReview(JSON.stringify(op),{criteria:checks,reviewContinuity:c});
  return {s,c,packet,reads,deliver,accept};
}
function pending(note){return {...more,progress:[{id:'scope',status:'pending',note}]};}
function mismatch(brief){return {different:brief.facts.map(t=>t.ref)};}
const issue=basis=>({action:'review-unmet',id:'scope',cause:'inconsistent source',...(basis?{basis}:{})});

test('v3 keeps source-backed observations through a note overwrite and explicitly counts delivered changes',()=>{
  const {s,packet,deliver}=prepare();
  assert.deepEqual(packet.repair.files.map(t=>t.complete),[false,false,true,true]);
  const p1=deliver(pending('BUILD_TAG=imaginary'));
  assert.deepEqual(p1.brief.facts,[]);
  const p2=deliver();assert.equal(p2.brief.facts[0].value,'AB45');
  const p3=deliver(pending('tag AB45'));
  const p4=deliver(pending('still checking'));
  assert.equal(p4.progress[0].note,'still checking');
  assert.deepEqual(p2.brief.facts[0],p3.brief.facts[0]);
  assert.deepEqual(p4.brief.facts[0],p2.brief.facts[0]);
  assert.deepEqual(p4.brief.facts.map(f=>[f.path,f.value]),[['m0','AB45'],['m1','AB45']]);
  assert.deepEqual(p3.brief.files.map(f=>f.complete),[true,false,true,true]);
  assert.deepEqual(p4.brief.files.map(f=>[f.complete,f.changeCount,f.deletions]),[[true,1,1],[true,1,1],[true,1,0],[true,0,0]]);
  assert.equal(s.receipt().complete,true);
});

for(const key of ['equal','different','no basis','unknown reference','same reference','explicit unknown']){
  test('v3 early review only returns a substantiated conflict: '+key,()=>{
    const {s,c,deliver,reads,accept}=prepare(key==='different'?'ZZ90':'AB45');
    deliver();deliver();deliver();const {brief}=deliver();
    const basis=mismatch(brief);
    if(key==='unknown reference')basis.different[1]='bad';
    if(key==='same reference')basis.different[1]=basis.different[0];
    const op=key==='explicit unknown'?{action:'review-unverifiable',id:'scope',cause:'cannot establish a discrepancy'}:
      issue(key==='no basis'?null:basis);
    const result=c.handle(op,reads),review=accept(result),verified=key==='different';
    assert.equal(c.early(),verified);assert.equal(c.matches(review),true);
    assert.equal(review.criteria[0].status,verified?'unmet':'unverifiable');
    assert.equal(nextGoalDecision({review,iteration:2,continueUnmet:c.early()}).state,verified?'continue':'held');
    assert(!c.matches({criteria:[{id:'scope',status:'verified'}]}));
    assert(s.receipt().complete);
  });
}

test('v3 full reviews and progress cannot declare an unsupported failure or erase an owner request',()=>{
  const {c,deliver,accept,reads}=prepare();
  deliver();deliver();deliver();const {brief}=deliver();
  const base={action:'goal-review',criteria:[{id:'scope',status:'unmet',cause:'not established',basis:mismatch(brief)},
    {id:'other',status:'unverifiable',cause:'unknown'}],ownerDecision:{needed:true,reason:'ask'}};
  const review=accept(base);assert.equal(review.criteria[0].status,'unverifiable');assert.equal(review.ownerDecision.reason,'ask');
  assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria:base.criteria}));
  const reply=c.handle({...more,progress:[base.criteria[0]]},reads);
  assert.equal(accept(reply).criteria[0].status,'unverifiable');assert(!c.early());
});

test('v3 a fully shown change can be cited before another file finishes, but pending hunks cannot',()=>{
  for(const [ref,ok]of [['C3.1',true],['C1.1',false],['C7.2',false]]){
    const {c,reads,accept,deliver}=prepare();
    deliver();
    const r=accept(c.handle(issue({change:ref}),reads));
    assert.equal(c.early(),ok);assert.equal(r.criteria[0].status,ok?'unmet':'unverifiable');
    if(ok){
      assert(c.matches(r));
      r.criteria[0].basis.change='C1.1';assert(!c.matches(r));
    }
  }
});

test('v3 checks the first supplied packet without crediting an undelivered next page',()=>{
  for(const compact of [false,true]){
    const {s,c,reads,accept}=prepare('AB45',compact);
    const review=accept(c.handle(issue({change:'C3.1'}),reads));
    assert(c.early()&&c.matches(review));assert.equal(review.criteria[0].status,'unmet');
    assert.equal(s.receipt().complete,false);
  }
});

test('v3 rejects a changed basis in a full review, even with a plausible note',()=>{
  const {c,deliver,accept}=prepare('XY78');
  deliver();deliver();deliver(pending('BUILD_TAG=ZZ99'));
  const b=deliver().brief;
  const known=mismatch(b);
  assert.deepEqual(b.facts.map(f=>f.value),['AB45','XY78']);
  const check=basis=>accept({action:'goal-review',criteria:[
    {id:'scope',status:'unmet',cause:'different values',basis},
    {id:'other',status:'unverifiable',cause:'unverified'}]});
  assert.equal(check(known).criteria[0].status,'unmet');
  for(const basis of [{different:[...known.different,'extra']},{different:['wrong',known.different[0]]},{change:'C4.1'},{}])
    assert.equal(check(basis).criteria[0].status,'unverifiable');
  assert(!c.early());
});

test('v3 ends on unavailable evidence and rejects tampered fact state or cross-attempt reuse',()=>{
  const a=prepare();
  a.deliver();
  assert.throws(()=>a.deliver(more,196608,t=>t.replace('"value":"AB45"','"value":"XX99"')));
  assert(!a.s.receipt().complete);
  const b=prepare();assert.deepEqual(b.deliver().brief.facts,[]);
  b.deliver();b.deliver();const end=b.deliver(more,1);
  assert.equal(end,null);
  assert.equal(b.s.receipt().contextIncomplete,true);
  assert(!b.s.receipt().complete);
  assert.equal(requireRepairEvidence({criteria:[{id:'scope',status:'verified'}]},b.s.receipt()).criteria[0].status,'unverifiable');
});
