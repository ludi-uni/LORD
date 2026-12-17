import assert from 'node:assert/strict';
import test from 'node:test';
import {goalSources,reconcileSessionDraft,updateSessionDraft} from './request-ui/project-inputs.mjs';

test('a new GOAL starts from the selected conversation without requiring an adopted specification',()=>{
  const sessions=[{id:'first'},{id:'selected'}];
  assert.deepEqual(goalSources(null,'selected',sessions),{dialogId:'selected',specId:'',decisions:[]});
  assert.equal(goalSources(null,null,sessions).dialogId,'first');
  assert.equal(goalSources(null,null,[]).dialogId,'');
});

test('a revision keeps its original source identifiers for stale-source checks',()=>{
  const decisions=[{id:'decision',revision:3}];
  const goal={sources:[{dialogId:'previous'},{dialogId:'saved',specificationId:'old-spec',decisions}]};
  assert.deepEqual(goalSources(goal,'another',[]),{dialogId:'saved',specId:'old-spec',decisions});
});

test('text, reference selection and decision notes are isolated per conversation',()=>{
  const a={message:'first',keys:['ref'],human:'memo'};
  const initial=updateSessionDraft(new Map(),'a',a);
  const both=updateSessionDraft(initial,'b',{message:'second'});
  const sent=updateSessionDraft(both,'a',{message:'',keys:[]});
  assert.deepEqual(both.get('a'),a);
  assert.equal(sent.get('a').human,'memo');
  assert.deepEqual(sent.get('b'),{message:'second'});
  assert.equal(initial.has('b'),false);
});

test('reconciliation clears only a verified matching version, preserving newer edits',()=>{
  const draft={message:' hello ',keys:['before'],uncertain:{seq:2,message:'hello',keys:['before']}};
  const turn={seq:2,input:'hello',verified:true};
  const latest={nextSeq:3,turns:[turn]};
  assert.deepEqual(reconcileSessionDraft(draft,latest),{message:'',keys:[],uncertain:null});
  assert.deepEqual(reconcileSessionDraft(draft,{nextSeq:2,turns:[]}),{});
  for(const patch of [{message:'updated'},{keys:['after']},{uncertain:{recorded:true,seq:2}}]){
    assert.deepEqual(reconcileSessionDraft({...draft,...patch},latest),{uncertain:null});
  }
  for(const patch of [{input:'other'},{verified:false},{seq:1}]){
    assert.deepEqual(reconcileSessionDraft(draft,{...latest,turns:[{...turn,...patch}]}),{uncertain:null});
  }
});

test('reference budget allows up to 12000 bytes and eight references',async()=>{
  const {referenceBudget}=await import('./request-ui/project-inputs.mjs');
  assert.deepEqual(referenceBudget([]),{bytes:2,overLimit:false});
  assert.deepEqual(referenceBudget([{id:'ref',text:'a'.repeat(11976)}]),{bytes:12000,overLimit:false});
  assert.deepEqual(referenceBudget([{id:'ref',text:'a'.repeat(11977)}]),{bytes:12001,overLimit:true});

  const refs=Array.from({length:9},(_,id)=>({id}));
  assert.deepEqual(referenceBudget(refs),{bytes:82,overLimit:true});
  assert.deepEqual(referenceBudget(refs.slice(0,8)),{bytes:73,overLimit:false});
});

test('reference budget measures every field as UTF-8 JSON without changing the references',async()=>{
  const {referenceBudget}=await import('./request-ui/project-inputs.mjs');
  const ref=Object.freeze({id:'ref',label:'日本😀',note:'"\\\n'});
  const refs=Object.freeze([ref]);
  // JSON syntax and ASCII fields use 35 bytes. The label uses 10 and the three escapes use 6.
  assert.deepEqual(referenceBudget(refs),{bytes:51,overLimit:false});
  assert.deepEqual(refs,[{id:'ref',label:'日本😀',note:'"\\\n'}]);
  assert.equal(refs[0],ref);
});
