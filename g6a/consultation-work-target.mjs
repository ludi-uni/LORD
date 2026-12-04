import assert from 'node:assert/strict';
import {sum} from '../g4b/workspace-tree.mjs';
import {runNodeTests} from '../g4b/workspace-node-test.mjs';
import {inspectVerifierImage,verifyLive} from '../g3b/live-verify.mjs';
import {retainedExamplePrefix} from './retained-examples.mjs';

// Only data can travel from a consultation into this existing isolated adapter.
// In particular, no command, import graph, repo path or test code is taken from the proposal.
export function newWorkTarget(o,baseline){
  assert.ok(baseline?o?.target==='existing'||o?.target==='delivered':o?.target==='new-node-function','納品物の改修には、元の納品時の仕様を会話で添付してください。');
  if(baseline){
    assert.ok((!o.entry||o.entry===baseline.entry)&&(!o.symbol||o.symbol===baseline.symbol),'公開関数または入口が元の納品物と異なります。');
    o={...o,entry:baseline.entry,symbol:baseline.symbol};
  }
  assert.match(o.entry,/^src\/[a-z][a-z0-9_-]{0,39}\.mjs$/,'entry は src/で始まり、小文字英字で始まる小文字英数字・_・-だけの .mjs ファイル名にしてください。');
  assert.match(o.symbol,/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/,'公開関数名を確認してください。');
  assert.ok(Array.isArray(o.requirements)&&o.requirements.length&&Array.isArray(o.criteria),'要求と検収例を確認してください。');
  const ids=new Set(o.requirements.map(r=>r.id));
  assert.equal(ids.size,o.requirements.length,'要求IDが重複しています。');
  const seen=new Map(),retained=new Map(),covered=new Set();let successes=0;
  for(const criterion of o.criteria){
    const reference=typeof criterion.requirement==='string'?criterion.requirement.trim():'';
    const id=ids.has(reference)?reference:reference.match(/^([A-Za-z][A-Za-z0-9_-]*)[。:：]\s*\S/)?.[1];
    assert.ok(ids.has(id)&&Array.isArray(criterion.cases),'要求と検収例を対応付けてください。');
    // Older consultation schemas put the check description after the ID.
    const legacyMessage=reference.match(/メッセージに\s*([^\s。]+)\s*が含まれること/)?.[1];
    for(const row of criterion.cases){
      assert.ok(typeof row.input==='string'&&Buffer.byteLength(row.input)<=1000&&typeof row.reject==='boolean','検収の入力と結果を確認してください。');
      assert.ok(row.retainInTest===undefined||typeof row.retainInTest==='boolean','納品テストに残す例の指定を確認してください。');
      if(!row.reject)assert.ok(typeof row.expectedJSON==='string'&&Buffer.byteLength(row.expectedJSON)<=1200,'検収の期待値を確認してください。');
      const message=row.reject?(row.messageIncludes||legacyMessage||''):'';
      assert.ok(typeof message==='string'&&Buffer.byteLength(message)<=240,'例外メッセージの検収条件が長すぎます。');
      const expect=row.reject?{rejected:true,...(message?{messageIncludes:message}:{})}:{out:JSON.parse(row.expectedJSON)};
      if(seen.has(row.input))assert.deepEqual(seen.get(row.input),expect,'同じ入力に異なる期待値があります。');
      seen.set(row.input,expect);if(row.retainInTest===true)retained.set(row.input,expect);covered.add(id);if(!row.reject)successes++;
    }
  }
  assert.ok(successes>0&&seen.size<=24&&o.requirements.every(r=>covered.has(r.id)),'各要求に検収例を割り当て、正常例を1件以上、重複を除き24件以内にまとめてください。');
  const before=baseline?.files??{},testFiles=baseline?.testFiles??['test/main.test.mjs'];
  if(baseline)assert.ok(Object.hasOwn(before,o.entry)&&testFiles.length&&testFiles.every(file=>Object.hasOwn(before,file)),'納品元の実装とテストを照合できません。');
  const reviseRetained=baseline&&(o.target==='existing'||o.target==='delivered')&&o.retainedRevision==='revise';
  assert.ok(o.retainedRevision===undefined||o.retainedRevision==='preserve'||o.retainedRevision==='revise','納品テスト例の改訂方法を確認してください。');
  if(baseline?.retainedExamples!==undefined&&!reviseRetained){
    assert.ok(Array.isArray(baseline.retainedExamples),'納品元のテスト例を照合できません。');
    for(const row of baseline.retainedExamples){
      assert.ok(Array.isArray(row)&&row.length===2&&typeof row[0]==='string'&&row[1]&&typeof row[1]==='object','納品元のテスト例を照合できません。');
      assert.ok(seen.has(row[0]),'前回の納品テスト例が今回の検収例にありません。同じ納品物を改修するには、前回と同じ入力と期待結果を仕様に戻してください。');
      assert.deepEqual(seen.get(row[0]),row[1],'前回の納品テスト例の期待結果が変わっています。同じ納品物を改修するには、前回の期待結果を仕様に戻してください。');
      retained.set(row[0],row[1]);
    }
  }
  const retainedExamples=[...retained];
  const canRetainExamples=testFiles.length===1&&testFiles[0]==='test/main.test.mjs';
  assert.ok(!retainedExamples.length||canRetainExamples,'納品テストに残す例は test/main.test.mjs で確認してください。');
  const verifier={profile:'relative-esm-v1',entry:o.entry,symbol:o.symbol};
  if(retainedExamples.length)assert.ok(Buffer.byteLength(retainedExamplePrefix({verifier,retainedExamples}))<=16384,'納品テストがサイズ上限を超えます。残す例の数か長さを減らしてください。');
  return {repoId:baseline?'delivered-project':'new-project',commit:null,before,scope:baseline?Object.keys(before).map(path=>({path,ops:['edit']})):[{path:'src/',ops:['add']},{path:'test/main.test.mjs',ops:['add']}],
    test:{profile:'node-test-v1',files:testFiles},verifier,cases:[...seen],
    ...(canRetainExamples&&retainedExamples.length?{retainedExamples}:{}),repairLimit:1,maxStarts:5};
}
export function newWorkTargetIssue(o,baseline){try{newWorkTarget(o,baseline);return null;}catch(e){return e instanceof SyntaxError?'検収の期待値を読み取れませんでした。':e.code==='ERR_ASSERTION'?e.message.split(/\r?\n/,1)[0].replace(/\x1b\[[0-9;]*m/g,''):'計画に必要な項目を確認できません。';}}
export const newWorkTargetReady=o=>newWorkTargetIssue(o)===null;
export const targetRuntimeReady=()=>inspectVerifierImage().available;
export function testNewWork(files,config,deadline,contract){
  if(!contract?.retainedExamples)return runNodeTests(files,config,{deadline});
  const treeDigest=sum(files),prefix=retainedExamplePrefix(contract),testFile='test/main.test.mjs';
  const failed=diagnostic=>({profile:config?.profile,treeDigest,pass:false,reason:'tests-not-passed',retainedExamplesFailed:true,diagnostic});
  if(typeof files?.[testFile]!=='string')return failed('approved test file test/main.test.mjs is missing');
  if(!files[testFile].startsWith(prefix)&&!files[testFile].startsWith(prefix.replace(/\n/g,'\r\n')))return failed('approved retained examples must be the exact LF or CRLF prefix of test/main.test.mjs');
  const trusted=runNodeTests({...files,[testFile]:prefix},{profile:'node-test-v1',files:[testFile]},{deadline});
  if(!trusted.pass)return trusted.reason==='tests-not-passed'?failed('approved retained examples did not pass in their isolated test run'):{...trusted,treeDigest};
  if(trusted.counts?.tests!==contract.retainedExamples.length)return failed('approved retained example execution count did not match the contract');
  const ordinary=runNodeTests(files,config,{deadline});
  if(!ordinary.pass)return ordinary;
  if(ordinary.counts?.tests<contract.retainedExamples.length)return failed('normal test execution did not include every approved retained example');
  return {...ordinary,retainedExampleCount:contract.retainedExamples.length};
}
export function verifyNewWork(files,cases,verifier){
  const source=Object.fromEntries(Object.entries(files).filter(([file])=>file.startsWith('src/')));
  const r=verifyLive(source,cases,true,verifier);
  return {pass:r.pass,checks:r.proof.length,treeDigest:sum(files)};
}
