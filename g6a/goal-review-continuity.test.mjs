import assert from 'node:assert/strict';
import test from 'node:test';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {reviewEvidencePrompt,repairPagePrompt} from './goal-stage-prompt.mjs';
import {manifest,sha256} from './tree-store-v2.mjs';

function fixture(){
  const objects=new Map(),limits={maxFiles:8,maxEntries:8,maxBytes:400000,maxFileBytes:200000};
  const store={limits,get:entry=>objects.get(entry.sha256)};
  function version(s){
    const b=Buffer.from(s),id=sha256(b);objects.set(id,b);
    return manifest([{path:'sample',size:b.length,mode:'100644',sha256:id}],limits);
  }
  const baseline=version('base'),previousCandidate=version('before\nsame\n/*'+'x'.repeat(56000)+'tail-marker*/'),candidate=version('after\nsame\n');
  const policy={paths:['sample'],checks:[{id:'scope'},{id:'work'}],repairReview:'previous-v2',baselineDigest:baseline.digest,planDigest:'p'};
  const record={iteration:2,rows:policy.checks.map(c=>({...c,pass:true,secret:'private'})),planDigest:'p',
    candidateDigest:candidate.digest,baselineDigest:baseline.digest};
  const session=repairHandoff({record,previousCandidate,candidate,baseline,store,policy,previousInspection:{iteration:1}});
  const c=session.continuity;
  const primary=reviewEvidencePrompt(session.data(true),true,true,true,true)+'\n[]';
  session.received(primary);
  const reads=[{path:'sample',digest:candidate.files[0].sha256}];
  return {session,c,reads,primary};
}
const deferred={action:'read-repair',progress:[{id:'scope',status:'pending',note:'first note'},{id:'work',status:'checked'}]};
const state=t=>JSON.parse(t.split('\n').find(l=>l.startsWith('LORD_REVIEW_STATE=')).slice('LORD_REVIEW_STATE='.length));

test('continuity associates assessment and actual received hunks with a single attempt',()=>{
  const {session,c,reads}=fixture();
  assert.deepEqual(c.handle(deferred,reads),{action:'read-repair'});
  const first=session.next(),input=c.attach(repairPagePrompt(first,true)+'\n[]',196608);
  assert.doesNotMatch(input,/tail-marker|private/);assert(!first.last);
  assert.equal(state(input).progress[0].note,'first note');
  assert.equal(state(input).brief.changes[0].hunks.at(-1).prior.complete,false);
  assert.throws(()=>session.received(input.replace('first note','different')));
  session.received(input);
  assert(!session.receipt().complete);
  assert.deepEqual(c.handle({action:'read-repair'},reads),{action:'read-repair'});
  const last=session.next();assert(last.last);
  const final=c.attach(repairPagePrompt(last,false)+'\n[]',196608);
  assert.match(final,/first note/);assert.match(final,/tail-marker/);
  assert.deepEqual(state(final).pendingFiles,[]);
  assert.equal(state(final).brief.changes[0].hunks.at(-1).prior.comment.firstCloseAtEnd,true);
  assert.equal(state(final).brief.changes[0].hunks[0].prior.text,'before');
  assert(!session.receipt().complete);session.received(final);assert(session.receipt().complete);
  const fresh=fixture();fresh.c.handle({action:'read-repair'},fresh.reads);
  const other=fresh.c.attach(repairPagePrompt(fresh.session.next(),true)+'\n[]',196608);
  assert.doesNotMatch(other,/first note|tail-marker/);
});

test('continuity is advisory and cannot approve when the reconstruction budget is exhausted',()=>{
  const {session,c,reads}=fixture();
  c.handle(deferred,reads);
  for(;;){
    const page=session.next(),input=repairPagePrompt(page,!page.last)+'\n[]';
    const reduced=c.attach(input,Buffer.byteLength(input));
    assert.equal(reduced,input);session.received(input);
    if(page.last)break;
  }
  const receipt=session.receipt();
  assert.equal(receipt.contextIncomplete,true);assert.equal(receipt.complete,false);
  assert.deepEqual(receipt.missing,[]);
  assert.equal(requireRepairEvidence({criteria:[{id:'scope',status:'verified'}]},receipt).criteria[0].status,'unverifiable');
});

test('a confirmed violation must match the actual criterion and reason and cannot be overwritten',()=>{
  const {c,reads}=fixture();
  const result=c.handle({action:'review-unmet',id:'scope',cause:'failure'},reads);
  assert.deepEqual(result.criteria.map(t=>t.status),['unmet','unverifiable']);
  assert(c.early()&&c.matches(result));assert(!c.matches({criteria:[{id:'scope',status:'verified'}]}));
  assert(!c.matches({criteria:[{id:'scope',status:'unmet',cause:'other'}]}));
  assert.throws(()=>c.handle(deferred,reads));
});

test('unknown, forged, duplicate, overlong and mixed progress are rejected before forwarding',()=>{
  const {c,reads,session}=fixture();
  assert.throws(()=>c.handle(deferred,[{path:'sample',digest:'stale'}]));
  const p=deferred.progress[0];
  for(const progress of [[],[p,p],[{...p,status:'verified'}],[{...p,id:'fake'}],[{...p,raw:'leak'}],
    [{...p,note:'日'.repeat(121)}],[{...p,status:'unmet'}],[p,{id:'scope',status:'unmet',cause:'bad'}]]){
    assert.throws(()=>c.handle({action:'read-repair',progress},reads));
  }
  assert.throws(()=>c.handle({...deferred,ownerDecision:{needed:true}},reads));
  assert.throws(()=>c.handle({action:'review-unmet',id:'scope',cause:'  '},reads));
  assert.equal(c.early(),false);assert(!session.receipt().complete);
});
