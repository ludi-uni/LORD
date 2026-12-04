import assert from 'node:assert/strict';

const isPlainObject=value=>value!==null&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype;

function approvedExamples(contract){
  assert.ok(contract&&typeof contract==='object','retained test contract missing');
  const {retainedExamples:examples,verifier}=contract;
  assert.ok(Array.isArray(examples)&&examples.length>0&&examples.length<=24,'retained test examples missing');
  assert.ok(verifier?.profile==='relative-esm-v1'&&typeof verifier.entry==='string'&&typeof verifier.symbol==='string','retained test verifier missing');
  assert.match(verifier.entry,/^src\/[a-z][a-z0-9_-]{0,39}\.mjs$/,'retained test entry invalid');
  assert.match(verifier.symbol,/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/,'retained test symbol invalid');
  for(const [input,expect] of examples){
    assert.equal(typeof input,'string','retained test input invalid');
    assert.ok(isPlainObject(expect),'retained test expectation invalid');
    if(Object.hasOwn(expect,'out'))assert.deepEqual(Object.keys(expect),['out'],'retained test expectation invalid');
    else {
      assert.equal(expect.rejected,true,'retained rejection invalid');
      assert.ok(Object.keys(expect).every(key=>key==='rejected'||key==='messageIncludes'),'retained rejection invalid');
      if(Object.hasOwn(expect,'messageIncludes'))assert.equal(typeof expect.messageIncludes,'string','retained rejection message invalid');
    }
  }
  return examples;
}

// This prefix is data-only and deterministic. It is compared byte-for-byte before
// the candidate's ordinary tests run, then run separately against the candidate source.
export function retainedExamplePrefix(contract){
  const examples=approvedExamples(contract),entry=contract.verifier.entry.slice('src/'.length),symbol=contract.verifier.symbol;
  const data=JSON.stringify(examples);
  assert.equal(typeof data,'string','retained test examples must be JSON data');
  assert.deepEqual(JSON.parse(data),examples,'retained test examples must be JSON data');
  return `import __lordRetainedTest from 'node:test';
import __lordRetainedAssert from 'node:assert/strict';
const __lordRetainedJSONParse=JSON.parse.bind(JSON);
const __lordRetainedHasOwn=Object.hasOwn;
const __lordRetainedEqual=__lordRetainedAssert.equal.bind(__lordRetainedAssert);
const __lordRetainedDeepEqual=__lordRetainedAssert.deepEqual.bind(__lordRetainedAssert);
const __lordRetainedThrows=__lordRetainedAssert.throws.bind(__lordRetainedAssert);
const __lordRetainedExamples=__lordRetainedJSONParse(${JSON.stringify(data)});
for(const [__lordRetainedIndex,[__lordRetainedInput,__lordRetainedExpect]] of __lordRetainedExamples.entries()){
  __lordRetainedTest('approved retained example '+(__lordRetainedIndex+1)+' input='+JSON.stringify(__lordRetainedInput),async()=>{
    const {${symbol}:__lordRetainedSubject}=await import('../src/${entry}');
    __lordRetainedEqual(typeof __lordRetainedSubject,'function');
    if(__lordRetainedHasOwn(__lordRetainedExpect,'out'))__lordRetainedDeepEqual(__lordRetainedSubject(__lordRetainedInput),__lordRetainedExpect.out);
    else __lordRetainedThrows(()=>__lordRetainedSubject(__lordRetainedInput),error=>!__lordRetainedHasOwn(__lordRetainedExpect,'messageIncludes')||(typeof error?.message==='string'&&error.message.includes(__lordRetainedExpect.messageIncludes)));
  });
}
`;
}
