import test from 'node:test';
import assert from 'node:assert/strict';
import {browserCheckByParser,directoryCheck} from './browser-checks.mjs';
import {inspectionById,inspectionByParser,qualityParser,qualityReport,runTimeMutationCheck} from './inspection-checks.mjs';
import {compileProfile} from './runner-profile.mjs';
import {judgeResult} from './runner-result.mjs';
import {nodeFixtureProfile} from './runner-profiles-fixture.mjs';

const settled=(exitCode=0)=>({state:exitCode===0?'normal-exit':'nonzero-exit',exitCode});
const report=checks=>Buffer.from(JSON.stringify({version:1,checks})+'\n');
const invalid=reason=>Buffer.from(JSON.stringify({version:1,invalid:reason})+'\n');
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

test('test-quality parser binds an owner-selected ordered group only to its test command',()=>{
  const steps=['valid','zero','empty-label'];
  const profile=structuredClone(nodeFixtureProfile);
  profile.commands.test={...profile.commands.test,parser:qualityParser,minTests:steps.length,inspectionSteps:steps};
  const compiled=compileProfile(profile).profile;
  assert.deepEqual(compiled.commands.test.inspectionSteps,steps);
  assert.deepEqual(qualityReport(steps)?.steps,steps);

  for(const [mutation,code] of [
    [p=>delete p.commands.test.inspectionSteps,'invalid-profile-fields'],
    [p=>p.commands.test.inspectionSteps=['valid','valid'],'invalid-parser'],
    [p=>p.commands.test.inspectionSteps=['valid','constructor'],'invalid-parser'],
    [p=>p.commands.test.minTests=2,'invalid-parser'],
    [p=>p.commands.test.extra=true,'invalid-profile-fields'],
    [p=>p.commands.build.inspectionSteps=['valid'],'invalid-profile-fields'],
    [p=>p.commands.acceptance={...p.commands.test},'invalid-parser']
  ]) {
    const damaged=structuredClone(profile); mutation(damaged);
    assert.throws(()=>compileProfile(damaged),{code});
  }
  const legacy=structuredClone(nodeFixtureProfile);
  legacy.commands.test.inspectionSteps=['valid'];
  assert.throws(()=>compileProfile(legacy),{code:'invalid-profile-fields'});
});

test('test-quality reports use only their bound definition without global registration state',()=>{
  const first=['valid','zero'], second=['negative','empty-label'];
  const firstReport=qualityReport(first), secondReport=qualityReport(second);
  assert.ok(firstReport&&secondReport);
  assert.notEqual(firstReport,secondReport);
  assert.equal(qualityReport(['constructor']),undefined);
  assert.equal(qualityReport([]),undefined);

  const pass=steps=>judgeResult({execution:settled(),parser:qualityParser,minTests:steps.length,
    inspectionSteps:steps,stdout:report(steps.map(id=>({id,pass:true})))});
  assert.equal(pass(first).reason,'pass');
  assert.equal(pass(second).reason,'pass');
  for(const [steps,stdout] of [
    [first,report(second.map(id=>({id,pass:true})) )],
    [first,report([...first].reverse().map(id=>({id,pass:true})) )],
    [first,report(first.map(id=>({id,pass:true})).slice(0,-1))],
    [first,report(first.map(id=>({id,pass:true})).concat({id:'unknown',pass:true}))],
    [['constructor'],report([{id:'constructor',pass:true}])],
    [undefined,report(first.map(id=>({id,pass:true})))]
  ]) {
    assert.deepEqual(judgeResult({execution:settled(),parser:qualityParser,minTests:2,inspectionSteps:steps,stdout}),{
      pass:false,reason:'result-unparseable',counts:null
    });
  }
  assert.deepEqual(judgeResult({execution:settled(),parser:qualityParser,minTests:1,
    inspectionSteps:first,stdout:report(first.map(id=>({id,pass:true})))}),{
    pass:false,reason:'result-unparseable',counts:null
  });
});

test('test-quality parser preserves strict typed invalid status checks',()=>{
  const steps=['valid','zero'];
  for(const reason of ['tests-invalid','candidate-failed','baseline-failed','mutation-invalid','inspection-error']) {
    assert.deepEqual(judgeResult({execution:settled(1),parser:qualityParser,minTests:steps.length,
      inspectionSteps:steps,stdout:invalid(reason)}),{pass:false,reason,counts:null});
  }
  assert.deepEqual(judgeResult({execution:settled(),parser:qualityParser,minTests:steps.length,
    inspectionSteps:steps,stdout:invalid('tests-invalid')}),{pass:false,reason:'result-unparseable',counts:null});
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

test('mutation preflight invalid reports have exact typed reasons and no counts',()=>{
  const parser=runTimeMutationCheck.parser, minTests=15;
  for(const reason of ['tests-invalid','candidate-failed','baseline-failed','mutation-invalid','inspection-error']) {
    assert.deepEqual(judgeResult({execution:settled(1),parser,minTests,stdout:invalid(reason)}),{
      pass:false,reason,counts:null
    });
  }
});

test('typed mutation invalid reports reject malformed, spoofed, and mismatched output',()=>{
  const parser=runTimeMutationCheck.parser, minTests=15;
  for(const [execution,check,stdout] of [
    [settled(),runTimeMutationCheck,invalid('tests-invalid')],
    [{state:'normal-exit',exitCode:1},runTimeMutationCheck,invalid('candidate-failed')],
    [settled(1),runTimeMutationCheck,Buffer.from('{"invalid":"baseline-failed","version":1}\n')],
    [settled(1),runTimeMutationCheck,invalid('unknown')],
    [settled(1),runTimeMutationCheck,Buffer.from('{"version":1,"invalid":"mutation-invalid"}\nextra')],
    [settled(1),directoryCheck,invalid('tests-invalid')]
  ]) {
    assert.deepEqual(judgeResult({execution,parser:check.parser,minTests:check.steps.length,stdout}),{
      pass:false,reason:'result-unparseable',counts:null
    });
  }
});

test('existing browser reports retain their parser behavior',()=>{
  const stdout=report(directoryCheck.steps.map(id=>({id,pass:true})));
  assert.equal(judgeResult({execution:settled(),parser:directoryCheck.parser,minTests:directoryCheck.steps.length,stdout}).reason,'pass');
  assert.equal(judgeResult({execution:settled(1),parser:directoryCheck.parser,minTests:directoryCheck.steps.length,stdout}).reason,'result-unparseable');
});
