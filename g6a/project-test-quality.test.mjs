import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {inspectionById,qualityParser,qualityReport} from './inspection-checks.mjs';
import {indexGoalAcceptances,loadOrchestrationFactory} from './orchestration-connections.mjs';
import {openBenchmarkDesk} from './fixtures/p0-desk.mjs';
import {projectFolders} from './project-folders.mjs';
import {projectOrchestration} from './project-orchestration.mjs';
import {createTreeStore,manifest,sha256} from './tree-store-v2.mjs';
import {projectTestQualityAcceptance} from './project-test-quality.mjs';
import {acceptanceReview,repeatedQualityFailure} from './goal-acceptance.mjs';
import {goalOutcome} from './request-ui/goal-outcome.mjs';

test('quality reports are limited to the pinned ordered condition IDs of one group',()=>{
  const steps=['missing','M03'];
  const a=qualityReport(steps);
  steps[0]='swapped';
  assert.equal(a.parser,qualityParser);
  assert.deepEqual(a.steps,['missing','M03']);
  assert.deepEqual(a.failures(['other','M03','missing','other']),a.steps);
  for(const invalid of [[],['a','a'],['1'],['bad key'],[null],['constructor'],['__proto__'],Array(65).fill(0).map((_,i)=>'c'+i)])
    assert.equal(qualityReport(invalid),undefined);
  assert.equal(inspectionById('missing'),undefined);
});

const testFile='test/cases.test.mjs',moduleFile='src/discount.mjs';
const original={
  [testFile]:"import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {rate} from '../src/discount.mjs';\ntest('existing',()=>assert.equal(rate,2));\n",
  [moduleFile]:'export const rate=2;\n'
};
const io=tree=>({read:path=>({path,content:tree[path],digest:sha256(tree[path])})});
const target={name:'price',parameters:['number','limit'],setup:'if(limit===undefined)limit=4;',
  body:'return Math.min(number*rate,limit);',
  helpers:'export function total(n){return price(n)+1;}'};
const cases=[
  {id:'bounds',description:'価格の上限を検査する',testFile,moduleFile,target,
    conditions:[{id:'zero',label:'数量ゼロ',when:'number===0'},{id:'limit',label:'上限超過',when:'number*rate>limit'}],
    calibration:{positive:'assert.equal(fn(0),0);assert.equal(fn(3),4);',missed:'assert.equal(fn(0),0);',
      missedIds:['limit'],probeArgs:[0],helpers:'assert.equal(subject.total(0),1);'}},
  {id:'pairs',description:'数量と指定上限の組み合わせを検査する',testFile,moduleFile,target,
    conditions:[{id:'zero',label:'上限ゼロ',when:'limit===0'},{id:'given',label:'指定値で一致',when:'number>0&&number*rate===limit&&arguments[1]!==undefined'}],
    calibration:{positive:'assert.equal(fn(1,0),0);assert.equal(fn(1,2),2);',missed:'assert.equal(fn(1,2),2);',
      missedIds:['zero'],probeArgs:[1,0],helpers:'assert.equal(subject.total(0),1);'}}
];
function fixture(t,source=original){
  const root=fs.mkdtempSync(join(tmpdir(),'lord-declared-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const ownerRoot=join(root,'objects'),workspaceRoot=join(root,'checks');
  fs.mkdirSync(ownerRoot);fs.mkdirSync(workspaceRoot);
  const store=createTreeStore({ownerRoot,workspaceRoot,profile:{maxFiles:12,maxEntries:32,maxBytes:4194304,maxFileBytes:1048576}});
  const baseline=manifest(Object.entries(source).map(([path,s])=>({path,mode:'100644',size:Buffer.byteLength(s),sha256:store.put(Buffer.from(s))})),store.limits);
  const options={projectId:'store',folderBinding:'shop',task:'合計額を表示する',baseline,store};
  const spec={projectId:options.projectId,folder:{bindingId:options.folderBinding},task:options.task,goalMode:true,
    stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'}};
  const register=(inspections=cases,other={})=>projectTestQualityAcceptance({...options,inspections,...other});
  const prepare=(policy,s=spec)=>({...s,acceptance:policy.prepare(s,io(source))});
  return {options,register,prepare,spec};
}

const earlyOptions={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-batch-split-v1',
  finalReadPolicy:'all-after-write-v1',expectationCheck:'reference-v1'};

test('expectation precheck is approved separately and keeps the independent inspection plan',t=>{
  const {register,prepare}=fixture(t);
  const old=register(cases,{...earlyOptions,expectationCheck:undefined});
  const current=register(cases,earlyOptions);
  const before=prepare(old),after=prepare(current);
  assert.equal(before.acceptance.expectationCheck,undefined);
  assert.equal(after.acceptance.expectationCheck,'reference-v1');
  assert.match(after.acceptance.expectationDigest,/^[a-f0-9]{64}$/);
  assert.equal(before.acceptance.planDigest,after.acceptance.planDigest);
  assert.deepEqual(before.acceptance.checks,after.acceptance.checks);
  assert.throws(()=>current.begin(before));
  assert.throws(()=>old.begin(after));
  assert.doesNotThrow(()=>current.begin(after));
  assert.throws(()=>current.begin({...after,acceptance:{...after.acceptance,expectationDigest:'0'.repeat(64)}}));
  assert.throws(()=>register(cases,{...earlyOptions,expectationCheck:'user-supplied'}));
  assert.throws(()=>register(cases,{...earlyOptions,finalReadPolicy:undefined}));
  const conflicting=structuredClone(cases);
  conflicting[1].target={...conflicting[1].target,body:'return 3;'};
  assert.throws(()=>register(conflicting,earlyOptions));
  assert.doesNotMatch(JSON.stringify(after),/Math\.min|number\*rate|MUTATED|\/cache\//);
});

test('registered quality goals bind final readback to the approval without changing the inspection plan',t=>{
  const {register,prepare}=fixture(t);
  const reading={promptStyle:'scoped-v1',editMode:'diff-v1',contextMode:'windowed-batch-v1'};
  const original=prepare(register(cases,reading));
  const gated=register(cases,{...reading,finalReadPolicy:'all-after-write-v1'});
  const updated=prepare(gated);
  assert.equal(original.acceptance.finalReadPolicy,undefined);
  assert.equal(updated.acceptance.finalReadPolicy,'all-after-write-v1');
  assert.equal(original.acceptance.planDigest,updated.acceptance.planDigest);
  assert.throws(()=>gated.begin(original));
  assert.doesNotThrow(()=>gated.begin(updated));
});

test('two quality groups bind their private definitions and controls without publishing code',t=>{
  const {register,prepare,spec}=fixture(t);
  const copy=structuredClone(cases),policy=register(copy),approved=prepare(policy);
  assert.deepEqual(approved.acceptance.checks.map(c=>c.id),['bounds','pairs']);
  assert.deepEqual(approved.acceptance.qualityGroups[0].target,{moduleFile,testFile,name:'price',parameters:['number','limit']});
  assert.deepEqual(policy.inspectionTypes(approved),[qualityParser,qualityParser]);
  assert.equal(approved.acceptance.calibrationRequired,true);
  assert.doesNotMatch(JSON.stringify(approved),/assert\.equal|Math\.min|number\*rate|MUTATED|probeArgs|\.mjs['"]\s*;|\/cache\//);
  copy[0].conditions[0].label='別の条件';
  assert.deepEqual(prepare(policy),approved);
  for(const change of [defs=>defs.reverse(),defs=>defs[0].conditions.reverse(),defs=>defs[1].conditions[0].label='新規',
    defs=>defs[0].conditions[0].when='number===7',defs=>defs[0].calibration.positive+=' ',defs=>defs[1].target.body+=' ']){
    const diff=structuredClone(cases);change(diff);const updated=register(diff);
    assert.notEqual(prepare(updated).acceptance.planDigest,approved.acceptance.planDigest);
    assert.throws(()=>updated.begin(approved));
  }
  assert.throws(()=>prepare(policy,{...spec,task:'別の依頼'}));
  assert.throws(()=>prepare(policy,{...spec,projectId:'other'}));
  assert.throws(()=>prepare(policy,{...spec,folder:{bindingId:'other'}}));
  assert.equal(inspectionById('bounds'),undefined);
});

test('reject duplicate registrations, broken controls, unknown fields and paths outside the baseline',t=>{
  const {register}=fixture(t);
  assert.throws(()=>register([]));
  for(const change of [a=>a[1].id='bounds',a=>a[0].id='project-directory-browser',
    a=>a[0].id='run-time-test-quality',a=>a[0].conditions[0].id='limit',a=>a[0].conditions=[],
    a=>a[0].testFile='../cases.test.mjs',a=>a[0].testFile=moduleFile,a=>a[0].moduleFile='missing.mjs',
    a=>a[0].calibration.missedIds=['unknown'],a=>a[0].calibration.positive='',
    a=>a[0].command=['node','--eval','bad'],a=>a[0].target.parameters=['x','x'],
    a=>a[0].conditions[0].label='x\ny',a=>a[0].conditions[0].when='',a=>a[0].target.name='x(){}',
    a=>delete a[0].calibration.helpers,a=>a[0].target.before='not in baseline']){
    const invalid=structuredClone(cases);change(invalid);assert.throws(()=>register(invalid),String(change));
  }
});

test('resolve a policy by project and exact task, including approval after a registry change',async t=>{
  const {register,options}=fixture(t);
  const root=fs.mkdtempSync(join(tmpdir(),'lord-registered-'));
  const adapter={id:'fixture',kind:'cli',label:'Test',destination:'offline',billing:'none',version:'1',
    models:['mock'],available:()=>true,invoke:()=>assert.fail('unexpected call')};
  const f=openBenchmarkDesk({root,id:'B01',adapter,model:'mock',git:false});
  t.after(()=>{f.c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  for(const [name,s] of Object.entries(original)){
    fs.mkdirSync(dirname(join(f.dir,name)),{recursive:true});
    fs.writeFileSync(join(f.dir,name),s);
  }
  const args={projectId:f.project.id,task:options.task,folderBinding:f.binding};
  const first=register([cases[0]],args),second=register([cases[1]],{...args,task:'別の依頼'});
  const other=register([cases[1]],{...args,projectId:'elsewhere'});
  const service=policies=>projectOrchestration(f.c,new Map([[adapter.id,adapter]]),projectFolders(root),
    undefined,undefined,indexGoalAcceptances(policies));
  assert.throws(()=>service([first,first]));
  assert.throws(()=>service([first,{...second,task:undefined}]));
  const s=service([second,other,first]);
  const draft=task=>s.view(s.prepare(f.project.id,{...f.body,task}).id);
  const a=draft(options.task),b=draft('別の依頼');
  assert.deepEqual(a.acceptance.checks.map(r=>r.id),['bounds']);
  assert.deepEqual(b.acceptance.checks.map(r=>r.id),['pairs']);
  assert.throws(()=>draft('未登録の依頼'));
  assert.throws(()=>s.prepare(f.project.id,{...f.body,task:options.task,inspections:cases}));
  const changed=structuredClone(cases[0]);changed.calibration.positive+=' ';
  await assert.rejects(service([register([changed],args),second]).approve(a.id,{digest:a.digest}),/検収方法が変わり/);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  assert.equal(f.c.inbox().length,0);
});

test('registration binds plan and calibration to project, folder and task',t=>{
  const {register,prepare,spec}=fixture(t);
  const plan=prepare(register()).acceptance.planDigest;
  for(const changed of [{projectId:'new-project'},{folderBinding:'new-folder'},{task:'new task'}]){
    const settings={projectId:spec.projectId,folderBinding:spec.folder.bindingId,task:spec.task,...changed};
    const approval=prepare(register(cases,settings),{...spec,projectId:settings.projectId,task:settings.task,folder:{bindingId:settings.folderBinding}});
    assert.notEqual(approval.acceptance.planDigest,plan);
  }
});

test('repeat detection accounts for every quality group even when the first miss is unchanged',()=>{
  const rec=(iteration,missing)=>({planDigest:'x',approval:'a',category:'implementation',iteration,
    rows:[{id:'a',pass:false,issue:'missed-faults',failedChecks:['same']},
      {id:'b',pass:false,issue:'missed-faults',failedChecks:missing}]});
  assert.equal(repeatedQualityFailure(rec(1,['one','two']),rec(2,['one'])),false);
  assert.equal(repeatedQualityFailure(rec(1,['one']),rec(2,['one'])),true);
});

function simulatedChecks(overrides={}){
  const seen=[];
  return {seen,backend:{async run({profile}){
    const id=profile.id,role=seen.length%6;
    const missed=id==='bounds'?'limit':'zero';
    const result=overrides[seen.length]??['pass',missed,'candidate-failed','tests-invalid','tests-invalid','mutation-invalid'][role];
    seen.push(id);
    const steps=profile.commands.test.inspectionSteps;
    const report=result==='pass'||steps.includes(result)
      ?{version:1,checks:steps.map(key=>({id:key,pass:key!==result}))}:{version:1,invalid:result};
    const ok=result==='pass',lost=result==='unknown';
    return {status:ok?'normal-exit':'nonzero-exit',exitCode:ok?0:1,output:{stdout:Buffer.from(JSON.stringify(report)+'\n'),stderr:Buffer.alloc(0)},
      stop:{localClosed:!lost,external:lost?'unknown':'settled'},events:[],container:{released:!lost},nonce:'fixture',maxArtifactBytes:0};
  }}};
}
for(const [step,problem,category,group] of [[0,'tests-invalid','acceptance-plan','bounds'],[7,'pass','acceptance-plan','pairs'],[6,'unknown','unknown','pairs']])
  test('preflight never authorizes partial success at control '+step,async t=>{
    const {register,prepare}=fixture(t);
    const {seen,backend}=simulatedChecks({[step]:problem});
    const policy=register(cases,{backend}),spec=prepare(policy);
    const args={spec,approval:'local-a',attempt:'first',deadline:Date.now()+60000,isActive:()=>true};
    const receipt=await policy.calibrate(args);
    assert.equal(receipt.pass,false);
    assert.equal(receipt.failedCheck,group);
    assert.equal(receipt.category,category);
    assert.equal(seen.length,step+1);
    assert.equal(seen.at(-1),group);
    await assert.rejects(policy.verify({...args,files:io(submitted()),calibration:receipt}),/校正/);
    assert.equal(seen.length,step+1);
  });

for(const fault of ['ignored','malformed','changed','revoked','unknown']){
  test('worker expectation feedback preserves readback and authority: '+fault,async t=>{
    const {register,options}=fixture(t),sim=simulatedChecks();
    const root=fs.mkdtempSync(join(tmpdir(),'lord-reference-'));
    const replies=[],prompts=[];
    const adapter={id:'fixture',kind:'sdk',label:'Test',destination:'offline',billing:'none',version:'1',
      models:['mock'],available:()=>true,async invoke(prompt){
        prompts.push(prompt);assert(replies.length);
        const reply=replies.shift();
        return typeof reply==='string'?reply:JSON.stringify(reply);
      }};
    const f=openBenchmarkDesk({root,id:'B01',adapter,model:'mock',git:false});
    t.after(()=>{f.c.db.close();fs.rmSync(root,{recursive:true,force:true});});
    for(const [name,src]of Object.entries(original)){
      fs.mkdirSync(dirname(join(f.dir,name)),{recursive:true});fs.writeFileSync(join(f.dir,name),src);
    }
    let probes=0;
    const backend={async run(job){
      if(job.profile.commands.test)return sim.backend.run(job);
      probes++;
      assert.deepEqual(job.profile.prepare.requiredPaths,[testFile]);
      assert(!fs.existsSync(join(job.source,moduleFile)));
      assert(!fs.readFileSync(join(job.cache,'quality.json'),'utf8').includes('MUTATED'));
      if(fault==='changed')fs.appendFileSync(join(f.dir,testFile),'// external');
      if(fault==='revoked')service.revoke(id,{digest:draft.digest});
      const line=6,unknown=fault==='unknown';
      const status={version:1,status:'mismatch',line,...(fault==='malformed'?{private:'never disclose'}:{})};
      return {status:'normal-exit',exitCode:0,output:{stdout:Buffer.from(JSON.stringify(status)+'\n'),stderr:Buffer.alloc(0)},
        stop:{localClosed:!unknown,external:unknown?'unknown':'settled'},events:[],container:{released:!unknown},nonce:'fixture',maxArtifactBytes:0};
    }};
    const policy=register([cases[0]],{...earlyOptions,projectId:f.project.id,folderBinding:f.binding,backend});
    const service=projectOrchestration(f.c,new Map([[adapter.id,adapter]]),projectFolders(root),undefined,undefined,new Map([[f.project.id,policy]]));
    const {id}=service.prepare(f.project.id,{...f.body,task:options.task}),draft=service.view(id);
    assert.throws(()=>service.prepare(f.project.id,{...f.body,task:options.task,expectationCheck:'reference-v1'}));
    assert.equal(draft.acceptance.expectationCheck,'reference-v1');
    assert(draft.stages.every(s=>s.permission.shares.some(desc=>desc.includes('不一致の区分'))===(s.role==='worker')));
    replies.push({action:'goal-plan',criteria:draft.acceptance.checks.map(c=>({...c,evidence:'read',requiredOperations:['read']})),
      capabilities:['read','write'],ownerDecision:{needed:false}},'テストを追加してください。',
      {action:'write',path:testFile,before:sha256(original[testFile]),edits:[{append:"\ntest('example',()=>assert.equal(rate,3));\n"}]},
      {action:'done',output:'complete'});
    await service.approve(id,{digest:draft.digest});
    let run;
    const until=Date.now()+60000;
    do{await new Promise(resolve=>setTimeout(resolve,50));run=service.view(id);}
    while(run.state==='running'&&Date.now()<until);
    assert.equal(run.state,'held',run.reason);
    assert.equal(probes,1);
    assert.equal(f.c.inbox().length,0);
    const worker=f.c.q("select state,proof from attempts where p='worker'");
    const proof=JSON.parse(worker.proof);
    assert.equal(proof.fileOperations.at(-1).action,'updated');
    assert.equal(f.c.q("select count(*) n from attempts where p='reviewer'").n,0);
    assert(prompts.every(s=>!s.includes('never disclose')&&!s.includes('MUTATED')&&!s.includes('/cache/')));
    const advised=['ignored','malformed'].includes(fault);
    assert.equal(prompts.length,advised?4:3);
    if(advised){
      assert.equal(proof.workspaceStageStop,'final-read-incomplete');
      assert.deepEqual(proof.workerReadback.missing,draft.acceptance.paths);
      assert.equal(prompts.at(-1).includes('LORD_TEST_FEEDBACK='),fault==='ignored');
      assert.equal(proof.testExpectations[0].status,fault==='ignored'?'mismatch':'unconfirmed');
    }
    assert.equal(worker.state==='unknown',fault==='unknown');
    assert.equal(service.parallelStatus().used,fault==='unknown'?1:0);
  });
}

const docker={skip:process.env.LORD_RUNNER_DOCKER_TEST!=='1',timeout:240000};

const referencePrice='export function price(items,limit){return Math.min(limit,items.reduce((n,x)=>n+x.value,0))}';
const contract={
  id:'total-price',description:'合計と上限を検査し、入力や外部状態を変更せず出力しない。',
  moduleFile,exportName:'price',cases:[
    {args:[[],0],expected:0},
    {args:[[{value:1},{value:3}],2.5],expected:2.5},
    {args:[[{value:1},{value:2}],100],expected:3},
    {args:[[{value:7,note:'private-marker'}],6],expected:6}
  ]
};

test('function checks bind private examples and calibration to the approved task',t=>{
  const {register,prepare}=fixture(t,{...original,[moduleFile]:referencePrice});
  const host=register([],{functionChecks:[contract]}),{acceptance}=prepare(host);
  assert.equal(acceptance.calibrationRequired,true);
  assert.deepEqual(acceptance.functionChecks,[{id:contract.id,moduleFile,exportName:'price',count:4}]);
  assert.deepEqual(acceptance.checks,[{id:contract.id,description:contract.description}]);
  assert.equal(acceptance.qualityGroups,undefined);
  assert.doesNotMatch(JSON.stringify(acceptance),/private-marker|expected|reduce/);
  for(const change of [c=>c.cases[1].expected=2,c=>c.cases[3].args[0][0].note='new',c=>c.exportName='other',
    c=>c.reference=referencePrice+'\n']){
    const next=structuredClone(contract);change(next);
    const updated=register([],{functionChecks:[next]});
    assert.notEqual(prepare(updated).acceptance.planDigest,acceptance.planDigest);
    assert.throws(()=>updated.begin({...prepare(host)}));
  }
  const combined=register(cases,{functionChecks:[contract]});
  assert.equal(prepare(combined).acceptance.checks.length,3);
  assert.equal(prepare(register()).acceptance.functionChecks,undefined);
});

test('function checks reject invalid paths, lossy values, duplicate IDs and empty examples',t=>{
  const {register}=fixture(t);
  const add=(...functionChecks)=>register([],{functionChecks});
  const circular={};circular.value=circular;
  for(const patch of [{id:'constructor!'},{exportName:'x()'},{moduleFile:'other.mjs'},{moduleFile:'../fail.mjs'},
    {description:''},{cases:[]},{cases:[{args:[]}]},{cases:[{args:[],expected:1,leak:1}]},
    {cases:[{args:new Array(1),expected:true}]},{reference:''},{unexpected:true},
    ...[NaN,Infinity,undefined,-0,1n,new Date(),circular,()=>0].map(value=>({cases:[{args:[value],expected:0}]}))]){
    assert.throws(()=>add({...contract,...patch}));
  }
  assert.throws(()=>add(contract,contract));
  assert.throws(()=>register(cases,{functionChecks:[{...contract,id:'bounds'}]}));
  assert.throws(()=>register([],{functionChecks:[contract],testDesign:'argument-roles-v1',promptStyle:'scoped-v1'}));
  assert.throws(()=>register([],{...earlyOptions,functionChecks:[contract]}));
});

test('function checks calibrate scalar-only references and stop on a wrong expected value',docker,async t=>{
  const {register,prepare,options}=fixture(t);
  const scalar={...contract,reference:'export const price=(n=0)=>Math.min(1000,Math.max(1,n));',
    cases:[{args:[],expected:1},{args:[0.5],expected:1},{args:[1.25],expected:1.25},{args:[1000.125],expected:1000}]};
  const host=register([],{functionChecks:[scalar]});
  const timing={spec:prepare(host),approval:'approved',attempt:'plan',deadline:Date.now()+120000,isActive:()=>true};
  const cal=await host.calibrate(timing);
  assert.equal(cal.pass,true);
  assert.deepEqual(JSON.parse(options.store.get(cal.ref)).rows[0].samples.map(s=>s.role),
    ['positive','result','output','state','exception']);
  const wrong=structuredClone(scalar);wrong.cases[0].expected=0;
  const invalid=register([],{functionChecks:[wrong]}),spec=prepare(invalid);
  assert.equal(invalid.calibrationIntact(cal,'approved','plan'),false);
  const failed=await invalid.calibrate({...timing,spec});
  assert.equal(failed.pass,false);assert.equal(failed.category,'acceptance-plan');
  assert.equal(JSON.parse(options.store.get(failed.ref)).rows[0].samples.length,1);
  for(const calibration of [cal,failed])await assert.rejects(invalid.verify({...timing,spec,iteration:1,calibration,
    attempt:'probe',files:io({...original,[moduleFile]:scalar.reference})}));
});

test('function checks distinguish side effects and boundary errors without reading candidate assertions',docker,async t=>{
  const {register,prepare,options}=fixture(t,{...original,[moduleFile]:referencePrice});
  const host=register([],{functionChecks:[contract]}),spec=prepare(host);
  const timing={spec,approval:'approved',deadline:Date.now()+180000,isActive:()=>true};
  const calibration=await host.calibrate({...timing,attempt:'plan'});
  const {rows}=JSON.parse(options.store.get(calibration.ref));
  const samples=rows[0].samples;
  assert(calibration.pass,JSON.stringify(samples.map(s=>[s.role,s.status,s.reason,s.runner?.verdict?.reason,s.runner?.verdict?.counts?.failedChecks])));
  assert.deepEqual(samples.map(s=>s.role),['positive','result','input','output','state','exception']);
  assert(host.calibrationIntact(calibration,'approved','plan'));
  const inspect=(code,n,c=calibration)=>host.verify({...timing,iteration:n,attempt:'inspect-'+n,calibration:c,
    files:io({...original,[moduleFile]:code})});
  await assert.rejects(inspect(referencePrice,1,{...calibration,attempt:'tampered'}));
  const variants=[
    ['export const price=(items,limit)=>{let n=0;for(const {value} of items)n+=value;return n>limit?limit:n}',[]],
    [referencePrice.replace('limit,items','Math.floor(limit),items'),['result']],
    [referencePrice.replace('return','items.reverse();return'),['input']],
    [referencePrice.replace('return','if(items[0])items[0].note="x";return'),['input']],
    [referencePrice.replace('return','if(items[0])items[0]={...items[0]};return'),['input']],
    [referencePrice+';console.info("secret-log");',['output']],
    [referencePrice.replace('return','console.error("secret-log");return'),['output']],
    [referencePrice.replace('return','price.last=limit;return'),['state']],
    [referencePrice.replace('return','globalThis.last=limit;return'),['state']],
    [referencePrice.replace('return','price.count=1;items.reverse();console.log("secret-log");return').replace('limit,items','0,items'),
      ['result','input','output','state']]
  ];
  for(const [i,[candidate,failures]] of variants.entries()){
    const r=await inspect(candidate,i+1);
    assert(host.intact(r));
    assert.equal(r.pass,failures.length===0,'case '+i);
    assert.deepEqual(r.rows[0].failedChecks??[],failures);
    const data=host.reviewData(r);
    assert.deepEqual(data.checks,[{id:contract.id,status:r.pass?'passed':'failed',...(r.pass?{}:{failedChecks:failures})}]);
    const logs=JSON.parse(options.store.get(r.ref)).proof.rows[0].samples[0].runner.logs;
    for(const stream of [logs.stdout,logs.stderr])assert.doesNotMatch(Buffer.from(stream.data,'base64').toString(),/private-marker|secret-log/);
    const assumed={criteria:[{id:contract.id,status:'verified'}]};
    const result=acceptanceReview(assumed,r,spec.acceptance).criteria[0];
    assert.equal(result.status,r.pass?'verified':'unmet');
    if(!r.pass){
      assert.doesNotMatch(result.cause,/画面検査|追加テスト|private-marker/);
      const summary=goalOutcome({goalMode:true,state:'held',acceptance:{...spec.acceptance,state:'failed',record:r}});
      assert.match(summary.checks[0].label,/戻り値|入力|出力|状態/);
    }
  }
  const thrown=await inspect('export function price(){throw Error("secret-log")}',20);
  assert.equal(thrown.rows[0].category,'implementation');assert.equal(thrown.rows[0].issue,'candidate-failed');
  const unreported=await inspect('process.exit(0);export function price(){}',21);
  assert.equal(unreported.pass,false);assert.equal(unreported.category,'acceptance-plan');
  assert.equal(unreported.rows[0].failedChecks,undefined);
});

const implementation=original[moduleFile]+`
export function price(n,l=4){return Math.min(n*rate,l);}
export function total(n){return price(n)+1;}
`;
const submitted=(all=false)=>({...original,[moduleFile]:implementation,[testFile]:original[testFile]+`
test('price examples',async t=>{
  const {price,total}=await import('../src/discount.mjs');
  await t.test('totals',()=>assert.equal(total(0),1));
  await t.test('direct',()=>{
    assert.equal(price(0),0);
    assert.equal(price(3),4);
    assert.equal(price(1,2),2);
    ${all?'assert.equal(price(1,0),0);':''}
  });
});
`});

test('reference precheck locates an appended assertion independently of the submitted module',docker,async t=>{
  const {register,prepare}=fixture(t);
  const policy=register(cases,earlyOptions),spec=prepare(policy);
  const args={spec,approval:'approved',deadline:Date.now()+180000,isActive:()=>true};
  const calibration=await policy.calibrate({...args,attempt:'planner'});
  assert(calibration.pass);
  const ok=submitted(true)[testFile],bad=ok.replace('price(3),4','price(3),99');
  const line=bad.split('\n').findIndex(s=>s.includes('price(3),99'))+1;
  let operation=0;
  async function inspect(body,extra={}){
    const files=io({[testFile]:body});
    return policy.precheckTest({...args,calibration,attempt:'worker',operation:++operation,
      path:testFile,digest:sha256(body),files,...extra});
  }
  assert.equal(policy.checksTest(moduleFile),false);
  await assert.rejects(inspect(bad,{approval:'changed'}),/校正/);
  await assert.rejects(inspect(bad,{digest:sha256(ok)}),/検収対象/);
  await assert.rejects(inspect(bad,{calibration:null}),/校正/);
  for(const [body,expected]of [
    [bad,'mismatch'],[ok,'clear'],[ok.replace('assert.equal(price(3),4);','throw Error("private");'),'tests-invalid'],
    [ok.replace("t.test('direct'","t.test.skip('direct'"),'tests-invalid'],
    [ok.slice(1),'tests-invalid'],[original[testFile],'tests-invalid'],[ok+'} syntax mistake','tests-invalid']
  ]){
    const result=await inspect(body);
    assert.equal(result.status,expected);
    assert.equal(result.line,expected==='mismatch'?line:null);
    assert.equal(result.digest,sha256(body));
    assert.doesNotMatch(JSON.stringify(result),/private|price\(|\/cache|MUTATED|ERR_ASSERTION/);
  }
});

test('existing target uses an exact unique baseline fragment only in control copies',docker,async t=>{
  const before='export function price(n){return n;}';
  const base={...original,[moduleFile]:original[moduleFile]+before+'\n'};
  const {register,prepare}=fixture(t,base);
  const definition={...cases[0],target:{...target,before}};
  const ambiguous=fixture(t,{...original,[moduleFile]:original[moduleFile]+'// '+before+'\n'+before+'\n'});
  assert.throws(()=>ambiguous.register([definition]),/quality-target/);
  const policy=register([definition]);
  const spec=prepare(policy);
  const args={spec,approval:'local-price',deadline:Date.now()+120000,isActive:()=>true};
  const calibration=await policy.calibrate({...args,attempt:'planner'});
  assert.equal(calibration.pass,true);
  const result=await policy.verify({...args,calibration,attempt:'review',iteration:1,files:io(submitted(true))});
  assert.ok(result.pass&&policy.intact(result));
  assert.deepEqual(prepare(policy),spec);
});

test('registered groups run separate calibrations and return only missed condition IDs',docker,async t=>{
  const {register,prepare,options}=fixture(t);
  const policy=register(),spec=prepare(policy);
  const timing=()=>({spec,approval:'approved',deadline:Date.now()+150000,isActive:()=>true});
  const calibration=await policy.calibrate({...timing(),attempt:'planner'});
  assert.equal(calibration.pass,true);
  const {rows}=JSON.parse(options.store.get(calibration.ref));
  assert.deepEqual(rows.map(r=>r.samples.length),[6,6]);
  assert.deepEqual(rows.map(r=>r.samples[1].runner.verdict.counts.failedChecks),[['limit'],['zero']]);
  const result=await policy.verify({...timing(),iteration:1,attempt:'review',calibration,files:io(submitted())});
  assert.equal(result.pass,false);
  assert.deepEqual(result.rows.map(row=>row.failedChecks),[undefined,['zero']]);
  assert.equal(result.rows[1].issue,'missed-faults');
  assert.deepEqual(policy.reviewData(result).checks,[{id:'bounds',status:'passed'},{id:'pairs',status:'failed',failedChecks:['zero']}]);
  const review=acceptanceReview({criteria:[{id:'pairs',status:'verified'}]},result,spec.acceptance);
  assert.match(review.criteria[0].cause,/上限ゼロ/);
  assert.doesNotMatch(review.criteria[0].cause,/画面検査|数量ゼロ|MUTATED/);
  const summary=goalOutcome({goalMode:true,state:'held',acceptance:{...spec.acceptance,state:'failed',record:result}});
  assert.match(summary.checks[1].label,/上限ゼロ/);
  assert.doesNotMatch(summary.checks[1].label,/数量ゼロ/);
  const next=await policy.verify({...timing(),iteration:2,attempt:'review2',calibration,files:io(submitted(true))});
  assert.equal(next.pass,true);assert.ok(policy.intact(next));
  assert.equal(repeatedQualityFailure(result,next),false);
  const other=register([...cases].reverse());
  assert.equal(other.calibrationIntact(calibration,'approved','planner'),false);
  assert.equal(other.intact(next),false);
});

test('host registration calibrates two groups, repairs the missing case and reopens the receipt',docker,async t=>{
  const {register,options}=fixture(t);
  const root=fs.mkdtempSync(join(tmpdir(),'lord-host-quality-'));
  const replies=[],prompts=[],adapter={id:'fixture',kind:'sdk',label:'Test',destination:'offline',billing:'none',version:'1',
    models:['mock'],available:()=>true,async invoke(prompt){
      prompts.push(prompt);
      assert.ok(replies.length,'unexpected provider call');
      const next=replies.shift();
      return typeof next==='string'?next:JSON.stringify(next);
    }};
  const f=openBenchmarkDesk({root,id:'B01',adapter,model:'mock',git:false});
  t.after(()=>{f.c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  for(const [name,src] of Object.entries(original)){
    fs.mkdirSync(dirname(join(f.dir,name)),{recursive:true});
    fs.writeFileSync(join(f.dir,name),src);
  }
  const args={projectId:f.project.id,task:options.task,folderBinding:f.binding,promptStyle:'scoped-v1',
    testDesign:'argument-roles-v1',repairReview:'previous-v1'};
  const file=join(root,'owner.mjs');
  fs.writeFileSync(file,'export const connections=[],goalAcceptances=[];');
  const registered=await import(pathToFileURL(file).href);
  registered.connections.push(adapter);
  registered.goalAcceptances.push(register([cases[1]],{...args,task:'別の依頼'}),register(cases,args));
  const previousRoot=process.env.LORD_PROJECTS_ROOT,previousFile=process.env.LORD_ORCHESTRATION_REGISTRATION;
  t.after(()=>{
    if(previousRoot===undefined)delete process.env.LORD_PROJECTS_ROOT;else process.env.LORD_PROJECTS_ROOT=previousRoot;
    if(previousFile===undefined)delete process.env.LORD_ORCHESTRATION_REGISTRATION;else process.env.LORD_ORCHESTRATION_REGISTRATION=previousFile;
  });
  process.env.LORD_PROJECTS_ROOT=root;
  process.env.LORD_ORCHESTRATION_REGISTRATION=file;
  const service=(await loadOrchestrationFactory(root))(f.c);
  const {id}=service.prepare(f.project.id,{...f.body,task:options.task}),draft=service.view(id);
  assert.deepEqual(draft.acceptance.checks.map(c=>c.id),['bounds','pairs']);
  const {checks,paths}=draft.acceptance;
  replies.push({action:'goal-plan',criteria:checks.map(c=>({...c,evidence:'read',requiredOperations:['read']})),
    capabilities:['read','write'],ownerDecision:{needed:false}});
  let prior=original;
  for(const next of [submitted(),submitted(true)]){
    replies.push('価格のテストを確認してください。');
    for(const path of paths)if(prior[path]!==next[path]){
      replies.push({action:'read',path,offset:0},{action:'write',path,before:sha256(prior[path]),content:next[path]});
    }
    replies.push({action:'done',output:'更新しました。'},...paths.map(path=>({action:'read',path,offset:0})),
      {action:'goal-review',criteria:checks.map(({id})=>({id,status:'verified',
        evidence:paths.map(path=>({kind:'read',path,observed:true}))}))});
    prior=next;
  }
  await service.approve(id,{digest:draft.digest});
  let run;
  const until=Date.now()+180000;
  do{
    await new Promise(resolve=>setTimeout(resolve,100));
    run=service.view(id);
  }while(run.state==='running'&&Date.now()<until);
  assert.equal(run.state,'completed',run.reason);
  assert.equal(run.goalProgress.iteration,2);
  assert.equal(run.acceptance.delivered,true);
  assert.equal(run.acceptance.record.approval,draft.digest);
  assert.equal(replies.length,0);
  assert.ok(prompts.some(s=>s.includes('上限ゼロ')));
  assert.equal(draft.acceptance.repairReview,'previous-v1');
  const packets=prompts.flatMap(s=>s.split('\n').filter(l=>l.startsWith('LORD_REVIEW_EVIDENCE='))
    .map(l=>JSON.parse(l.slice('LORD_REVIEW_EVIDENCE='.length))));
  assert.equal(packets[0].repair,undefined);
  const {repair}=packets.at(-1);
  assert.equal(repair.previousDigest,packets[0].candidateDigest);
  assert.equal(repair.status,'complete');
  assert.deepEqual(repair.files.filter(x=>x.kind!=='unchanged').map(x=>x.path),[testFile]);
  assert.ok(prompts.some(s=>s.includes('各引数の役割')));
  assert.ok(prompts.every(s=>!s.includes('日時の入力')&&!s.includes('MUTATED')&&!s.includes('/cache/')&&!s.includes('number*rate')));
  assert.equal(f.c.inbox().length,1);
  assert.equal(f.c.inbox()[0].digest,run.acceptance.record.digest);
  assert.equal(service.parallelStatus().used,0);
  const again=(await loadOrchestrationFactory(root))(f.c);
  assert.equal(again.view(id).acceptance.delivered,true);
  registered.goalAcceptances.pop();
  const missing=(await loadOrchestrationFactory(root))(f.c);
  assert.equal(missing.view(id).acceptance.delivered,false);
});
