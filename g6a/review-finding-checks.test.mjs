import assert from 'node:assert/strict';
import {test} from 'node:test';
import {manifest,sha256} from './tree-store-v2.mjs';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {repairReviewPrompts} from './goal-stage-prompt.mjs';
import {parseGoalReview,nextGoalDecision} from './goal-loop.mjs';

const name='case.test.mjs',module='source.mjs';
const oldLine="  if(selected>total)return '全'+total+'件を選択';";
const fixed=oldLine.replace('selected>total','selected===total');
const checks=[{id:'scope',description:'登録した行全体を許可する。'},{id:'test-invalid',description:'不正値6組を確認する。'}];
const yes={action:'read-repair'};
const problem={action:'review-unmet',id:'test-invalid',cause:'全24組のテストに期待値が23件しかありません。',basis:{change:'C1.1'}};
const line={id:'scope',status:'unmet',cause:'許可された return 文に加え比較演算子も変更した。',basis:{change:'C2.2'}};
const all=()=>checks.map(({id})=>({id,status:'verified',evidence:[name,module].map(path=>({kind:'read',path,observed:true}))}));
const verdict=(bad=null)=>({action:'goal-review',criteria:all().map(r=>r.id===bad?.id?bad:r)});
const decode=s=>JSON.parse(s.split('\n').find(l=>l.startsWith('LORD_REVIEW_STATE='))?.split('=').slice(1).join('=')??'null');
function setup({mode='previous-v7',changeOther=false,guard=true,passed=true,testForm='compact',importStyle='named',stepCount=6,testPair}={}){
  const objects=new Map(),limits={maxFiles:4,maxEntries:10,maxBytes:500000,maxFileBytes:180000};
  const store={limits,get:f=>objects.get(f.sha256)};
  const tree=contents=>manifest(contents.map((s,i)=>{
    const b=Buffer.from(s),d=sha256(b);objects.set(d,b);
    return {path:[name,module][i],mode:'100644',size:b.length,sha256:d};
  }),limits);
  const header=importStyle==='default' ? "import test from 'node:test';\n" : "import {test} from 'node:test';\n",source='// helper\n';
  function tests(edge,group){
    if(testForm==='compact')return header+"test('"+edge+"',()=>{\n  check();\n});\n";
    const row=(label,i)=>testForm==='async-child'
      ? 'test("'+label+'", async (t) => {\n  await t.test("child '+i+'", () => { check(); });\n});\n'
      : 'test("'+label+'", () => {\n  const input = '+i+';\n  check(input);\n});\n';
    return header+row(edge,1)+row(group,2);
  }
  const [oldTest,renamedTest]=testPair?.map(s=>header+s)??[
    tests(testForm==='compact'?'check argument types':'edge samples','happy path samples'),
    tests(testForm==='compact'?'reject invalid argument types and ranges':'invalid values','all input combinations')
  ];
  const prev='/* table\n'+'x'.repeat(56000)+'\n*/\n'+source+(changeOther?'keepOld();':'keep();')+'\n// body\n'+oldLine+'\n';
  const baseline=tree([header,source]),candidate=tree([renamedTest,source+'keep();\n// body\n'+fixed+'\n']);
  const previousCandidate=tree([oldTest,prev]),paths=candidate.files.map(f=>f.path);
  const policy={paths,checks,planDigest:'plan',baselineDigest:baseline.digest,repairReview:mode,
    qualityGroups:[{id:checks[1].id,steps:Array.from({length:stepCount},(_,i)=>({id:'b'+i})),target:{moduleFile:module,testFile:name,parameters:['n','total']}}],
    ...(guard?{findingChecks:{scopeId:'scope',wholeLines:[{path:module,before:oldLine}]}}:{})};
  const record={iteration:2,planDigest:'plan',baselineDigest:baseline.digest,candidateDigest:candidate.digest,
    rows:checks.map(({id},i)=>({id,pass:!i||passed,category:i&&!passed?'implementation':undefined}))};
  const session=repairHandoff({record,previousCandidate,candidate,baseline,store,policy,previousInspection:{iteration:1}});
  const c=session.continuity,packet=session.data(true),guide=repairReviewPrompts(mode),first=guide.evidence(packet,true)+'\n[]';
  const reads=candidate.files.map(t=>({path:t.path,digest:t.sha256}));
  session.received(first);
  function input(page){
    const content=page?guide.page(page,!page.last):guide.evidence(session.data(false),false);
    return c.attach(content+'\n[]',196608);
  }
  function send(page){const text=input(page);session.received(text);return decode(text);}
  function next(){return send(session.next());}
  const act=(op,canRecheck=true)=>c.handle(op,reads,{canRecheck});
  function parse(op){return parseGoalReview(JSON.stringify(op),{criteria:checks.map(t=>({...t,evidence:'read'})),observedReads:reads,reviewContinuity:c});}
  function both(){act(yes);next();act(yes);return next();}
  return {c,reads,act,next,both,input,send,session,parse,record,packet};
}

test('ELn7a: a title does not contradict a passed detection check, so finish the missing pages',()=>{
  const x=setup({changeOther:true});
  const saved=x.session.receipt();
  assert.deepEqual(x.act(problem),yes);
  assert.deepEqual(x.session.receipt(),saved);
  assert(!x.c.early()&&!x.c.stopped());
  const initial=x.next();assert.equal(initial.recheck.id,'test-invalid');assert.equal(initial.recheck.reason,'test-title');
  assert.equal(initial.recheck.steps,6);
  x.act(yes);const state=x.next();assert(x.session.receipt().complete);
  const h=state.brief.changes[1].hunks.find(t=>t.prior.text==='Old');
  assert(h);
  const result=x.act({action:'review-unmet',id:'scope',basis:{change:h.ref},cause:'別の行の変更'});
  assert.equal(x.parse(result).criteria[0].status,'unmet');assert(x.c.early());
});

test('STp6b: an operator on the authorized return line needs a fresh review, never auto-approval',()=>{
  const x=setup({mode:'previous-v6'}),state=x.both();
  const saved=x.session.receipt();
  assert.equal(state.brief.changes[1].hunks[1].ref,line.basis.change);
  assert.equal(x.act(verdict(line)),x.c.retry);
  assert.equal(typeof x.c.retry,'symbol');
  assert.equal(x.c.early(),false);
  // The orchestrator rechecks this exact durable receipt before the next
  // dispatch. Only successfully delivered inputs may advance it.
  assert.deepEqual(x.session.receipt(),saved);
  assert.equal(x.c.matches(x.parse(verdict()),x.record),false);
  assert.equal(x.parse(verdict(line)).criteria[0].status,'unverifiable');
  assert.equal(x.send().recheck.reason,'allowed-line');
  assert.equal(x.session.receipt().deliveries.at(-1).recheck.reason,'allowed-line');
  assert.equal(x.parse(x.act(verdict())).criteria.every(t=>t.status==='verified'),true);
  assert(x.session.receipt().complete);
});

test('only a passed registered inspection discloses the exact step count',()=>{
  const x=setup();
  assert.deepEqual(x.packet.checks.map(v=>v.passedSteps),[undefined,6]);
  for(const other of [setup({passed:false}),setup({guard:false})])
    assert(other.packet.checks.every(c=>!Object.hasOwn(c,'passedSteps')));
});

test('a contradictory claim inside progress or done follows the same recheck limit',()=>{
  const progress=setup();
  assert.deepEqual(progress.act({...yes,progress:[{id:problem.id,cause:problem.cause,status:'unmet',basis:problem.basis}]}),yes);
  assert.equal(progress.next().recheck.reason,'test-title');
  for(const output of [verdict(line),JSON.stringify(verdict(line))]){
    const x=setup();x.both();
    assert.equal(x.act({action:'done',output}),x.c.retry);
    const notice=x.input();assert.throws(()=>x.session.received(notice.replace('allowed-line','fake')),{code:'acceptance-boundary'});
  }
});

test('one retry only, no call left or a repeated contradiction holds without a repair',()=>{
  for(const attempts of [0,1]){
    const x=setup();x.both();
    if(attempts){assert.equal(x.act(verdict(line)),x.c.retry);x.send();}
    const review=x.parse(x.act(verdict(line),!!attempts));
    assert.equal(review.criteria[0].status,'unverifiable');
    assert.equal(nextGoalDecision({review,iteration:2}).state,'held');
    assert(!x.c.early());
    assert(!x.c.matches(verdict(line),x.record));
  }
});

test('an unsupported claim cannot replace an owner decision, a failed check or a grounded second issue',()=>{
  const owner=setup();owner.both();
  const op={...verdict(line),ownerDecision:{needed:true,reason:'確認を依頼'}};
  assert.equal(owner.act(op),op);assert(owner.parse(op).ownerDecision.needed);
  const failed=setup({passed:false});
  assert.equal(failed.act(problem).criteria[1].status,'unmet');assert(failed.c.early());
  const x=setup({changeOther:true});x.both();
  const result=x.act({...yes,progress:[
    {...line,cause:'別の行の変更'}, {id:problem.id,status:'unmet',cause:problem.cause,basis:problem.basis}]});
  assert(x.c.early());assert.equal(result.criteria[0].status,'unmet');assert.equal(result.criteria[1].status,'unverifiable');
});

test('mismatched test path, tampered correction guidance and exhausted space cannot grant approval',()=>{
  const x=setup();x.both();
  const op={...problem,basis:line.basis};assert.equal(x.act(op),x.c.retry);
  const text=x.input();assert.equal(decode(text).recheck.reason,'test-source');
  assert.throws(()=>x.session.received(text.replace('test-source','ignored')),{code:'acceptance-boundary'});
  const y=setup();assert.deepEqual(y.act(problem),yes);
  const page=y.session.next(),prompt=repairReviewPrompts('previous-v7').page(page,true)+'\n[]';
  y.session.received(y.c.attach(prompt,Buffer.byteLength(prompt)));
  assert.equal(y.session.receipt().complete,false);
  assert.equal(requireRepairEvidence(y.parse(verdict()),y.session.receipt()).criteria[0].status,'unverifiable');
});

test('without a new owner registration the previous approval and early finding remain unchanged',()=>{
  const x=setup({guard:false});assert.equal(x.act(problem).criteria[1].status,'unmet');assert(x.c.early());
});

test('inconclusive source asks once, then holds without a false approval or a repair',()=>{
  for(const doc of ["test('old' + suffix,()=>{});","test('old',()=>{"]){
    const x=setup({testPair:[doc,doc.replace('old','new')]});
    assert.deepEqual(x.act(problem),yes);
    assert.equal(x.next().recheck.reason,'source-incomplete');
    x.act(yes);x.next();
    const decision=x.parse(x.act(problem));
    assert.equal(decision.criteria[1].status,'unverifiable');
    assert.equal(nextGoalDecision({review:decision,iteration:2}).state,'held');
    assert(!x.c.early());
  }
});

test('a cited expectation change can still support a finding on a passed test group',()=>{
  const doc="test('label',()=>{ assert.equal(answer, 5); });";
  const x=setup({testPair:[doc,doc.replace('5','6')]});
  const output=x.act({...problem,cause:'期待値を変更しています。'});
  assert.equal(x.parse(output).criteria[1].status,'unmet');
  assert(x.c.early());
});

// R44 found that a changed test name could be mistaken for missing test cases.
// Keep every independent combination here so later parser changes must preserve
// the recheck, the complete read, and the eventual grounded decision.
const titleRegressionCases=['P','W'].flatMap(project=>
  ['spaced','async-child'].flatMap(testForm=>
    [false,true].flatMap(changeOther=>
      ['previous-v6','previous-v7'].map(mode=>({project,testForm,changeOther,mode}))
    )
  )
);

for(const scenario of titleRegressionCases){
  const {project,testForm,changeOther,mode}=scenario;
  const importStyle=project==='P'?'default':'named';
  const stepCount=project==='P'?24:8;
  const sign=changeOther?'n':'p',form=testForm==='spaced'?'T':'L';
  test(`R45 ${project}${form}${sign} ${mode}: a changed node:test title is rechecked before the final decision`,()=>{
    const x=setup({mode,changeOther,testForm,importStyle,stepCount});
    const saved=x.session.receipt();
    const titleProblem={...problem,basis:{change:'C1.2'},cause:`全${stepCount}組のテストに期待値が${stepCount-1}件しかありません。`};
    assert.deepEqual(x.act(titleProblem),yes);
    assert.deepEqual(x.session.receipt(),saved);
    assert.equal(x.c.early(),false);

    const initial=x.next();
    assert.equal(initial.recheck.id,'test-invalid');
    assert.equal(initial.recheck.reason,'test-title');
    assert.equal(initial.recheck.steps,stepCount);
    assert.equal(initial.recheck.ref,'C1.2');
    assert.equal(x.c.early(),false);

    x.act(yes);
    const state=x.next();
    assert.equal(x.session.receipt().complete,true);
    assert.equal(x.c.early(),false);
    assert(state.brief.files.every(file=>file.complete));

    if(!changeOther){
      const result=x.parse(x.act(verdict()));
      assert(result.criteria.every(row=>row.status==='verified'));
      assert.equal(x.c.early(),false);
      return;
    }

    const other=state.brief.changes[1].hunks.find(hunk=>hunk.prior.text==='Old');
    assert(other);
    const grounded={action:'review-unmet',id:'scope',cause:'許可されていない別の行を変更しました。',basis:{change:other.ref}};
    const result=x.parse(x.act(grounded));
    assert.equal(result.criteria.find(row=>row.id==='scope').status,'unmet');
    assert.equal(x.c.early(),true);
  });
}
