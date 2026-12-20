import test from 'node:test';
import assert from 'node:assert/strict';
import {manifest,sha256} from './tree-store-v2.mjs';
import {repairHandoff,requireRepairEvidence} from './goal-repair-review.mjs';
import {repairReviewPrompts} from './goal-stage-prompt.mjs';
import {nextGoalDecision} from './goal-loop.mjs';

const path='a.mjs',tests='b.test.mjs',ui='c.jsx',paths=[path,tests,ui];
const prefix='/* old table\n'+'日本語 😀\n'.repeat(5200)+'*/\n';
const protectedLine='// keep me\r\n',line='  return a;',next='  return a + 1;';
const original=protectedLine+'function f(a){\r\n'+line+'\r\n}\r\n';
const header="import test from 'node:test';\r\ntest('kept',()=>{});\r\n";
const oldTests=header+"test('短い', () => { check(1); });\ntest('two',async (t)=>{ await t.test('inside',()=>{}); });\n";
const newTests=oldTests.replace('短い','new 😀 title').replace('two','second');
const before=[prefix+original,oldTests,'view(\n  a,\n  b\n);\n'];
const after=[original.replace(line,next),newTests,'view(\n  b,\n  a\n);\n'];
const findingChecks={scopeId:'range',wholeLines:[{path,before:line},{path:ui,before:'  a,'},{path:ui,before:'  b'}],
  repairScope:{removeLeadingComments:[{path,firstLine:'/* old table'}],appendedTestTitles:[{path:tests,count:2}]}};
const pass={criteria:[{id:'range',status:'verified',evidence:[]},{id:'behavior',status:'verified',evidence:[]}]};

function example({prior=before,current=after,rules=findingChecks,previousBase,mode='previous-v7'}={}){
  const objects=new Map(),limits={maxFiles:5,maxEntries:10,maxBytes:500000,maxFileBytes:180000};
  const store={limits,get:f=>objects.get(f.sha256)};
  const tree=contents=>manifest(contents.map((content,i)=>{
    const bytes=Buffer.from(content),hash=sha256(bytes);objects.set(hash,bytes);
    return {path:paths[i],mode:'100644',size:bytes.length,sha256:hash};
  }),limits);
  const baseline=tree([original,header,'view();\n']),previousCandidate=tree(prior),candidate=tree(current);
  const checks=pass.criteria.map(({id})=>({id,description:id}));
  const policy={paths,checks,baselineDigest:baseline.digest,planDigest:'plan',repairReview:mode,findingChecks:rules,
    qualityGroups:[{id:'behavior',target:{testFile:tests,moduleFile:path},steps:[{id:'a'}]}]};
  const record={...policy,candidateDigest:candidate.digest,iteration:2,attempt:'now',approval:'approved',
    digest:'check',rows:checks.map(({id})=>({id,pass:true}))};
  const session=repairHandoff({record,previousInspection:{iteration:1,attempt:'then',digest:'previous'},baseline,
    previousCandidate,candidate,store,policy,...(previousBase?{scopeOrigin:tree(previousBase)}:{})});
  const guide=repairReviewPrompts(mode);
  const packet=session.data(true);
  session.received(guide.evidence(packet,true)+'\n[]');
  const first=session.receipt();
  const reads=candidate.files.map(f=>({path:f.path,digest:f.sha256}));
  while(!session.receipt().complete){
    session.continuity.handle({action:'read-repair'},reads,{canRecheck:true});
    const page=session.next();assert(page);
    session.received(session.continuity.attach(guide.page(page,!page.last)+'\n[]',196608));
  }
  const receipt=session.receipt(),review=requireRepairEvidence(pass,receipt);
  const decision=nextGoalDecision({review,iteration:2}).state;
  return {session,receipt,first,review,decision,record,packet};
}

for(const mode of ['previous-v6','previous-v7']){
  test(mode+' allows the complete list of changes without taking the reviewer’s place',()=>{
    const x=example({mode});
    assert(!x.first.complete);assert(x.receipt.complete);
    assert.equal(x.receipt.scopeCheck.status,'clear');
    assert.equal(x.decision,'completed');assert.equal(x.review,pass);
    assert(!JSON.stringify(x.packet).includes('scopeCheck'));
    assert.equal(requireRepairEvidence(pass,x.first).criteria[0].status,'unverifiable');
  });
  for(const [label,from,to] of [['deletion',protectedLine,''],['rewrite','function f(a){','function f(a) {']]){
    test(mode+' catches a hidden '+label+' despite a complete all-verified review',()=>{
      const current=[after[0].replace(from,to),...after.slice(1)],x=example({mode,current});
      assert.equal(x.decision,'continue');assert.equal(x.review.criteria[0].status,'unmet');
      assert.equal(x.review.criteria[1],pass.criteria[1]);
      assert.equal(x.receipt.scopeCheck.status,'violation');
      assert.equal(x.receipt.scopeCheck.path,path);assert.equal(x.receipt.scopeCheck.line,label==='deletion'?1:2);
      assert.match(x.review.criteria[0].cause,/a\.mjs/);
      assert(x.session.continuity.matches(x.review,x.record));
      x.receipt.scopeCheck.status='clear';
      assert.equal(x.session.receipt().scopeCheck.status,'violation');
    });
  }
}

test('unaltered previous registrations remain advisory and do not enforce exhaustiveness',()=>{
  const {repairScope,...rules}=findingChecks;
  const x=example({rules,current:[after[0]+'extra();\n',...after.slice(1)]});
  assert.equal(x.decision,'completed');assert(!Object.hasOwn(x.receipt,'scopeCheck'));
});

test('unknown scope, incomplete delivery and explicit owner decisions are never repairs',()=>{
  const current=[after[0].replace(protectedLine,''),...after.slice(1)],bad=example({current});
  const owner={...pass,ownerDecision:{needed:true,reason:'confirm'}};
  assert.equal(requireRepairEvidence(owner,bad.receipt),owner);
  assert.equal(requireRepairEvidence(pass,bad.first).criteria[0].status,'unverifiable');
  const failed={criteria:[pass.criteria[0],{id:'behavior',status:'unmet',cause:'independent failure'}]};
  assert.equal(requireRepairEvidence(failed,bad.receipt).criteria[1],failed.criteria[1]);
  const unknown=example({current:[after[0],newTests+'{',after[2]]});
  assert.equal(unknown.receipt.scopeCheck.status,'unknown');
  assert.equal(unknown.decision,'held');
});

test('a later review cannot inherit an unauthorized line as its new permission',()=>{
  const bad=[after[0].replace(protectedLine,''),...after.slice(1)];
  const second=example({prior:bad,current:bad,previousBase:before});
  assert.equal(second.decision,'continue');
  const restored=example({prior:bad,current:after,previousBase:before});
  assert.equal(restored.decision,'completed');
});

// Full-file controls: only the declared operations may change protected bytes.
test('unchanged optional grants, a retained table and a second permitted replacement are safe',()=>{
  for(const current of [before,[prefix+after[0],oldTests,after[2]],
    [original,oldTests,before[2]],[after[0].replace(next,'  return f(2);'),oldTests,before[2]]]){
    const x=example({current});
    assert.equal(x.receipt.scopeCheck.status,'clear');
    assert.equal(x.decision,'completed');
  }
});

test('unlisted paths, CRLF changes, blank replacements and appended lines are not allowed',()=>{
  const noView={...findingChecks,wholeLines:findingChecks.wholeLines.slice(0,1)};
  assert.equal(example({rules:noView}).receipt.scopeCheck.path,ui);
  for(const text of [after[0].replace(next,'  '),after[0].replace(next+'\r\n',next+'\n'),
    after[0].replace(next,next+'\u2028run();'),after[0]+'extra();\r\n',
    after[0].replace('function f(a){','function f(a) {'),after[0].replace(protectedLine,'')]){
    const x=example({current:[text,newTests,after[2]]});
    assert.equal(x.decision,'continue');assert.equal(x.receipt.scopeCheck.path,path);
    assert.equal(x.receipt.scopeCheck.status,'violation');
  }
});

test('one leading block may be removed but not a neighboring comment or trailing code',()=>{
  const adjacent='/* unrelated */\n';
  const x=example({prior:[prefix+adjacent+original,...before.slice(1)]});
  assert.equal(x.receipt.scopeCheck.status,'violation');assert.equal(x.receipt.scopeCheck.line,1);
  const tail=example({prior:[prefix.trimEnd()+' code();\n'+original,...before.slice(1)]});
  assert.equal(tail.decision,'held');
  const absent=example({prior:[original,...before.slice(1)]});
  assert.equal(absent.decision,'completed');
});

test('duplicate old lines cannot grant arbitrary replacements',()=>{
  const x=example({prior:[original+line+'\r\n',...before.slice(1)],current:[after[0]+line+'\r\n',...after.slice(1)]});
  assert.equal(x.receipt.scopeCheck.status,'unknown');
  assert.equal(x.decision,'held');
});

test('renaming appended titles cannot disguise a callback, nested title or baseline change',()=>{
  for(const content of [newTests.replace('check(1)','check(0)'),newTests.replace('inside','outside'),
    newTests.replace('kept','hidden'),newTests+'// extra\n',newTests.replace('async','  async')]){
    const x=example({current:[after[0],content,after[2]]});
    assert.equal(x.receipt.scopeCheck.path,tests);assert.equal(x.receipt.scopeCheck.status,'violation');
    assert.equal(x.decision,'continue');
  }
  const x=example({current:[after[0],newTests.replace("'second'","'x' + name"),after[2]]});
  assert.equal(x.receipt.scopeCheck.status,'unknown');assert.equal(x.decision,'held');
});

test('an ambiguous title cannot hide a known violation on another file',()=>{
  const x=example({current:[after[0],newTests+'{',after[2]+'extra();\n']});
  assert.equal(x.receipt.scopeCheck.status,'violation');assert.equal(x.receipt.scopeCheck.path,ui);
  assert.equal(x.decision,'continue');
});
