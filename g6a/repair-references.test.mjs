import test from 'node:test';
import assert from 'node:assert/strict';
import {manifest,sha256} from './tree-store-v2.mjs';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {repairReviewPrompts,goalStagePrompt} from './goal-stage-prompt.mjs';
import {parseGoalReview,nextGoalDecision} from './goal-loop.mjs';
import {acceptanceReview} from './goal-acceptance.mjs';

const path='helper.mjs',checks=[{id:'scope',description:'指定位置だけ'},{id:'behavior',description:'入力を変えない'}];
const criteria=checks.map(t=>({...t,evidence:'read',requiredOperations:['read']}));
const good=id=>({id,status:'verified',evidence:[{kind:'read',path,observed:true}]});
const bad=(id,change)=>({id,status:'unmet',basis:{change},cause:id+' に対する指摘'});
const report=(...issues)=>({action:'goal-review',criteria:checks.map(({id})=>issues.find(t=>t.id===id)??good(id))});
const direct=(id,change)=>({action:'review-unmet',id,cause:'調査結果',basis:{change}});
function setup({legacy=false,failure=false,large=false,extra=false,round=2}={}){
  const bytes=new Map(),limits={maxFiles:3,maxEntries:8,maxFileBytes:180000,maxBytes:450000};
  const store={limits,get:f=>bytes.get(f.sha256)};
  const tree=text=>{
    const body=Buffer.from(text),id=sha256(body);bytes.set(id,body);
    return manifest([{path,mode:'100644',size:body.length,sha256:id}],limits);
  };
  const baseline=tree('old();\nanchor();\nremove();\n');
  const table=large?'/* old\n'+'x'.repeat(56000)+'*/\n':'';
  const scopeOrigin=tree(table+'first();\nanchor();\nend();\n');
  const previousCandidate=round===2?scopeOrigin:tree('first();\nanchor();\nprior();\nend();\n');
  const candidate=tree('first();\nanchor();\nwork();\nend();\n'+(extra?'other();\n':''));
  const policy={paths:[path],checks,planDigest:'plan',baselineDigest:baseline.digest,repairReview:'previous-v7',
    findingChecks:{scopeId:'scope',wholeLines:[],...(legacy?{}:{referenceMode:'split-v1'}),repairScope:{
       removeLeadingComments:large?[{path,firstLine:'/* old'}]:[],appendedTestTitles:[],
       blockEdits:[{path,after:'anchor();',before:'end();',parts:[{insertLines:1}]}]}}};
  const record={iteration:round,baselineDigest:baseline.digest,planDigest:'plan',candidateDigest:candidate.digest,
    pass:!failure,rows:[{id:'scope',pass:true},{id:'behavior',pass:!failure,category:failure?'implementation':null}]};
  const session=repairHandoff({policy,record,scopeOrigin,baseline,previousCandidate,candidate,store,previousInspection:{iteration:round-1}});
  const c=session.continuity,guide=repairReviewPrompts(policy.repairReview);
  const current=session.data(true),normal=session.data(false);
  const reads=candidate.files.map(f=>({path,digest:f.sha256}));
  const prompt=goalStagePrompt({role:'reviewer',label:'review',acceptance:policy,iteration:round-1,task:'test',prior:[]});
  session.received(prompt+guide.evidence(current,true)+'\n[]');
  const act=(op,canRecheck=true)=>c.handle(op,reads,{canRecheck});
  function send(page){
    const raw=page?guide.page(page,!page.last):guide.evidence(normal,false);
    const text=c.attach(prompt+raw+'\n[]',196608);session.received(text);
    return JSON.parse(text.split('\n').find(t=>t.startsWith('LORD_REVIEW_STATE='))?.slice('LORD_REVIEW_STATE='.length)??'null');
  }
  function finish(op){
    const raw=parseGoalReview(JSON.stringify(op),{criteria,observedReads:reads,reviewContinuity:c});
    const review=requireRepairEvidence(acceptanceReview(raw,record,policy),session.receipt());
    assert(c.matches(review,record));return {review,state:nextGoalDecision({review,iteration:round,continueUnmet:c.early()}).state};
  }
  return {normal,current,act,send,finish,session,c,record,policy,prompt,scopeOrigin,previousCandidate};
}

test('the same file has stable disjoint identifiers and the actual first inspection as scope origin',()=>{
  for(const round of [2,3]){
    const x=setup({round}),p=x.current;
    assert.deepEqual(p.files[0].hunks.map(t=>t.ref),['C1.1','C1.2']);
    assert.deepEqual(p.repair.files[0].hunks.map(t=>t.ref),['R1.1']);
    assert.deepEqual(p.repair,x.normal.repair);
    assert.equal(p.comparison.scopeOriginDigest,x.scopeOrigin.digest);
    assert.equal(p.comparison.previousDigest,x.previousCandidate.digest);
    assert.equal(p.comparison.scopeStatus,'clear');assert.equal(p.comparison.scopeIteration,1);
    assert.equal(p.comparison.previousIteration,round-1);
    assert.match(x.prompt,/初回検査/);
  }
});

test('only current R evidence can prove a behavioral bug; do not renumber a C reference',()=>{
  const valid=setup();
  assert.equal(valid.finish(valid.act(direct('behavior','R1.1'))).state,'continue');
  for(const ref of ['C1.1','C1.2','R1.2']){
    const x=setup();assert.equal(x.act(direct('behavior',ref)),x.c.retry);
    const notice=x.send();assert.equal(notice.recheck.reason,'repair-reference');
    assert.equal(x.finish(x.act(direct('behavior',ref))).state,'held');
  }
});

test('challenge scope despite a real R reference when the actual mechanical scope is clear',()=>{
  for(const op of [direct('scope','R1.1'),report(bad('scope','C1.1')),
    {action:'done',output:JSON.stringify(report(bad('scope','R1.1')))}]){
    const x=setup(),initial=x.session.receipt();assert.equal(x.act(op),x.c.retry);
    assert.deepEqual(x.session.receipt(),initial);
    assert.equal(x.send().recheck.reason,'scope-clear');
    assert.equal(x.finish(x.act(report())).state,'completed');
  }
  const x=setup();assert.equal(x.finish(x.act(direct('scope','R1.1'),false)).state,'held');
});

test('a recheck cannot erase a separate, already grounded behavioral finding',()=>{
  const x=setup();
  assert.equal(x.act(report(bad('scope','C1.1'),bad('behavior','R1.1'))),x.c.retry);
  x.send();
  const result=x.finish(x.act(report()));assert.equal(result.state,'continue');
  assert.equal(result.review.criteria[1].status,'unmet');
  assert.equal(result.review.criteria[1].basis.change,'R1.1');
});

test('an unverified model reference cannot erase a failed independent check',()=>{
  const x=setup({failure:true});
  const z=x.finish(x.act(direct('behavior','C1.2'),false));
  assert.equal(z.state,'continue');assert.equal(z.review.criteria[1].status,'unmet');
  assert.equal(z.review.criteria[1].basis,undefined);
});

test('honor owner decisions, actual scope violations and old receipts',()=>{
  const x=setup(),owner={...report(bad('scope','R1.1')),ownerDecision:{needed:true,reason:'確認'}};
  assert.equal(x.act(owner),owner);assert.equal(x.finish(owner).state,'held');
  const violation=setup({extra:true});assert.equal(violation.finish(violation.act(report())).state,'continue');
  const old=setup({legacy:true});assert.equal(old.current.comparison,undefined);
  assert.equal(old.finish(old.act(direct('scope','C1.1'))).state,'continue');
});

test('pagination carries the same version, repair references and one recheck without early approval',()=>{
  const x=setup({large:true});
  assert.equal(x.current.repair.status,'truncated');
  assert.deepEqual(x.act(direct('scope','C1.1')),{action:'read-repair'});
  const first=x.session.next();
  assert.equal(first.comparison.scopeOriginDigest,x.scopeOrigin.digest);
  assert.equal(first.parts[0].ref,'R1.1');assert(!first.last);
  const state=x.send(first);
  assert.equal(state.recheck.reason,'scope-clear');assert(!x.session.receipt().complete);
  assert.equal(state.brief.changes[0].hunks[0].prior.complete,false);
  assert.equal(requireRepairEvidence({criteria:checks.map(t=>good(t.id))},x.session.receipt()).criteria[0].status,'unverifiable');
  x.act({action:'read-repair'});const last=x.session.next();assert(last.last);
  const final=x.send(last);assert.deepEqual(state.recheck,final.recheck);
  assert.deepEqual(final.brief.changes[0].hunks.map(t=>t.ref),['R1.1','R1.2']);
  assert.deepEqual(final.brief.changes[0].cumulative.map(t=>t.ref),['C1.1','C1.2']);
  assert.equal(x.finish(x.act(report())).state,'completed');
});

test('receipt refuses an altered origin, changed repair reference or substituted recheck request',()=>{
  for(const attack of ['"scopeOriginDigest"','"R1.1"','"repair-reference"']){
    const x=setup();
    assert.equal(x.act(direct('behavior','C1.1')),x.c.retry);
    const text=x.c.attach(repairReviewPrompts('previous-v7').evidence(x.normal,false)+'\n[]',196608);
    assert(text.includes(attack));
    assert.throws(()=>x.session.received(text.replace(attack,'"changed"')),{code:'acceptance-boundary'});
    assert.equal(x.session.receipt().deliveries.length,1);
    x.session.received(text);assert.equal(x.session.receipt().deliveries.length,2);
  }
});

test('several stale findings are corrected together and never guessed from the cumulative numbering',()=>{
  const x=setup(),claim=report(bad('scope','C1.2'),bad('behavior','C1.2'));
  assert.equal(x.act(claim),x.c.retry);
  const notice=x.send().recheck;
  assert.deepEqual(notice.issues.map(t=>t.reason),['scope-clear','repair-reference']);
  const final=x.finish(x.act(direct('behavior','R1.1')));
  assert.equal(final.state,'continue');assert.equal(final.review.criteria[1].basis.change,'R1.1');
  const y=setup();assert.equal(y.act(claim),y.c.retry);y.send();
  const second=y.finish(y.act(claim));assert.equal(second.state,'held');
  assert(second.review.criteria.every(t=>t.status==='unverifiable'));
});

test('a failed independent check still drives a repair after two contradictory replies',()=>{
  const x=setup({failure:true});
  const stale=report(bad('scope','C1.2'),bad('behavior','C1.2'));
  assert.equal(x.act(stale),x.c.retry);x.send();
  const final=x.finish(x.act(stale));assert.equal(final.state,'continue');
  assert.equal(final.review.criteria[0].status,'unverifiable');
  assert.equal(final.review.criteria[1].status,'unmet');
  assert.equal(final.review.criteria[1].basis,undefined);
});

test('progress and wrapped reports cannot overwrite an observed repair failure',()=>{
  for(const op of [
    {action:'read',path,offset:0,progress:[bad('scope','C1.1'),bad('behavior','R1.1')]},
    {action:'done',output:report(bad('scope','C1.1'),bad('behavior','R1.1'))}
  ]){
    const x=setup();assert.equal(x.act(op),x.c.retry);
    assert.deepEqual(x.send().recheck.retained,['behavior']);
    assert(!x.c.matches(report(),x.record));
    assert.equal(x.finish(x.act(report())).state,'continue');
  }
});
