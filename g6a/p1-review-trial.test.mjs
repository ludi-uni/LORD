import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalDigest} from './runner-profile.mjs';
import {runReviewTrial} from './fixtures/p1-review-trial.mjs';

function record({rows=[{id:'json',pass:false,category:'implementation',evidenceDigest:canonicalDigest('e-json')}]}={}){
  const value={candidateDigest:canonicalDigest('candidate-a'),digest:'',evidenceDigest:canonicalDigest('record-evidence'),rows,
    changes:[{path:'cli.mjs',before:canonicalDigest('old'),after:canonicalDigest('new')}]};
  const {digest,...body}=value;return {...value,digest:canonicalDigest(body)};
}
const finding={candidateDigest:canonicalDigest('candidate-a'),criterionId:'json',evidenceDigest:canonicalDigest('e-json'),path:'cli.mjs',code:'json-value',kind:'mandatory'};

test('only Advanced dispatches two reviewers concurrently',async()=>{
  let started=0,release;const gate=new Promise(resolve=>{release=resolve;});
  const reviewer=async()=>{started++;await gate;return [finding];};
  const pending=runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{requirements:reviewer,quality:reviewer}});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(started,2);release();
  const result=await pending;assert.equal(result.state,'reviewed');assert.equal(result.mandatory.length,1);assert.equal(result.duplicates.length,1);
});

test('does not dispatch outside Advanced or for a digest-invalid record',async()=>{
  let calls=0;const reviewers={requirements:async()=>{calls++;return[];},quality:async()=>{calls++;return[];}};
  assert.equal((await runReviewTrial({mode:'standard',trusted:true,record:record(),reviewers})).state,'not-applicable');
  const bad=record();bad.digest='not-intact';
  assert.equal((await runReviewTrial({mode:'advanced',trusted:true,record:bad,reviewers})).state,'rejected');
  assert.equal(calls,0);
});

test('contradictions, missing evidence, cross-candidate, and scope are owner decisions',async()=>{
  const quality=async()=>[
    {...finding,kind:'out-of-scope'},
    {...finding,evidenceDigest:'missing'},
    {...finding,candidateDigest:'candidate-b'},
    {...finding,path:'other.mjs'},
  ];
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{requirements:async()=>[finding],quality}});
  assert.equal(result.conflicts.length,1);assert.equal(result.outOfScope.length,1);
  assert.equal(result.ownerDecisions.length,3);
  assert.equal(result.mandatory.length,0);
});

test('failed reviewer stays pending and does not authorize delivery',async()=>{
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{requirements:async()=>[finding],quality:async()=>{throw Error('local failure');}}});
  assert.deepEqual(result.pending,['quality']);assert.equal(result.authorizeDelivery,false);
});

test('reviewers receive a frozen copy and never mutate the acceptance input',async()=>{
  const input=record(),before=structuredClone(input);
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:input,reviewers:{
    requirements:async snapshot=>{assert.throws(()=>{snapshot.rows[0].id='changed';},TypeError);return [finding];},
    quality:async()=>[],
  }});
  assert.equal(result.state,'reviewed');assert.deepEqual(input,before);
});

test('B01-like JSON failure is a mandatory correction without leaking logs',async()=>{
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{
    requirements:async()=>[{...finding,code:'b01-json-value'}],quality:async()=>[],
  }});
  assert.deepEqual(result.mandatory.map(x=>x.code),['b01-json-value']);
  assert.equal(JSON.stringify(result).includes('stdout'),false);
});

test('one reviewer throwing synchronously cannot skip the other reviewer',async()=>{
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{
    requirements(){throw Error('unexpected failure');},quality:()=>[finding]
  }});
  assert.deepEqual(result.pending,['requirements']);
  assert.equal(result.state,'pending');
  assert.equal(result.mandatory.length,1);
  assert.equal(result.authorizeDelivery,false);
});

test('explicit scope and unresolved issues remain visible even with only one report',async()=>{
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:record(),reviewers:{
    requirements:()=>[{...finding,kind:'out-of-scope'}],
    quality:()=>[{...finding,code:'other',kind:'conflict'}]
  }});
  assert.equal(result.outOfScope.length,1);
  assert.equal(result.ownerDecisions.length,1);
  assert.equal(result.state,'pending');
});

test('a review cannot reveal an unlisted field or use a concurrently substituted record',async()=>{
  const input=record();
  input.rows[0].privateLog='PRIVATE_RUNNER_PAYLOAD';
  const {digest,...body}=input;
  input.digest=canonicalDigest(body);
  let leaked=false;
  const result=await runReviewTrial({mode:'advanced',trusted:true,record:input,reviewers:{
    requirements(snapshot){
      leaked=JSON.stringify(snapshot).includes('PRIVATE_RUNNER_PAYLOAD');
      input.changes[0].path='other.mjs';
      return [finding];
    },quality:()=>[]
  }});
  assert.equal(leaked,false);
  assert.equal(result.mandatory.length,1);
});
