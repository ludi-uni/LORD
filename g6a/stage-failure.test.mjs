import test from 'node:test';
import assert from 'node:assert/strict';
import {causeText,failureCause,stageFailureText} from './stage-failure.mjs';
import {TrustedProjectFileError} from './trusted-project-files.mjs';

test('a failure is reduced to a closed kind and a short code',()=>{
  const sqlite=errcode=>Object.assign(Error('SQL text'),{code:'ERR_SQLITE_ERROR',errcode});
  assert.deepEqual(failureCause(sqlite(5)),{kind:'database',code:'busy',errcode:5});
  assert.deepEqual(failureCause(sqlite(1811)),{kind:'database',code:'failed',errcode:1811});
  assert.deepEqual(failureCause(Object.assign(Error('open C:/private'),{code:'EBUSY',syscall:'open'})),{kind:'file-system',code:'EBUSY'});
  assert.deepEqual(failureCause(Object.assign(Error('x'),{code:'ENOENT',syscall:'spawn devin'})),{kind:'system',code:'ENOENT'});
  assert.deepEqual(failureCause(new TrustedProjectFileError('C:/private')),{kind:'file-check',code:'refused'});
  assert.deepEqual(failureCause(new TypeError('C:/private')),{kind:'unexpected',code:'TypeError'});
  assert.deepEqual(failureCause(new Error('wrapper',{cause:sqlite(5)})),{kind:'database',code:'busy',errcode:5});
  for(const odd of [undefined,null,'C:/private',{code:'C:/private',name:'a b'}])assert.deepEqual(failureCause(odd),{kind:'unexpected',code:'unknown'});
});

test('a stop after any requested change says that changes may remain',()=>{
  const failure={point:'after-reply',cause:{kind:'file-system',code:'EBUSY'}},remains=/ファイル変更は残っている可能性があります/;
  for(const action of ['write','mkdir','delete','purge-trash','clean-cargo','ignore-temp','planner-record'])
    assert.match(stageFailureText(failure,[{action:action+'-requested'}]),remains,action);
  assert.doesNotMatch(stageFailureText(failure,[{action:'read'},{action:'list-complete'},{action:'refused'}]),remains);
});

test('every recorded point has its own wording',()=>{
  const texts=['prepare','before-send','after-reply','complete'].map(point=>stageFailureText({point,cause:{kind:'database',code:'busy'}}));
  assert.equal(new Set(texts).size,4);
  assert.ok(texts.every(text=>text.includes('データベースの競合')&&!text.includes('undefined')));
  assert.equal(causeText({kind:'unexpected',code:'TypeError'}),'想定外のエラー：TypeError');
});
