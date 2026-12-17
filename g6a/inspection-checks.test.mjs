import test from 'node:test';
import assert from 'node:assert/strict';
import {browserCheckByParser,directoryCheck} from './browser-checks.mjs';
import {inspectionById,inspectionByParser,runTimeMutationCheck} from './inspection-checks.mjs';
import {compileProfile} from './runner-profile.mjs';
import {judgeResult} from './runner-result.mjs';
import {nodeFixtureProfile} from './runner-profiles-fixture.mjs';

const settled=(exitCode=0)=>({state:exitCode===0?'normal-exit':'nonzero-exit',exitCode});
const report=checks=>Buffer.from(JSON.stringify({version:1,checks})+'\n');
const valid=()=>report(runTimeMutationCheck.steps.map(id=>({id,pass:true})));

test('run-time mutation inspection is host-registered with the exact fifteen cases',()=>{
  assert.equal(inspectionById(runTimeMutationCheck.id),runTimeMutationCheck);
  assert.equal(inspectionByParser(runTimeMutationCheck.parser),runTimeMutationCheck);
  assert.equal(browserCheckByParser(runTimeMutationCheck.parser),undefined);
  assert.equal(inspectionById(directoryCheck.id),directoryCheck);
  assert.equal(inspectionByParser(directoryCheck.parser),directoryCheck);
  assert.deepEqual(runTimeMutationCheck.steps,[
    'valid','valid-with-fallback','zero','negative','fraction','numeric-string','empty-string','null','omitted','nan','infinite','above-range','default-label','custom-label','empty-label'
  ]);
  assert.equal(runTimeMutationCheck.steps.length,15);
  assert.ok(runTimeMutationCheck.steps.every(id=>typeof runTimeMutationCheck.labels[id]==='string'&&runTimeMutationCheck.labels[id].length>0));
  assert.equal(Object.isFrozen(runTimeMutationCheck),true);
});

test('only the mutation inspection parser is admitted for the test phase with all fifteen cases',()=>{
  const profile=structuredClone(nodeFixtureProfile);
  profile.commands.test.parser=runTimeMutationCheck.parser;
  profile.commands.test.minTests=15;
  assert.equal(compileProfile(profile).profile.commands.test.parser,runTimeMutationCheck.parser);
  profile.commands.test.minTests=14;
  assert.throws(()=>compileProfile(profile),{code:'invalid-parser'});
  profile.commands.test.minTests=15;
  profile.commands.build={...profile.commands.build,parser:runTimeMutationCheck.parser,minTests:15};
  assert.throws(()=>compileProfile(profile),{code:'invalid-parser'});
});

test('mutation reports require exact canonical JSON, ordered ids, status, and no partial score',()=>{
  const parser=runTimeMutationCheck.parser, minTests=15;
  assert.deepEqual(judgeResult({execution:settled(),parser,minTests,stdout:valid()}),{
    pass:true,reason:'pass',counts:runTimeMutationCheck.counts([])
  });
  assert.deepEqual(judgeResult({execution:settled(1),parser,minTests,
    stdout:Buffer.from(JSON.stringify({version:1,invalid:true})+'\n')}),{
    pass:false,reason:'nonzero-exit',counts:null
  });
  for(const stdout of [
    report(runTimeMutationCheck.steps.slice(0,-1).map(id=>({id,pass:true}))),
    report([...runTimeMutationCheck.steps].reverse().map(id=>({id,pass:true}))),
    Buffer.from(JSON.stringify({checks:runTimeMutationCheck.steps.map(id=>({id,pass:true})),version:1})+'\n'),
    Buffer.from(JSON.stringify({version:1,invalid:true})+'\nextra'),
    Buffer.from(JSON.stringify({version:1,invalid:true})+'\n')
  ]) {
    assert.deepEqual(judgeResult({execution:settled(),parser,minTests,stdout}),{pass:false,reason:'result-unparseable',counts:null});
  }
  assert.equal(judgeResult({execution:settled(),parser,minTests,stdout:valid(),logLimited:true}).reason,'result-unparseable');
  assert.deepEqual(judgeResult({execution:settled(1),parser,minTests,stdout:valid()}),{
    pass:false,reason:'result-unparseable',counts:null
  });
  assert.deepEqual(judgeResult({execution:{state:'timed-out',exitCode:null},parser,minTests,stdout:valid()}),{
    pass:false,reason:'timed-out',counts:null
  });
});

test('existing browser reports retain their parser behavior',()=>{
  const stdout=report(directoryCheck.steps.map(id=>({id,pass:true})));
  assert.equal(judgeResult({execution:settled(),parser:directoryCheck.parser,minTests:directoryCheck.steps.length,stdout}).reason,'pass');
  assert.equal(judgeResult({execution:settled(1),parser:directoryCheck.parser,minTests:directoryCheck.steps.length,stdout}).reason,'result-unparseable');
});
