import test from 'node:test';
import assert from 'node:assert/strict';
import {judgeResult} from './runner-result.mjs';
import {canonicalDigest,compileProfile} from './runner-profile.mjs';
import {nodeFixtureProfile} from './runner-profiles-fixture.mjs';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createTreeStore,manifest,sha256} from './tree-store-v2.mjs';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {projectFolders} from './project-folders.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {acceptanceReview,acceptanceView} from './goal-acceptance.mjs';
import {loadOrchestrationFactory} from './orchestration-connections.mjs';
import {projectDirectoryAcceptance} from './project-directory-acceptance.mjs';

const parser='playwright-directory-v1';
const steps=['initial','other-key','other-area','clear','named','temporary','temporary-clear','storage-denied'];
const checks=steps.map(id=>({id,pass:true}));
const report=checks=>JSON.stringify({version:1,checks})+'\n';
const judge=(data,code=0,logLimited=false)=>judgeResult({parser,minTests:8,stdout:Buffer.from(data),
  execution:{state:code?'nonzero-exit':'normal-exit',exitCode:code},logLimited});

test('only the complete fixed browser observation can establish eight passes',()=>{
  const ok=judge(report(checks));
  assert.equal(ok.pass,true);
  assert.equal(ok.counts.tests,8);
  assert.equal(ok.counts.pass,8);
  for(const changed of ['clear','storage-denied']){
    const negative=judge(report(checks.map(x=>x.id===changed?{...x,pass:false}:x)),1);
    assert.equal(negative.reason,'test-failed');
    assert.deepEqual(negative.counts.failedChecks,[changed]);
    assert.equal(negative.counts.pass,7);
  }
});

test('an incomplete, spoofed, truncated or inconsistent report is never an observed test failure or a pass',()=>{
  for(const data of ['PASS\n','',report([]),report(checks.slice(1)),report([...checks,checks[0]]),
     report(checks.toReversed()),report([...checks.slice(0,7),checks[0]]),report(checks.map(c=>({...c,pass:'true'}))),
     report(checks.map(c=>({...c,body:'private'}))),report(checks)+report(checks),
     report(checks.map(c=>({...c,pass:false}))),report(checks).replace('"version":1','"version":2')]){
    assert.equal(judge(data).reason,'result-unparseable');
  }
  assert.equal(judge(report(checks),1).reason,'result-unparseable');
  assert.equal(judge(report(checks),0,true).reason,'result-unparseable');
  assert.equal(judge(report(checks),2).reason,'result-unparseable');
});

test('the directory report parser is restricted to the complete test phase',()=>{
  const p=structuredClone(nodeFixtureProfile);
  p.commands.test.parser=parser;
  p.commands.test.minTests=8;
  assert.doesNotThrow(()=>compileProfile(p));
  p.commands.test.minTests=7;
  assert.throws(()=>compileProfile(p),{code:'invalid-parser'});
  p.commands.test.minTests=8;
  p.commands.acceptance=p.commands.test;
  assert.throws(()=>compileProfile(p),{code:'invalid-parser'});
});

const playwrightModules=process.env.LORD_WEB_TEST_MODULES;
const browserEnabled=process.env.LORD_RUNNER_DOCKER_TEST==='1'&&!!playwrightModules;
const folder='g6a/request-ui/';
const paths=['desk-navigation.mjs','project-directory.jsx'].map(f=>folder+f);
const oldListener="if(event.key===key&&!temporary)setOrder(loadOrder()??readProjectOrder(null));";
function originalFiles(){
  const tree=Object.fromEntries(paths.map(p=>[p,readFileSync(new URL('../'+p,import.meta.url),'utf8')]));
  // Keep the negative control even after the UI itself has been repaired.
  const source=tree[paths[1]], start=source.indexOf('function sync(event){'), end=source.indexOf("window.addEventListener('storage',sync)");
  assert.ok(start>=0&&end>start,'the storage hook fixture needs updating');
  tree[paths[1]]=source.slice(0,start)+'function sync(event){'+oldListener+'}\n    '+source.slice(end);
  return tree;
}
const filesFor=tree=>({read(path){return {path,content:tree[path],digest:sha256(tree[path])}}});
const task='別のタブで保存したプロジェクトの並び順を消したら、固定と最近開いた履歴を同期する。';
const stageAccess={planner:'none',instructor:'none',worker:'edit',reviewer:'read'};

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'lord-directory-'));
  const ownerRoot=join(root,'objects'),workspaceRoot=join(root,'checks');
  for(const p of [ownerRoot,workspaceRoot])mkdirSync(p);
  const store=createTreeStore({ownerRoot,workspaceRoot,profile:{maxFiles:40,maxEntries:64,maxBytes:16*1024**2,maxFileBytes:4*1024**2}});
  const original=originalFiles();
  const baseline=manifest(paths.map(path=>{
    const bytes=Buffer.from(original[path]);
    return {path,size:bytes.length,mode:'100644',sha256:store.put(bytes)};
  }),store.limits);
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  return {store,baseline,original,root,ownerRoot,workspaceRoot};
}

function change(original,unsafe=false){
  const updated={...original};
  updated[paths[0]]+='\nexport const syncFixtureOrder=(event,storage,key,temporary)=>!temporary && event.storageArea===storage && (event.key===null || event.key===key);\n';
  const storage=unsafe?'const target=localStorage;':'let target;try{target=localStorage}catch{return}';
  updated[paths[1]]="import {syncFixtureOrder} from './desk-navigation.mjs';\n"+
    updated[paths[1]].replace(oldListener,storage+'if(syncFixtureOrder(event,target,key,temporary))setOrder(loadOrder()??readProjectOrder(null));');
  return updated;
}

function policyFor(f,options={}){
  return projectDirectoryAcceptance({store:f.store,baseline:f.baseline,projectId:'directory',folderBinding:'binding',
    task,playwrightModules,...options});
}

function prepare(f,policy){
  const spec={projectId:'directory',folder:{bindingId:'binding'},task,goalMode:true,stageAccess};
  spec.acceptance=policy.prepare(spec,filesFor(f.original));
  return spec;
}

test('registration rejects non-absolute, substituted and missing inputs before any model call',t=>{
  const f=fixture(t);
  assert.throws(()=>policyFor(f,{playwrightModules:'relative'}),/playwright|Playwright/);
  const baseline=manifest(f.baseline.files.slice(0,1),f.store.limits);
  assert.throws(()=>policyFor(f,{baseline}),/directory-input|対象/);
  const fake=join(f.root,'modules');
  for(const name of ['playwright-core/index.js','playwright-core/package.json','playwright-core/browsers.json',
    'playwright-core/lib/bootstrap.js','playwright-core/lib/coreBundle.js','playwright-core/lib/utilsBundle.js',
    'playwright-core/lib/webp_codec.wasm','playwright/lib/transform/babelBundle.js']){
    const file=join(fake,name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,'not an approved runtime');
  }
  assert.throws(()=>policyFor(f,{playwrightModules:fake}),{code:'web-runtime-mismatch'});
  rmSync(join(f.ownerRoot,f.baseline.files[0].sha256));
  assert.throws(()=>policyFor(f,{playwrightModules:fake}),{code:'ENOENT'});
});

test('the registered Docker web check distinguishes the original, a defective patch and a fix',
  {skip:!browserEnabled,timeout:120000},async t=>{
    const f=fixture(t);
    const policy=policyFor(f),spec=prepare(f,policy);
    assert.equal(spec.acceptance.checks.length,1);
    assert.match(spec.acceptance.checks[0].description,/Playwright/);
    const verify=(tree,signal)=>policy.verify({spec,files:filesFor(tree),attempt:'probe',approval:'a'.repeat(64),
      deadline:Date.now()+45000,isActive:()=>true,signal,iteration:1});
    for(const [name,tree,failures] of [
      ['original',f.original,['clear']], ['getter',change(f.original,true),['storage-denied']], ['corrected',change(f.original),[]]
    ]){
      const result=await verify(tree);
      const {proof}=JSON.parse(f.store.get(result.ref));
      const run=proof.rows[0].samples[0]?.runner;
      t.diagnostic(JSON.stringify({name,category:result.category,state:run?.execution.state,
        why:run?.verdict.reason,failed:run?.verdict.counts?.failedChecks}));
      assert.equal(result.pass,!failures.length);
      assert.equal(result.category,failures.length?'implementation':null);
      assert.deepEqual(run.verdict.counts.failedChecks,failures);
      assert.equal(run.binding.candidateManifestDigest,result.candidateDigest);
      assert.equal(run.binding.baselineManifestDigest,f.baseline.digest);
      assert.ok(run.stop.localClosed && run.stop.external==='settled' && run.container.released && run.container.removed);
      assert.equal(run.cacheUnchanged,true);
      assert.equal(run.sourceUnchanged,true);
      assert.equal(policy.intact(result),true);
      const {digest,...altered}=structuredClone(result);
      altered.rows[0].failedChecks=['initial'];
      assert.equal(policy.intact({...altered,digest:canonicalDigest(altered)}),false);
      assert.throws(()=>policy.confirm(filesFor({...tree,[paths[0]]:tree[paths[0]]+'// later'}),result),/変更/);
      assert.deepEqual(policy.reviewData(result).checks[0].failedChecks??[],failures);
      const review=acceptanceReview({criteria:[{id:result.rows[0].id,status:'verified'}]},result);
      assert.equal(review.criteria[0].status,failures.length?'unmet':'verified');
      if(failures.length)assert.doesNotMatch(review.criteria[0].cause,/標準出力/);
    }
    const cancelled=await verify(f.original,AbortSignal.abort());
    assert.equal(cancelled.category,'unknown');
    assert.equal(cancelled.pass,false);
  });

test('the host verifies the repaired version before delivery even if both reviewers say verified',
  {skip:!browserEnabled,timeout:180000},async t=>{
    const f=fixture(t),dir=join(f.root,'candidate');
    mkdirSync(join(dir,folder),{recursive:true});
    for(const name of paths)writeFileSync(join(dir,name),f.original[name]);
    const c=new Core(f.root);
    const previousRoot=process.env.LORD_PROJECTS_ROOT,previousFile=process.env.LORD_ORCHESTRATION_REGISTRATION;
    try{
      migrateOrchestration(c);installNormalProjectPolicy(c);
      const adapter={id:'fixture',label:'fixture',kind:'sdk',version:'1',billing:'offline',destination:'test',models:['mock']};
      const registry=projectOrchestration(c,new Map([['fixture',{...adapter,available:()=>true}]]),projectFolders(f.root));
      registry.registerConnection({id:'fixture',previous:[],classifications:['oss']});
      const roles=['planner','instructor','worker','reviewer'];
      const p=registry.registerProject({name:'Web',classification:'oss',allowed:['fixture'],
        roles:Object.fromEntries(roles.map(r=>[r,'fixture'])),roleModels:Object.fromEntries(roles.map(r=>[r,'mock']))});
      const binding=registry.setFolder(p.id,{folder:{mode:'existing',path:'candidate',trusted:true},previous:null}).folder.bindingId;
      registry.setNormalPermission(p.id,{enabled:true,previous:null});
      const body={task,goalMode:true,folderAccess:'edit',expectedFolderBinding:binding,stageAccess};
      const spec={projectId:p.id,folderBinding:binding,baseline:f.baseline,task,playwrightModules,promptStyle:'scoped-v1'};
      const registration=join(f.root,'owner.mjs');
      writeFileSync(registration,`
        import {createTreeStore} from '${new URL('./tree-store-v2.mjs',import.meta.url).href}';
        import {projectDirectoryAcceptance} from '${new URL('./project-directory-acceptance.mjs',import.meta.url).href}';
        const store=createTreeStore(${JSON.stringify({ownerRoot:f.ownerRoot,workspaceRoot:f.workspaceRoot,profile:f.store.limits})});
        export const goalAcceptances=[projectDirectoryAcceptance({...(${JSON.stringify(spec)}),store})];
        export const replies=[],prompts=[];
        export const connections=[{...(${JSON.stringify(adapter)}),available:()=>true,invoke:async text=>{
          prompts.push(text);
          if(!replies.length)throw Error('unexpected provider request');
          const next=replies.shift();
          return typeof next==='string'?next:JSON.stringify(next);
        }}];`);
      process.env.LORD_PROJECTS_ROOT=f.root;
      process.env.LORD_ORCHESTRATION_REGISTRATION=registration;
      const s=(await loadOrchestrationFactory(f.root))(c);
      const {replies,prompts}=await import(pathToFileURL(registration).href);
      assert.throws(()=>s.prepare(p.id,{...body,playwrightModules:f.root}));
      const {id}=s.prepare(p.id,body),draft=s.view(id);
      const condition=draft.acceptance.checks[0];
      assert.equal(condition.id,'project-directory-browser');
      assert.deepEqual(draft.acceptance.paths,paths);
      replies.push({action:'goal-plan',criteria:[{...condition,evidence:'read',requiredOperations:['read']}],
        capabilities:['read','write'],ownerDecision:{needed:false}});
      let tree=f.original;
      for(const next of [change(f.original,true),change(f.original)]){
        replies.push('申請対象の一覧だけを修正してください。');
        for(const name of paths)if(tree[name]!==next[name]){
          replies.push({action:'read',path:name,offset:0},{action:'write',path:name,before:sha256(tree[name]),content:next[name]});
        }
        replies.push({action:'done',output:'更新済み'},...paths.map(path=>({action:'read',path,offset:0})),
          {action:'goal-review',criteria:[{id:condition.id,status:'verified',
            evidence:paths.map(path=>({kind:'read',path,observed:true}))}]});
        tree=next;
      }
      const total=replies.length;
      await s.approve(id,{digest:draft.digest});
      const deadline=Date.now()+150000;
      while(s.view(id).state==='running'){
        assert.ok(Date.now()<deadline);
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      const run=s.view(id);
      assert.equal(run.state,'completed',run.reason);
      assert.equal(run.goalProgress.iteration,2);
      assert.equal(run.acceptance.delivered,true);
      assert.equal(run.acceptance.record.approval,draft.digest);
      assert.equal(run.spending.calls,total);
      const packets=prompts.filter(text=>text.includes('LORD_REVIEW_EVIDENCE='))
        .map(text=>JSON.parse(text.split('LORD_REVIEW_EVIDENCE=').at(-1).split('\n')[0]));
      assert.ok(packets.length>1);
      assert.deepEqual(packets[0].checks[0].failedChecks,['storage-denied']);
      assert.equal(packets[0].checks[0].status,'failed');
      assert.equal(packets.at(-1).checks[0].status,'passed');
      assert.notEqual(packets[0].candidateDigest,packets.at(-1).candidateDigest);
      assert.equal(packets.at(-1).candidateDigest,run.acceptance.record.candidateDigest);
      assert.ok(prompts.every(x=>!x.includes('/cache/check.cjs')&&!x.includes('synthetic blocked storage')));
      assert.equal(c.inbox().length,1);
      assert.equal(c.inbox()[0].digest,run.acceptance.record.digest);
      assert.equal(s.parallelStatus().used,0);
      await assert.rejects(s.approve(id,{digest:draft.digest}));
      const reopened=(await loadOrchestrationFactory(f.root))(c);
      assert.equal(reopened.view(id).acceptance.delivered,true);
      assert.equal(prompts.length,total);
    }finally{
      c.db.close();
      if(previousRoot===undefined)delete process.env.LORD_PROJECTS_ROOT;else process.env.LORD_PROJECTS_ROOT=previousRoot;
      if(previousFile===undefined)delete process.env.LORD_ORCHESTRATION_REGISTRATION;else process.env.LORD_ORCHESTRATION_REGISTRATION=previousFile;
    }
  });

test('the owner toolset is part of the approval and a missing cached driver is not a failed UI assertion',
  {skip:!playwrightModules},async t=>{
    const f=fixture(t),policy=policyFor(f),spec=prepare(f,policy);
    const verify=()=>policy.verify({spec,files:filesFor(f.original),attempt:'probe',approval:'a'.repeat(64),
      deadline:Date.now()+30000,isActive:()=>true,iteration:1});
    const changed=structuredClone(spec);
    changed.acceptance.planDigest='0'.repeat(64);
    assert.throws(()=>policy.begin(changed),/承認された検収条件/);
    assert.throws(()=>policy.prepare({...spec,task:'another task'},filesFor(f.original)),/権限/);
    assert.throws(()=>policy.prepare({...spec,folder:{bindingId:'other'}},filesFor(f.original)),/権限/);
    const driver=readFileSync(new URL('./project-directory-browser.cjs',import.meta.url));
    rmSync(join(f.ownerRoot,sha256(driver)));
    const result=await verify();
    assert.equal(result.pass,false);
    assert.equal(result.category,'environment');
    assert.equal(result.rows[0].failedChecks,undefined);
    assert.equal(acceptanceView({policy:spec.acceptance,record:result,approval:result.approval,
      acceptance:policy,completed:false}).state,'unconfirmed');
    const view=acceptanceView({policy:spec.acceptance,record:result,approval:result.approval,
      acceptance:policy,inboxDigest:result.digest,completed:true});
    assert.equal(view.delivered,false);
  });

test('an otherwise correct screen with a candidate-created cookie cannot pass',
  {skip:!browserEnabled,timeout:90000},async t=>{
    const f=fixture(t),policy=policyFor(f),spec=prepare(f,policy);
    const tree=change(f.original);
    tree[paths[0]]+="\ndocument.cookie='test_only=1; path=/';\n";
    const record=await policy.verify({spec,files:filesFor(tree),attempt:'cookie-control',
      approval:'a'.repeat(64),deadline:Date.now()+45000,isActive:()=>true,iteration:1});
    assert.equal(record.pass,false);
    assert.equal(record.category,'environment');
  });
