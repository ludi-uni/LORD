import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {judgeResult} from './runner-result.mjs';
import {compileProfile} from './runner-profile.mjs';
import {nodeFixtureProfile} from './runner-profiles-fixture.mjs';
import {createTreeStore,manifest,sha256} from './tree-store-v2.mjs';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {projectFolders} from './project-folders.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {loadOrchestrationFactory} from './orchestration-connections.mjs';
import {projectRunListAcceptance} from './project-run-list-acceptance.mjs';

const parser='playwright-run-list-v1';
const ids=['future','expired','invalid','non-draft','held','links','ticking','transition'];
const checks=ids.map(id=>({id,pass:true}));
const report=checks=>JSON.stringify({version:1,checks})+'\n';
const judge=(data,code=0)=>judgeResult({parser,minTests:ids.length,stdout:Buffer.from(data),
  execution:{state:code?'nonzero-exit':'normal-exit',exitCode:code},logLimited:false});

test('the run-list parser accepts only its complete ordered JSON v1 observation',()=>{
  assert.equal(judge(report(checks)).pass,true);
  assert.equal(judge(report(checks.map(c=>c.id==='future'?{...c,pass:false}:c)),1).reason,'test-failed');
  for(const data of ['PASS\n',report(checks.slice(1)),report(checks.toReversed()),
    report([{id:'clear',pass:true},...checks.slice(1)]),report(checks.map(c=>({...c,extra:1}))),
    report([...checks,{id:'future',pass:true}]),report(checks.map(c=>({...c,pass:'true'}))),
    report(checks).replace('"version":1','"version":2'),report(checks)+report(checks)]){
    assert.equal(judge(data).reason,'result-unparseable');
  }
  assert.equal(judge(report(checks),1).reason,'result-unparseable');
});

test('the run-list profile is restricted to the registered test phase and eight observations',()=>{
  const p=structuredClone(nodeFixtureProfile);
  p.commands.test.parser=parser;p.commands.test.minTests=8;
  assert.doesNotThrow(()=>compileProfile(p));
  p.commands.test.minTests=7;
  assert.throws(()=>compileProfile(p),{code:'invalid-parser'});
  p.commands.test.minTests=8;p.commands.acceptance=p.commands.test;
  assert.throws(()=>compileProfile(p),{code:'invalid-parser'});
});

const playwrightModules=process.env.LORD_WEB_TEST_MODULES;
const browserEnabled=process.env.LORD_RUNNER_DOCKER_TEST==='1'&&!!playwrightModules;
const paths=['g6a/request-ui/expiry-time.mjs','g6a/request-ui/project-run-list.jsx'];
const task='プロジェクト実行一覧で承認期限の状態と残り時間を正しく表示する。';
const stageAccess={planner:'none',instructor:'none',worker:'edit',reviewer:'read'};
const filesFor=tree=>({read:path=>({path,content:tree[path],digest:sha256(tree[path])})});

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'lord-run-list-'));
  const ownerRoot=join(root,'objects'),workspaceRoot=join(root,'checks');
  mkdirSync(ownerRoot);mkdirSync(workspaceRoot);
  const store=createTreeStore({ownerRoot,workspaceRoot,profile:{maxFiles:40,maxEntries:64,maxBytes:16*1024**2,maxFileBytes:4*1024**2}});
  const original=Object.fromEntries(paths.map(path=>[path,readFileSync(new URL('../'+path,import.meta.url),'utf8')]));
  const baseline=manifest(paths.map(path=>{const bytes=Buffer.from(original[path]);return {path,size:bytes.length,mode:'100644',sha256:store.put(bytes)};}),store.limits);
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  return {root,ownerRoot,workspaceRoot,store,original,baseline};
}
function policyFor(f,options={}){return projectRunListAcceptance({store:f.store,baseline:f.baseline,projectId:'run-list',folderBinding:'binding',task,playwrightModules,...options});}
function prepare(f,policy){const spec={projectId:'run-list',folder:{bindingId:'binding'},task,goalMode:true,stageAccess};spec.acceptance=policy.prepare(spec,filesFor(f.original));return spec;}
function withoutCountdown(tree){
  const changed=tree[paths[1]].replace('<ExpiryCountdown due={run.due}/>','null');
  assert.notEqual(changed,tree[paths[1]],'the run-list control fixture needs updating');
  return {...tree,[paths[1]]:changed};
}

test('registration freezes exactly the sorted run-list inputs before a runtime is accepted',t=>{
  const f=fixture(t);
  const incomplete=manifest(f.baseline.files.slice(0,1),f.store.limits);
  assert.throws(()=>policyFor(f,{baseline:incomplete,playwrightModules:'relative'}),/run-list-input|対象/);
  assert.throws(()=>policyFor(f,{playwrightModules:'relative'}),/playwright|Playwright/);
});

test('the registered Docker web check detects a removed live countdown',
  {skip:!browserEnabled,timeout:120000},async t=>{
    const f=fixture(t),policy=policyFor(f),spec=prepare(f,policy);
    assert.deepEqual(spec.acceptance.paths,paths);
    assert.equal(spec.acceptance.checks[0].id,'project-run-list-browser');
    const verify=tree=>policy.verify({spec,files:filesFor(tree),attempt:'probe',approval:'a'.repeat(64),deadline:Date.now()+45000,isActive:()=>true,iteration:1});
    const badDeadline={...f.original,[paths[0]]:f.original[paths[0]].replace('期限を確認できません','承認待ち')};
    for(const [name,tree,failed] of [['broken',withoutCountdown(f.original),['future','ticking']],
        ['invalid',badDeadline,['invalid']],['repaired',f.original,[]]]){
      const result=await verify(tree),{proof}=JSON.parse(f.store.get(result.ref));
      const observation=proof.rows[0].samples[0],run=observation?.runner;
      t.diagnostic(JSON.stringify({name,reason:run?.verdict.reason??observation?.reason,category:result.category,
        state:run?.execution.state,failed:run?.verdict.counts?.failedChecks}));
      assert.equal(result.category,failed.length?'implementation':null);
      assert.equal(result.pass,!failed.length);assert.deepEqual(run.verdict.counts.failedChecks,failed);
      assert.equal(run.binding.candidateManifestDigest,result.candidateDigest);
      assert.ok(run.stop.localClosed&&run.stop.external==='settled'&&run.container.released&&run.container.removed);
      assert.ok(run.cacheUnchanged&&run.sourceUnchanged&&policy.intact(result));
      assert.deepEqual(policy.reviewData(result).checks[0].failedChecks??[],failed);
    }
  });

test('a real registered Core delivers only the repaired run-list candidate after two rounds',
  {skip:!browserEnabled,timeout:180000},async t=>{
    const f=fixture(t),dir=join(f.root,'candidate');mkdirSync(join(dir,'g6a','request-ui'),{recursive:true});
    for(const path of paths)writeFileSync(join(dir,path),f.original[path]);
    const c=new Core(f.root),previousRoot=process.env.LORD_PROJECTS_ROOT,previousFile=process.env.LORD_ORCHESTRATION_REGISTRATION;
    try{
      migrateOrchestration(c);installNormalProjectPolicy(c);
      const adapter={id:'fixture',label:'fixture',kind:'sdk',version:'1',billing:'offline',destination:'test',models:['mock']};
      const registry=projectOrchestration(c,new Map([['fixture',{...adapter,available:()=>true}]]),projectFolders(f.root));
      registry.registerConnection({id:'fixture',previous:[],classifications:['oss']});
      const roles=['planner','instructor','worker','reviewer'],connections=Object.fromEntries(roles.map(role=>[role,'fixture']));
      const p=registry.registerProject({name:'Web',classification:'oss',allowed:['fixture'],roles:connections,roleModels:Object.fromEntries(roles.map(role=>[role,'mock']))});
      const binding=registry.setFolder(p.id,{folder:{mode:'existing',path:'candidate',trusted:true},previous:null}).folder.bindingId;
      registry.setNormalPermission(p.id,{enabled:true,previous:null});
      const body={task,goalMode:true,folderAccess:'edit',expectedFolderBinding:binding,stageAccess};
      const registration=join(f.root,'owner.mjs');
      writeFileSync(registration,`import {createTreeStore} from '${new URL('./tree-store-v2.mjs',import.meta.url).href}';
import {projectRunListAcceptance} from '${new URL('./project-run-list-acceptance.mjs',import.meta.url).href}';
export const capabilityMapRoot=${JSON.stringify(process.env.LORD_TEST_CAPABILITY_MAP)};
const store=createTreeStore(${JSON.stringify({ownerRoot:f.ownerRoot,workspaceRoot:f.workspaceRoot,profile:f.store.limits})});
export const goalAcceptances=[projectRunListAcceptance({...(${JSON.stringify({projectId:p.id,folderBinding:binding,baseline:f.baseline,task,playwrightModules,promptStyle:'scoped-v1'})}),store})];
export const replies=[],prompts=[];export const connections=[{...${JSON.stringify(adapter)},available:()=>true,invoke:async text=>{prompts.push(text);const next=replies.shift();if(next===undefined)throw Error('unexpected provider request');return typeof next==='string'?next:JSON.stringify(next);}}];`);
      process.env.LORD_PROJECTS_ROOT=f.root;process.env.LORD_ORCHESTRATION_REGISTRATION=registration;
      const s=(await loadOrchestrationFactory(f.root))(c),{replies,prompts}=await import(pathToFileURL(registration).href);
      const {id}=s.prepare(p.id,body),draft=s.view(id),condition=draft.acceptance.checks[0];
      if(process.env.LORD_TEST_CAPABILITY_MAP){
        const report=draft.capabilityPreflight;
        assert.equal(report.catalog,'available');
        assert.equal(report.requirements.at(-1).method,'playwright-run-list-v1');
        assert.equal(report.requirements.at(-1).document.outcome,'not_tested');
        assert.equal(report.requirements.at(-1).document.level,'E1');
        assert.equal(report.requirements.at(-1).status,'configured');
        assert.equal(prompts.length,0);
      }
      replies.push({action:'goal-plan',criteria:[{...condition,evidence:'read',requiredOperations:['read']}],capabilities:['read','write'],ownerDecision:{needed:false}});
      let tree=f.original;
      for(const next of [withoutCountdown(f.original),f.original]){
        replies.push('一覧だけを修正してください。');
        for(const path of paths)if(tree[path]!==next[path])replies.push({action:'read',path,offset:0},{action:'write',path,before:sha256(tree[path]),content:next[path]});
        replies.push({action:'done',output:'更新済み'},...paths.map(path=>({action:'read',path,offset:0})),{action:'goal-review',criteria:[{id:condition.id,status:'verified',evidence:paths.map(path=>({kind:'read',path,observed:true}))}]});tree=next;
      }
      const expectedCalls=replies.length;
      await s.approve(id,{digest:draft.digest});
      const deadline=Date.now()+150000;while(s.view(id).state==='running'){assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,100));}
      const run=s.view(id),packets=prompts.filter(text=>text.includes('LORD_REVIEW_EVIDENCE=')).map(text=>JSON.parse(text.split('LORD_REVIEW_EVIDENCE=').at(-1).split('\n')[0]));
      assert.equal(run.state,'completed',run.reason);assert.equal(run.goalProgress.iteration,2);assert.equal(run.acceptance.delivered,true);assert.equal(c.inbox().length,1);
      assert.ok(packets.length>1);assert.deepEqual(packets[0].checks[0].failedChecks,['future','ticking']);assert.equal(packets.at(-1).checks[0].status,'passed');
      assert.notEqual(packets[0].candidateDigest,packets.at(-1).candidateDigest);assert.equal(packets.at(-1).candidateDigest,run.acceptance.record.candidateDigest);
      assert.equal(run.acceptance.record.approval,draft.digest);
      assert.equal(c.inbox()[0].digest,run.acceptance.record.digest);
      assert.equal(s.parallelStatus().used,0);
      assert.equal(replies.length,0);assert.equal(prompts.length,expectedCalls);
      assert.equal(run.capabilityPreflight,undefined);
      assert.ok(prompts.every(p=>!p.includes('assessment.microsoft.playwright')&&!p.includes('capabilityPreflight')));
      assert.ok(prompts.every(p=>!p.includes('/cache/check.cjs')&&!p.includes('project-runs.invalid')));
      await assert.rejects(s.approve(id,{digest:draft.digest}));
      const reopened=(await loadOrchestrationFactory(f.root))(c);
      assert.equal(reopened.view(id).acceptance.delivered,true);
    }finally{c.db.close();if(previousRoot===undefined)delete process.env.LORD_PROJECTS_ROOT;else process.env.LORD_PROJECTS_ROOT=previousRoot;if(previousFile===undefined)delete process.env.LORD_ORCHESTRATION_REGISTRATION;else process.env.LORD_ORCHESTRATION_REGISTRATION=previousFile;}
  });

test('a cookie in a run list invalidates the browser observation rather than implicating a specific UI check',
  {skip:!browserEnabled,timeout:90000},async t=>{
    const f=fixture(t),policy=policyFor(f),spec=prepare(f,policy);
    const tree={...f.original,[paths[0]]:f.original[paths[0]]+"\ndocument.cookie='test_only=1; path=/';\n"};
    const result=await policy.verify({spec,files:filesFor(tree),attempt:'cookie-control',
      approval:'a'.repeat(64),deadline:Date.now()+45000,isActive:()=>true,iteration:1});
    assert.equal(result.pass,false);assert.equal(result.category,'environment');
    assert.equal(result.rows[0].failedChecks,undefined);
  });
