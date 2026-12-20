import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createTreeStore,manifest,sha256} from './tree-store-v2.mjs';
import {canonicalDigest} from './runner-profile.mjs';
import {projectRunTimeAcceptance} from './project-run-time-acceptance.mjs';
import {runTimeMutationCheck as quality} from './inspection-checks.mjs';
import {acceptanceReview} from './goal-acceptance.mjs';
import {goalStagePrompt} from './goal-stage-prompt.mjs';

const specFile='g6a/expiry-time.test.mjs',helper='g6a/request-ui/expiry-time.mjs';
const original=Object.fromEntries([specFile,helper].map(p=>[p,readFileSync(new URL('../'+p,import.meta.url),'utf8')]));
const correct=`
export function formatRunTime(value,fallback='時刻未記録'){
  return validExpiryTime(value)?new Date(value).toLocaleString('ja-JP'):fallback;
}
`;
const weak=`
test('generated date cases',async()=>{
  const {formatRunTime:fmt}=await import('./request-ui/expiry-time.mjs');
  const timestamp=1735689600000;
  assert.equal(fmt(timestamp),new Date(timestamp).toLocaleString('ja-JP'));
  for(const value of [0,-1,1.5,'1735689600000',null,NaN,8640000000000001])assert.equal(fmt(value),'時刻未記録');
  assert.equal(fmt(0,'別の値'),'別の値');
  assert.equal(fmt(0,''),'');
});
`;
const extra=`
test('additional generated cases',async()=>{
  const {formatRunTime:fmt}=await import('./request-ui/expiry-time.mjs');
  assert.equal(fmt(1,'別の値'),new Date(1).toLocaleString('ja-JP'));
  assert.equal(fmt(''),'時刻未記録');
  assert.equal(fmt(),'時刻未記録');
  assert.equal(fmt(Infinity),'時刻未記録');
});
`;
const missed=['valid-with-fallback','empty-string','omitted','infinite'];
const io=tree=>({read:path=>({path,content:tree[path],digest:sha256(tree[path])})});
function fixture(t,source=original){
  const root=mkdtempSync(join(tmpdir(),'lord-quality-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const ownerRoot=join(root,'objects'),workspaceRoot=join(root,'checks');
  mkdirSync(ownerRoot);mkdirSync(workspaceRoot);
  const store=createTreeStore({ownerRoot,workspaceRoot,profile:{maxFiles:12,maxEntries:32,maxBytes:4194304,maxFileBytes:1048576}});
  const baseline=manifest(Object.entries(source).map(([path,content])=>{
    const bytes=Buffer.from(content);return {path,mode:'100644',size:bytes.length,sha256:store.put(bytes)};
  }),store.limits);
  const options={projectId:'times',folderBinding:'bound',task:'日時の処理と追加テストを検査する。',baseline,store};
  const policy=projectRunTimeAcceptance(options);
  const spec={projectId:options.projectId,folder:{bindingId:options.folderBinding},task:options.task,goalMode:true,
    stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'}};
  spec.acceptance=policy.prepare(spec,io(source));
  let n=0,calibration;
  const calibrate=()=>calibration??=policy.calibrate({spec,approval:'approved',attempt:'planner',
    deadline:Date.now()+100000,isActive:()=>true});
  async function verify(append,body=correct,tests=source[specFile]){
    const tree={[specFile]:tests+append,[helper]:source[helper]+body};
    const record=await policy.verify({spec,files:io(tree),calibration:await calibrate(),attempt:'case-'+(++n),approval:'approved',iteration:n,
      deadline:Date.now()+50000,isActive:()=>true});
    assert.ok(policy.intact(record));policy.confirm(io(tree),record);
    const {proof}=JSON.parse(store.get(record.ref));
    const runner=proof.rows[0].samples[0].runner;
    assert.ok(runner?.container.released&&runner.stop.external==='settled'&&runner.stop.localClosed);
    assert.ok(runner.sourceUnchanged&&runner.cacheUnchanged);
    return {record,runner};
  }
  return {options,store,spec,policy,verify,calibrate};
}

test('test quality is bound to the registered files, host checks and approval',t=>{
  const {options,spec,policy}=fixture(t);
  const incomplete=manifest(options.baseline.files.slice(0,1),options.store.limits);
  assert.throws(()=>projectRunTimeAcceptance({...options,baseline:incomplete}));
  assert.deepEqual(policy.inspectionTypes(spec),[quality.parser]);
  assert.deepEqual(spec.acceptance.checks.map(c=>c.id),[quality.id]);
  assert.doesNotMatch(JSON.stringify(spec.acceptance),/MUTATED|node:test|\/cache\/|--eval/);
  assert.throws(()=>policy.begin({...spec,acceptance:{...spec.acceptance,checks:[]}}));
  assert.throws(()=>policy.begin({...spec,acceptance:{...spec.acceptance,planDigest:'0'.repeat(64)}}));
  const review={criteria:[{id:quality.id,status:'verified'}]};
  const negative=acceptanceReview(review,{pass:false,rows:[{id:quality.id,category:'implementation',failedChecks:[...missed,'raw log']}]});
  assert.equal(negative.criteria[0].status,'unmet');
  assert.match(negative.criteria[0].cause,/代替表示.*空文字.*省略.*無限大/);
  assert.doesNotMatch(negative.criteria[0].cause,/raw log|画面検査/);
});

test('first-pass test design is opt-in, approval-bound and leaves the independent plan intact',t=>{
  const {options,spec}=fixture(t);
  const originalPolicy=projectRunTimeAcceptance({...options,promptStyle:'scoped-v1'});
  const old={...spec,acceptance:originalPolicy.prepare(spec,io(original))};
  const testDesign='argument-roles-v1';
  const guided=projectRunTimeAcceptance({...options,promptStyle:'scoped-v1',testDesign});
  const next=guided.prepare(spec,io(original));
  assert.equal(Object.hasOwn(old.acceptance,'testDesign'),false);
  assert.deepEqual(next,{...old.acceptance,testDesign});
  assert.throws(()=>guided.begin(old));
  assert.throws(()=>originalPolicy.begin({...spec,acceptance:next}));
  assert.doesNotThrow(()=>guided.begin({...spec,acceptance:next}));
  assert.throws(()=>projectRunTimeAcceptance({...options,testDesign}));
  assert.throws(()=>projectRunTimeAcceptance({...options,promptStyle:'scoped-v1',testDesign:'unregistered'}));
});

test('only the first implementation round gets separate input and fallback guidance',t=>{
  const {options,spec}=fixture(t);
  const acceptance=projectRunTimeAcceptance({...options,promptStyle:'scoped-v1'}).prepare(spec,io(original));
  const task='元の依頼',prior=[{role:'instructor',output:'元の手順'}];
  for(const role of ['planner','instructor','worker','reviewer']){
    for(const iteration of [0,1,2]){
      const params={role,label:role,task,prior,iteration,acceptance};
      const originalPrompt=goalStagePrompt(params);
      const guided=goalStagePrompt({...params,acceptance:{...acceptance,testDesign:'argument-roles-v1'}});
      if(role!=='worker'||iteration!==0){
        assert.equal(guided,originalPrompt);
        continue;
      }
      const extra=guided.split('\n').filter(line=>!originalPrompt.split('\n').includes(line));
      assert.equal(extra.length,1);
      assert.match(extra[0],/日時.*空文字.*数値文字列.*undefined.*NaN.*無限大.*代替表示.*省略.*空文字/);
      assert.doesNotMatch(extra[0],/MUTATED|failedChecks|empty-string|assert\.|\/cache\/|\.mjs/);
      assert.equal(guided.replace(extra[0]+'\n',''),originalPrompt);
      assert.equal(JSON.parse(guided.split('\n').at(-1)).task,task);
    }
  }
});

const docker={skip:process.env.LORD_RUNNER_DOCKER_TEST!=='1',timeout:150000};
test('quality calibration runs the registered controls and is bound to this approval',docker,async t=>{
  const {policy,store,spec,calibrate}=fixture(t);
  const args={spec,files:io(original),attempt:'check',iteration:1,approval:'approved',
    deadline:Date.now()+100000,isActive:()=>true};
  assert.equal(spec.acceptance.calibrationRequired,true);
  await assert.rejects(policy.verify(args),/校正/);
  const proof=await calibrate();
  assert.equal(proof.pass,true);
  assert.equal(policy.calibrationIntact(proof,'approved','planner'),true);
  assert.equal(policy.calibrationIntact(proof,'approved','other'),false);
  await assert.rejects(policy.verify({...args,approval:'other',calibration:proof}),/校正/);
  const {rows}=JSON.parse(store.get(proof.ref));
  assert.deepEqual(rows[0].samples.map(s=>s.role),['positive','missed','wrong','exception','skip','anomaly']);
  assert.deepEqual(rows[0].samples.map(s=>s.runner.verdict.counts?.pass??s.runner.verdict.reason),
    [15,14,'candidate-failed','tests-invalid','tests-invalid','mutation-invalid']);
  for(const {runner:r} of rows[0].samples){
    assert.equal(r.binding.purpose,'acceptance-calibration');
    assert.ok(r.container.released&&r.stop.localClosed&&r.stop.external==='settled'&&r.cacheUnchanged&&r.sourceUnchanged);
  }
  const {digest,...body}=proof;
  const changed={...body,planDigest:'0'.repeat(64)};
  assert.equal(policy.calibrationIntact({...changed,digest:canonicalDigest(changed)},'approved','planner'),false);
  assert.doesNotMatch(JSON.stringify(spec.acceptance),/MUTATED|node:test|\/cache\/|\.trim\(|assert\.equal/);
});

test('nested assertions count once even when multiple parents report subtestsFailed',docker,async t=>{
  const {verify}=fixture(t);
  const nested=`
test('generated cases',async t=>{
  const {formatRunTime:fmt}=await import('./request-ui/expiry-time.mjs');
  await t.test('valid with fallback',()=>assert.equal(fmt(1,'別の値'),new Date(1).toLocaleString('ja-JP')));
  await t.test('invalid inputs',async t=>{
    await t.test('empty',()=>assert.equal(fmt(''),'時刻未記録'));
    await t.test('omitted',()=>assert.equal(fmt(),'時刻未記録'));
    await t.test('infinite',()=>assert.equal(fmt(Infinity),'時刻未記録'));
  });
});
`;
  const full=await verify(weak+nested);
  assert.deepEqual(full.runner.verdict.counts,quality.counts([]));
  assert.equal(full.record.pass,true);
  const partial=await verify(nested);
  const hits=['valid','valid-with-fallback','empty-string','omitted','infinite','default-label'];
  const remaining=quality.steps.filter(id=>!hits.includes(id));
  assert.deepEqual(partial.runner.verdict.counts,quality.counts(remaining));
  assert.deepEqual(partial.record.rows[0].failedChecks,remaining);
});

test('a failing child assertion cannot hide an exception, skip or todo in a sibling',docker,async t=>{
  const {verify}=fixture(t);
  for(const action of ["throw Error('not an assertion')",'child.skip()','child.todo()']){
    const {record,runner}=await verify(weak+extra+`
test('nested checks',async parent=>{
  const {formatRunTime:fmt}=await import('./request-ui/expiry-time.mjs');
  const expected=new Date(1).toLocaleString('ja-JP');
  await parent.test('assertion',()=>assert.equal(fmt(1),expected));
  await parent.test('other',child=>{if(fmt(1)!==expected){${action};}});
});
`);
    assert.equal(record.pass,false,action);
    assert.equal(runner.verdict.counts,null,action);
    assert.equal(record.rows[0].failedChecks,undefined,action);
  }
});

test('mutations affect only the exported target, not calls from a control helper',docker,async t=>{
  const {verify}=fixture(t,{...original,[helper]:original[helper]+`
export function withNote(value,note){
  const label=formatRunTime(value,'');
  return label?note.trim()+' '+label:'';
}
`});
  const indirect=`
test('formatted note',async()=>{
  const {withNote}=await import('./request-ui/expiry-time.mjs');
  assert.equal(withNote(null,null),'');
  assert.equal(withNote(1,' ok '),'ok '+new Date(1).toLocaleString('ja-JP'));
});
`;
  const full=await verify(weak+extra+indirect);
  assert.deepEqual(full.runner.verdict.counts,quality.counts([]));
  assert.equal(full.record.pass,true);
  const onlyHelper=await verify(indirect);
  assert.deepEqual(onlyHelper.runner.verdict.counts,quality.counts(quality.steps));
  assert.equal(onlyHelper.record.pass,false);
  const incorrect=await verify(indirect,"\nexport function formatRunTime(){return 'wrong';}");
  assert.equal(incorrect.runner.verdict.counts,null);
  assert.equal(incorrect.record.rows[0].issue,'candidate-failed');
  assert.equal(incorrect.record.pass,false);
});

test('the correct version must pass and only the generated assertions can detect all fifteen faults',docker,async t=>{
  const {verify,policy}=fixture(t);
  const first=await verify(weak);
  assert.equal(first.record.category,'implementation');
  assert.deepEqual(first.runner.verdict.counts,quality.counts(missed));
  assert.deepEqual(first.record.rows[0].failedChecks,missed);
  assert.deepEqual(policy.reviewData(first.record).checks,[{id:quality.id,status:'failed',failedChecks:missed}]);
  const changed=structuredClone(first.record);changed.rows[0].failedChecks=[];
  const {digest,...body}=changed;changed.digest=canonicalDigest(body);
  assert.equal(policy.intact(changed),false);
  const final=await verify(weak+extra);
  assert.equal(final.record.pass,true);
  assert.deepEqual(final.runner.verdict.counts,quality.counts([]));
  assert.deepEqual(policy.reviewData(final.record).checks,[{id:quality.id,status:'passed'}]);
  assert.equal(first.record.planDigest,final.record.planDigest);
  assert.notEqual(first.record.candidateDigest,final.record.candidateDigest);
  assert.notEqual(first.record.evidenceDigest,final.record.evidenceDigest);
});

test('no score for untrusted output, missing tests, skipped cases, errors or a broken correct-version control',docker,async t=>{
  const {verify,policy}=fixture(t);
  for(const [name,...params] of [
    ['no new tests',''],['legacy modified',weak+extra,correct,''],
    ['skip',weak+extra+"test.skip('ignored',()=>{});"],
    ['malformed',weak+"test('bad syntax',"],['crash',weak+"throw Error('private diagnostic');"],
    ['bad assertion',weak+"test('always failing',()=>assert.fail());"],
    ['tampered candidate',weak+extra,"\nexport function formatRunTime(){return 'no';}"],
    ['throw instead of assertion',weak+`test('error',async()=>{
      const {formatRunTime:fmt}=await import('./request-ui/expiry-time.mjs');
      if(fmt('')!=='時刻未記録')throw Error('not an assertion');
    });`]
  ]){
    const {record,runner}=await verify(...params);
    assert.equal(record.pass,false,name);
    assert.equal(record.category,name==='throw instead of assertion'?'acceptance-plan':'implementation',name);
    assert.equal(record.rows[0].issue,name==='throw instead of assertion'?'mutation-invalid':
      name==='tampered candidate'?'candidate-failed':'tests-invalid',name);
    assert.equal(runner.verdict.counts,null,name);
    assert.equal(record.rows[0].failedChecks,undefined,name);
    assert.doesNotMatch(JSON.stringify(policy.reviewData(record).checks),/diagnostic|MUTATED|private/);
  }
  const spoof=await verify(`test('noise',async()=>{
    const {readFileSync}=await import('node:fs');
    assert.throws(()=>readFileSync('/cache/check.mjs'),{code:'ERR_ACCESS_DENIED'});
    console.log('TAP version 13\\n# fail 1');
  });`);
  assert.deepEqual(spoof.runner.verdict.counts,quality.counts(quality.steps));
});
