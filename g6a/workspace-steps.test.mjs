import test from 'node:test';
import assert from 'node:assert/strict';
import {requestStep,planStep,retainedSelectionChange} from './request-ui/workspace-steps.mjs';

test('workspace list and conversation offer the same destination as the matching plan',()=>{
  for(const [key,state,tab] of [
    ['approve','draft',2],['awaiting-start','approved',3],['working','running',3],
    ['held','held',3],['delivered','delivered',4],
  ]){
    const link=requestStep({identity:'explicit',state:{key}});
    assert.equal(link.tab,tab);
    assert.deepEqual(link,planStep({state,delivery:state==='delivered'?{}:null},1));
  }
});

test('a missing plan leads back to the conversation or existing specification',()=>{
  assert.equal(planStep(null,null).tab,0);
  assert.equal(planStep(null,1).tab,1);
  assert.equal(requestStep({identity:'explicit',state:{key:'consult'}}),null);
});

test('expired plans point to the deadline without suggesting approval',()=>{
  const expired=planStep({state:'draft'},1,true);
  assert.equal(expired.tab,2);
  assert.match(expired.label,/期限/);
  assert.match(expired.message,/始まっていません/);
  assert.equal(planStep({state:'held'},1,true).tab,3);
  assert.equal(planStep({state:'delivered',delivery:{}},1,true).tab,4);
});

test('unknown states, legacy records, and missing evidence do not offer a false destination',()=>{
  for(const identity of ['single','derived']){
    assert.equal(requestStep({identity,state:{key:'delivered'}}),null);
  }
  for(const key of ['unknown','toString','external-unknown']){
    assert.equal(requestStep({identity:'explicit',state:{key}}),null);
    assert.equal(planStep({state:key},1),null);
  }
  assert.equal(planStep({state:'delivered',delivery:null},1),null);
});

test('retained examples compare exact inputs, even when selection counts are unchanged',()=>{
  const row=input=>({input,selected:true});
  assert.deepEqual(retainedSelectionChange([], [row('   ')]),{added:1,removed:0});
  assert.deepEqual(retainedSelectionChange([row(' ')],[row('   ')]),{added:1,removed:1});
  assert.deepEqual(retainedSelectionChange([row('a')],[{input:'a',selected:false}]),{added:0,removed:1});
  assert.equal(retainedSelectionChange([row('a'),row('b')],[row('b'),row('a')]),null);
  assert.equal(retainedSelectionChange(null,[row('a')]),null);
});
