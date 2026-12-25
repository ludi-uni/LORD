import test from 'node:test';
import assert from 'node:assert/strict';
import {unverifiableStopText} from './unverifiable-stop.mjs';

const before='確認できない条件があるため、この依頼は停止しました。確認できなかった条件：';
const after='。原因を確認し、条件や依頼本文を見直して新しい依頼を作成してください。';
const unmet={id:'U1',status:'unmet',cause:'未達の原因'};
const verified={id:'V1',status:'verified'};
const blocked=(id,cause)=>({id,status:'unverifiable',cause});

test('returns null unless unverifiable and unmet criteria are both present',()=>{
  assert.equal(unverifiableStopText([blocked('C1','権限なし')]),null);
  assert.equal(unverifiableStopText([unmet]),null);
  assert.equal(unverifiableStopText([verified,{id:'V2',status:'verified'}]),null);
  assert.equal(unverifiableStopText([]),null);
});

test('shows the full text for one unverifiable criterion',()=>{
  const expected='確認できない条件があるため、この依頼は停止しました。確認できなかった条件：C1（権限なし）。原因を確認し、条件や依頼本文を見直して新しい依頼を作成してください。';
  const criteria=[blocked('C1','権限なし'),unmet];
  assert.equal(unverifiableStopText(criteria),expected);
  assert.equal(unverifiableStopText(criteria,{cleanupRequested:false}),expected);
});

test('adds the cleanup guidance only when cleanup was requested',()=>{
  assert.equal(
    unverifiableStopText([blocked('C1','権限なし'),unmet],{cleanupRequested:true}),
    '確認できない条件があるため、この依頼は停止しました。確認できなかった条件：C1（権限なし）。原因を確認し、条件や依頼本文を見直して新しい依頼を作成してください。整理を続ける場合は、新しいゴール依頼で「整理状況・Git状態を確認」を選んでください。'
  );
});

test('lists three criteria in order without a remainder or unmet criteria',()=>{
  const text=unverifiableStopText([blocked('C3','原因3'),unmet,blocked('C1','原因1'),verified,blocked('C2','原因2')]);
  assert.equal(text,before+'C3（原因3）、C1（原因1）、C2（原因2）'+after);
  assert.doesNotMatch(text,/U1|未達の原因|ほか/);
});

test('lists the first three of five criteria and counts the rest',()=>{
  const text=unverifiableStopText([
    blocked('C1','原因1'),blocked('C2','原因2'),unmet,
    blocked('C3','原因3'),blocked('C4','原因4'),blocked('C5','原因5')
  ]);
  assert.equal(text,before+'C1（原因1）、C2（原因2）、C3（原因3）、ほか2件'+after);
  assert.doesNotMatch(text,/U1|未達の原因/);
});

for(const [name,cause,expected] of [
  ['collapses whitespace and newlines',' a\n\n b ','C1（a b）'],
  ['keeps exactly 80 characters','あ'.repeat(80),'C1（'+'あ'.repeat(80)+'）'],
  ['shortens 81 characters','あ'.repeat(81),'C1（'+'あ'.repeat(80)+'…）'],
  ['shortens 81 characters without splitting an emoji','あ'.repeat(79)+'😀い','C1（'+'あ'.repeat(79)+'😀…）'],
  ['shows only the ID for a blank cause',' \n ','C1'],
  ['drops the full stop before the closing bracket','証拠がない。 ','C1（証拠がない）'],
  ['keeps a full stop inside the cause','一つ目。二つ目。','C1（一つ目。二つ目）'],
  ['does not count the dropped full stop','あ'.repeat(80)+'。','C1（'+'あ'.repeat(80)+'）'],
  ['removes control and direction characters','a\u202eb\u2066c\u200fd\u0007e','C1（a b c d e）'],
  ['shows only the ID for a full stop alone','。','C1'],
  ['shows only the ID for an empty cause','','C1'],
  ['shows only the ID for a non-string cause',123,'C1']
])test('cause: '+name,()=>{
  assert.equal(unverifiableStopText([blocked('C1',cause),unmet]),before+expected+after);
});

test('cause: shows only the ID when the cause is missing',()=>{
  assert.equal(unverifiableStopText([{id:'C1',status:'unverifiable'},unmet]),before+'C1'+after);
});

test('does not change the input',()=>{
  const criteria=[blocked('C1',' a\n b '),{...unmet},blocked('C2','あ'.repeat(81)),blocked('C3','原因3'),blocked('C4','原因4')];
  const copy=structuredClone(criteria);
  unverifiableStopText(criteria,{cleanupRequested:true});
  assert.deepEqual(criteria,copy);
});
