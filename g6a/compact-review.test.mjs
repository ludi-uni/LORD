import assert from 'node:assert/strict';
import test from 'node:test';
import {goalStagePrompt,repairReviewPrompts} from './goal-stage-prompt.mjs';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {parseGoalReview} from './goal-loop.mjs';
import {manifest,sha256} from './tree-store-v2.mjs';

const checkIds=['scope','ui','regression','grid'];
const checks=checkIds.map(id=>({id,description:id==='scope'?'Compare BUILD_REF values':'check '+id}));
const prior=[{role:'worker',output:'working copy'}];
const review={criteria:checkIds.map(id=>({id,status:id==='grid'?'verified':'unmet',cause:'long shared message'}))};
function start(version='previous-v4',different=false,testPath,tail){
  const objects=new Map(),limits={maxFiles:6,maxEntries:10,maxBytes:500000,maxFileBytes:200000};
  const store={limits,get:f=>objects.get(f.sha256)};
  const tree=texts=>manifest(texts.map((s,i)=>{
    const b=Buffer.from(s),d=sha256(b);objects.set(d,b);
    return {path:'f'+i,mode:'100644',size:b.length,sha256:d};
  }),limits);
  const table=v=>'/* old\n'+'x'.repeat(35000)+'\nBUILD_REF='+v+'\n'+'y'.repeat(17000)+'\n*/\n';
  const baseline=tree(['a','b','c']),candidate=tree(['one\n','two\n',tail?'c'+tail:'three\n']);
  const previousCandidate=tree(['one\n'+table('V53'),table(different?'V36':'V53')+'two\n','three\n']);
  const policy={paths:candidate.files.map(t=>t.path),checks,repairReview:version,baselineDigest:baseline.digest,planDigest:'p'};
  if(testPath)policy.qualityGroups=[{id:'grid',target:{testFile:testPath,moduleFile:'f1',parameters:['value']},
    steps:[{id:'a',label:'hidden-case'},{id:'b',label:'hidden-case'}]}];
  const record={iteration:2,rows:checks.map(c=>({...c,pass:true})),planDigest:'p',candidateDigest:candidate.digest,baselineDigest:baseline.digest};
  const session=repairHandoff({record,previousCandidate,candidate,baseline,store,policy,previousInspection:{iteration:1}});
  const prompt=repairReviewPrompts(version);
  const base={label:'reviewer',task:'unique request',acceptance:policy,iteration:1,role:'reviewer',prior,review};
  const packet=session.data(true);
  const plan=session.plannedTests?.(packet);
  const initial=goalStagePrompt(base)+prompt.evidence(packet,true)+'\n[]';
  session.received(initial);
  const reads=candidate.files.map(t=>({path:t.path,digest:t.sha256}));
  const c=session.continuity;
  function advance(op={action:'read-repair'},alter=s=>s,limit=196608){
    assert.deepEqual(c.handle(op,reads),{action:'read-repair'});
    const p=session.next(),more=!p.last||session.receipt().missing.length>1;
    const input=c.attach(goalStagePrompt(base)+prompt.page(p,more)+'\n[]',limit);
    session.received(alter(input));
    const line=input.split('\n').find(t=>t.startsWith('LORD_REVIEW_STATE='));
    return {input,state:line?JSON.parse(line.slice('LORD_REVIEW_STATE='.length)):null,p};
  }
  return {base,c,advance,initial,reads,session,plan};
}
const progress=rows=>({action:'read-repair',progress:rows});

const tableTail="\nconst samples = [['red', 5, true], ['blue', 2, false]];\n";
test('v7 makes and binds a source-only plan before any response without creating read authority',()=>{
  const selected=start('previous-v7',false,'f2',tableTail);
  const all=start('previous-v6',false,'f2',tableTail);
  assert.deepEqual(selected.plan,[{path:'f2',digest:selected.reads[2].digest,offset:1,bytes:Buffer.byteLength(tableTail)}]);
  assert.equal(selected.initial,all.initial);
  assert(!selected.initial.includes('hidden-case'));
  assert(!selected.initial.includes('testEvidence'));
  assert.equal(selected.session.receipt().complete,false);
  const saved=structuredClone(selected.plan);
  selected.plan.length=0;
  assert.deepEqual(selected.session.receipt().deliveries[0].plannedTests,saved);
  for(let i=0;i<4;i++){
    const a=selected.advance(),b=all.advance();
    assert.equal(a.input,b.input);
    assert.equal(!!a.state.testEvidence,i===3);
    if(i===3)assert.equal(a.state.testEvidence[0].appended.text,tableTail);
  }
  const proof=selected.session.receipt();
  assert.equal(proof.complete,true);
  assert.deepEqual(proof.deliveries.at(-1).replayedTests,['f2']);
  assert(!JSON.stringify(proof).includes('samples'));
  assert.deepEqual(selected.c.handle({action:'read',path:'f2',offset:0},selected.reads),{action:'read',path:'f2',offset:0});
});
test('v7 keeps the direct compact path for loops, edits, missing groups and already paged tests',()=>{
  for(const [path,body]of [['f2','for(const row of inputs)run(row);'],['f2',null],['f0',tableTail],[undefined,tableTail],['f2',tableTail+'x'.repeat(6144)]]){
    const a=start('previous-v4',false,path,body),b=start('previous-v7',false,path,body);
    assert.deepEqual(b.plan,[]);assert.equal(a.initial,b.initial);
    for(let i=0;i<4;i++)assert.equal(a.advance().input,b.advance().input);
  }
});
test('v7 never falls back to the standalone reminder or replaces the normal material to fit an appendix',()=>{
  const plain=start('previous-v4',false,'f2',tableTail),linked=start('previous-v5',false,'f2',tableTail);
  const selected=start('previous-v7',false,'f2',tableTail);
  for(let i=0;i<3;i++){plain.advance();linked.advance();selected.advance();}
  const a=plain.advance(),b=linked.advance(),result=selected.advance(undefined,undefined,Buffer.byteLength(b.input));
  assert(b.state.testEvidence&&!result.state.testEvidence);
  assert.equal(a.input,result.input);
  assert(selected.session.receipt().complete);
  assert.deepEqual(selected.session.receipt().deliveries.at(-1).replayedTests,[]);
});
test('v7 plan is unchanged by a later contradiction and cannot confer approval',()=>{
  const a=start('previous-v7',false,'f2',tableTail),b=start('previous-v7',true,'f2',tableTail);
  assert.deepEqual(a.plan,b.plan);
  for(const f of [a,b]){
    for(let i=0;i<3;i++)f.advance();
    const {state}=f.advance();
    const decision=f.c.handle({action:'review-unmet',id:'scope',cause:'different',basis:{different:state.brief.facts.map(t=>t.ref)}},f.reads);
    assert.equal(decision.criteria[0].status,f===a?'unverifiable':'unmet');
  }
});

test('v6 replays only the verified append once, without granting new evidence',()=>{
  const text='追加されたテストだけ\nconst x="🧭";\n';
  const before=start('previous-v5',false,'f2',text),after=start('previous-v6',false,'f2',text);
  assert.equal(before.initial,after.initial);
  for(let i=0;i<3;i++)assert.equal(before.advance().input,after.advance().input);
  const a=before.advance(),b=after.advance();
  const [{appended,...summary}]=b.state.testEvidence;
  assert.deepEqual(summary,a.state.testEvidence[0]);
  assert.deepEqual(appended,{offset:1,bytes:Buffer.byteLength(text),text});
  assert.deepEqual(b.state.brief,a.state.brief);
  assert.equal(after.session.receipt().complete,true);
  const fallback=start('previous-v6',false,'f2',text);
  for(let i=0;i<3;i++)fallback.advance();
  assert.equal(fallback.advance(undefined,undefined,Buffer.byteLength(a.input)).input,a.input);
  const tamper=start('previous-v6',false,'f2',text);
  for(let i=0;i<3;i++)tamper.advance();
  assert.throws(()=>tamper.advance(undefined,s=>s.replace('追加されたテストだけ','改変後')), {code:'acceptance-boundary'});
  assert(!tamper.session.receipt().complete);
});

test('v6 keeps prior guide only for a non-append or an oversized tail',()=>{
  for(const text of [null,'x'.repeat(6145)]){
    const a=start('previous-v5',false,'f2',text),b=start('previous-v6',false,'f2',text);
    for(let i=0;i<4;i++)assert.equal(a.advance().input,b.advance().input);
  }
});

test('v5 only links a registered, previously read test on the last needed page, without new read credit',()=>{
  const old=start('previous-v4',false,'f2'),fresh=start('previous-v5',false,'f2');
  assert.equal(fresh.initial,old.initial);
  for(let i=0;i<4;i++){
    const a=old.advance(),b=fresh.advance();
    assert.deepEqual(a.p,b.p);
    if(i!==3){assert.equal(a.input,b.input);continue;}
    const {testEvidence,...rest}=b.state;
    assert.deepEqual(rest,a.state);
    assert.deepEqual(testEvidence,[{path:'f2',digest:fresh.reads[2].digest,checks:[{id:'grid',passedSteps:2}]}]);
    assert(b.input.includes('testEvidence'));assert(!b.input.includes('hidden-case'));
    assert(Buffer.byteLength(b.input)-Buffer.byteLength(a.input)<1024);
    assert.equal(fresh.session.receipt().deliveries.length,5);
    assert.deepEqual(fresh.c.handle({action:'read',path:'f2',offset:0},fresh.reads),{action:'read',path:'f2',offset:0});
    assert.throws(()=>parseGoalReview(JSON.stringify({action:'goal-review',
      criteria:checks.map(t=>({id:t.id,status:'verified',evidence:[{kind:'read',path:'f2',observed:true}]}))}),
      {criteria:checks.map(c=>({...c,evidence:'read'})),observedReads:[]}),{code:'invalid-evidence'});
  }
});
test('v5 retains the exact previous input when the test was paged, there is no registration, or advice does not fit',()=>{
  for(const path of ['f0',undefined,'f2']){
    const old=start('previous-v4',false,path),fresh=start('previous-v5',false,path);
    for(let i=0;i<4;i++){
      const a=old.advance();
      const b=fresh.advance(undefined,undefined,path==='f2'?Buffer.byteLength(a.input):196608);
      assert.equal(b.input,a.input);
    }
    assert(fresh.session.receipt().complete);
  }
});
test('v5 keeps every baseline page unchanged unless there is space for the complete optional guide',()=>{
  function finish(max,edit){
    const x=start('previous-v5',false,'f2');
    for(let i=0;i<3;i++)x.advance();
    return x.advance(undefined,edit,max);
  }
  const full=finish(196608),size=Buffer.byteLength(full.input);
  assert(full.state.testEvidence);
  assert.equal(finish(size).input,full.input);
  const missing=finish(size-1);
  assert(!missing.state.testEvidence);
  assert.deepEqual(missing.state.brief,full.state.brief);
  assert.equal(missing.p.last,true);
  assert.throws(()=>finish(size,s=>s.replace('同じ版を全文読了済み','変更')), {code:'acceptance-boundary'});
});

test('v5 keeps grounded comparison, rejects modified test evidence and never invents a receipt',()=>{
  const a=start('previous-v5',true,'f2');
  for(let i=0;i<3;i++)a.advance();
  assert.throws(()=>a.advance(undefined,s=>s.replace('"passedSteps":2','"passedSteps":9')),{code:'acceptance-boundary'});
  assert(!a.session.receipt().complete);
  const b=start('previous-v5',true,'f2');
  b.advance();b.advance();b.advance();
  const {state}=b.advance();
  const op=b.c.handle({action:'review-unmet',id:'scope',cause:'different',basis:{different:state.brief.facts.map(f=>f.ref)}},b.reads);
  assert.equal(op.criteria[0].status,'unmet');assert(b.c.early());
});
const shorter=(a,b)=>assert(Buffer.byteLength(a)<Buffer.byteLength(b));
const context=input=>JSON.parse(input.split('\n').find(line=>line.startsWith('{"task"')));

test('v4 instructions are shorter and only affect the opted-in repair reviewer',()=>{
  const old=start('previous-v3'),fresh=start();
  shorter(fresh.initial,old.initial);
  const a=context(old.initial),b=context(fresh.initial);
  assert.deepEqual({...b,unresolved:a.unresolved},a);
  assert.deepEqual(b.unresolved,[{ids:checkIds.slice(0,3),status:'unmet',cause:'long shared message'}]);
  for(const part of [{iteration:0},{role:'worker'},{role:'planner'},{role:'instructor'}])
    assert.equal(goalStagePrompt({...old.base,...part}),goalStagePrompt({...fresh.base,...part}));
  for(let i=0;i<4;i++){
    const a=old.advance(),b=fresh.advance();
    assert.deepEqual(a.p,b.p);shorter(b.input,a.input);
    assert.deepEqual({...b.state,progress:a.state.progress},a.state);
    assert.deepEqual(b.state.progress,[]);
    for(const s of ['basis','different','unverifiable','complete','facts','verified','evidence'])assert(b.input.includes(s),s);
    assert.equal(fresh.session.receipt().complete,i===3);
  }
});
test('sparse state never loses a unique observation or promotes an interim check to proof',()=>{
  const {advance,session}=start();
  const rows=checkIds.slice(0,3).map(id=>({id,status:'checked',note:'shared note'}));
  advance(progress(rows));
  const two=advance(progress([{id:'grid',status:'pending',note:'未確認の範囲'}]));
  assert.deepEqual(two.state.progress,[{ids:checkIds.slice(0,3),status:'checked',note:'shared note'},
    {id:'grid',status:'pending',note:'未確認の範囲'}]);
  assert(!session.receipt().complete);
  const all={criteria:checkIds.map(id=>({id,status:'verified'}))};
  assert.equal(requireRepairEvidence(all,session.receipt()).criteria[0].status,'unverifiable');
  const three=advance(progress([{id:'scope',status:'pending',note:'new note'}]));
  assert.equal(three.state.progress[0].note,'new note');
  assert.deepEqual(three.state.progress[1].ids,['ui','regression']);
  const {state}=advance();
  assert.deepEqual(three.state.progress,state.progress);
  assert(state.brief.files.every(f=>f.complete));assert.equal(state.brief.facts.length,2);
  assert.throws(()=>parseGoalReview(JSON.stringify({action:'goal-review',criteria:all.criteria}),{criteria:checks}),{code:'missing-evidence'});
});
test('v4 sparse summaries are authenticated and cannot replace required pages on overflow',()=>{
  const a=start();assert.throws(()=>a.advance(progress([{id:'ui',status:'pending',note:'real'}]),
    t=>t.replace('"note":"real"','"note":"fake"')),{code:'acceptance-boundary'});
  assert(!a.session.receipt().complete);
  const b=start();b.advance();b.advance();b.advance();
  assert.equal(b.advance(undefined,s=>s,1).state,null);
  assert.equal(b.session.receipt().contextIncomplete,true);assert(!b.session.receipt().complete);
  const c=start();assert.throws(()=>c.c.handle(progress([{ids:['scope','ui'],status:'checked'}]),c.reads));
});
for(const different of [true,false])test('v4 distinguishes two retained values without a progress note: '+different,()=>{
  const {advance,c,reads}=start('previous-v4',different);
  advance();advance();advance();const {state}=advance();
  const refs=state.brief.facts.map(t=>t.ref);
  assert.equal(refs.length,2);assert.deepEqual(state.progress,[]);
  const report=c.handle({action:'review-unmet',id:'scope',cause:'mismatch',basis:{different:refs}},reads);
  assert.equal(report.criteria[0].status,different?'unmet':'unverifiable');
  assert.equal(c.early(),different);
});
