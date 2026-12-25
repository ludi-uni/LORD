import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,existsSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:http';
import {Core} from '../g2/core.mjs';
import {projectFolders} from './project-folders.mjs';
import {buildConnections} from './orchestration-connections.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {revokedReason} from './stage-run-revocation.mjs';
import {appFor} from './server.mjs';

function setup(t,extra){
  const root=mkdtempSync(join(tmpdir(),'lord-orchestration-test-')),c=new Core(root),connections=buildConnections(extra);
  const service=projectOrchestration(c,connections);
  t.after(()=>{c.db.close();rmSync(root,{recursive:true,force:true});});
  return {c,connections,service,init:()=>migrateOrchestration(c)};
}
test('upgrading four-slot settings preserves the saved limit and admits limits through ten',t=>{
  const {c,init,service}=setup(t);
  c.db.exec('CREATE TABLE orch_parallel_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1), limit_count INTEGER NOT NULL CHECK(limit_count BETWEEN 1 AND 4)); INSERT INTO orch_parallel_settings VALUES(1,3)');
  init();
  assert.equal(service.parallelStatus().limit,3);
  assert.equal(service.setParallelLimit(10).limit,10);
  init();
  assert.equal(service.parallelStatus().limit,10);
  assert.throws(()=>c.u('UPDATE orch_parallel_settings SET limit_count=11'));
});
const mock=(id,invoke)=>({id,label:id,kind:'sdk',destination:'fixture:'+id,billing:'模擬',version:'v1',available:()=>true,invoke});
const project=(service,classification,ids)=>{
  for(const id of ids)service.registerConnection({id,previous:[],classifications:[classification]});
  return service.registerProject({name:'fixture',classification,allowed:ids,roles:{planner:ids[0],worker:ids[1]??ids[0],reviewer:ids[2]??ids[0]}});
};
async function terminal(service,id){
  for(let i=0;i<200;i++){const run=service.view(id);if(run.state!=='running')return run;await delay(10);}
  throw Error('run did not finish');
}
test('scope and connected destinations are bound to explicit owner approval; no fallback',async t=>{
  const seen=[],{c,service,init}=setup(t,['first','second','third'].map(id=>mock(id,async(prompt)=>{seen.push([id,prompt]);return id+'の出力';})));
  assert.equal((await service.catalog()).prepared,false);init();init();
  const p=project(service,'oss',['first','second','third']);
  assert.throws(()=>service.registerProject({...p,classification:'closed'}));
  assert.throws(()=>service.registerProject({name:'private',classification:'closed',allowed:p.allowed,roles:p.roles}),/許可/);
  assert.throws(()=>service.prepare(p.id,{task:'work',classification:'oss'}));
  const {id}=service.prepare(p.id,{task:'合成の依頼'}),{digest}=service.view(id);
  assert.deepEqual(seen,[]);
  await assert.rejects(service.approve(id,{digest:'incorrect'}));
  service.registerConnection({id:'third',previous:['oss'],classifications:['closed']});
  await assert.rejects(service.approve(id,{digest}),/許可/);
  service.registerConnection({id:'third',previous:['closed'],classifications:['oss','closed']});
  await assert.rejects(service.approve(id,{digest}),/設定が変わりました/);
  const current=service.prepare(p.id,{task:'再確認後の依頼'}),currentDigest=service.view(current.id).digest;
  c.u('insert into slot values(1,?)','legacy-attempt');
  await assert.rejects(service.approve(current.id,{digest:currentDigest}),/実行枠/);
  c.u('delete from slot where a=?','legacy-attempt');
  const approvals=await Promise.allSettled([service.approve(current.id,{digest:currentDigest}),service.approve(current.id,{digest:currentDigest})]);
  assert.equal(approvals.filter(x=>x.status==='fulfilled').length,1);
  const run=await terminal(service,current.id);
  assert.equal(run.state,'completed');assert.deepEqual(seen.map(x=>x[0]),['first','second','third']);
  assert.match(seen[1][1],/firstの出力/);assert.match(seen[2][1],/secondの出力/);
  assert.equal(c.q('select count(*) n from slot').n,0);
  assert.ok(service.list(p.id).runs.some(x=>x.id===id));
  await assert.rejects(service.approve(id,{digest}));
});
test('closed-source route revocation between roles prevents sending previous output',async t=>{
  let entered,finish;const started=new Promise(r=>entered=r),wait=new Promise(r=>finish=r);
  const {c,service,init}=setup(t,[mock('own',async()=>{entered();await wait;return 'closed output';}),mock('other',()=>assert.fail('revoked destination called'))]);
  init();const p=project(service,'closed',['own','other']),{id}=service.prepare(p.id,{task:'private test'});
  await service.approve(id,{digest:service.view(id).digest});await started;
  service.registerConnection({id:'other',previous:['closed'],classifications:['oss']});finish();
  const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.equal(run.stages[0].state,'collected');assert.equal(run.stages[0].output,undefined);assert.equal(run.stages[1].state,'waiting');
  assert.equal(c.q('select count(*) n from slot').n,0);
  assert.ok(!c.q('select body from jobs where id=?',id).body.includes('private test'));
});
test('provider failure after dispatch is held and retains the shared slot',async t=>{
  let calls=0;const {c,service,init}=setup(t,[mock('fail',()=>{calls++;throw Error('private provider detail');})]);init();
  const p=project(service,'closed',['fail']),{id}=service.prepare(p.id,{task:'fixture'});
  await service.approve(id,{digest:service.view(id).digest});const run=await terminal(service,id);
  assert.equal(run.state,'held');assert.equal(run.stages[0].state,'unknown');assert.equal(calls,1);
  assert.equal(c.q('select count(*) n from slot').n,1);assert.ok(!JSON.stringify(run).includes('private provider detail'));
  service.recoverInterrupted();assert.equal(calls,1);
});
test('API and SDK registration use real transport contract; HTTP routes remain authenticated',async t=>{
  const calls=[];const server=createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;calls.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({choices:[{message:{content:'synthetic API reply'},finish_reason:'stop'}]}));
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const {service,init}=setup(t,[mock('sdk',async()=> 'SDK result'),{id:'api-test',label:'test API',kind:'api',destination:'fixture',billing:'local',version:'1',model:'test',models:['test','other-test'],url:'http://127.0.0.1:'+server.address().port+'/chat/completions'}]);init();
  const p=project(service,'closed',['sdk','api-test']);service.setModels(p.id,{roleModels:{planner:null,worker:'other-test',reviewer:null},previous:p.roleModels});const {id}=service.prepare(p.id,{task:'local text only'});
  const host='127.0.0.1:4899',origin='http://'+host;
  const app=appFor(origin,'test',{projectOrchestration:service,state:()=>({})});
  const denied=await app.request(origin+'/api/orchestration/runs/'+id,{headers:{host}});assert.equal(denied.status,401);
  await service.approve(id,{digest:service.view(id).digest});assert.equal((await terminal(service,id)).state,'completed');
  assert.equal(calls.length,1);assert.equal(calls[0].model,'other-test');assert.match(calls[0].messages[0].content,/SDK result/);
});

test('role models are validated, pinned per run, and delivered to registered SDKs',async t=>{
  const seen=[],entry={...mock('sdk-models',async(_p,ctx)=>{seen.push(ctx.model);return 'ok';}),model:'base',models:['base','large']};
  const {service,c,init,connections}=setup(t,[entry]);init();
  const p=project(service,'oss',[entry.id]),base={planner:'base',worker:'base',reviewer:'base'};
  assert.deepEqual(p.roleModels,base);
  const before=service.prepare(p.id,{task:'before'}).id;
  const changed={...base,worker:'large'};
  assert.throws(()=>service.setModels(p.id,{previous:base,roleModels:{...base,worker:'not-registered'}}));
  service.setModels(p.id,{previous:base,roleModels:changed});
  assert.throws(()=>service.setModels(p.id,{previous:base,roleModels:base}),/別の画面/);
  assert.deepEqual(service.view(before).stages.map(s=>s.model),Object.values(base));
  const after=service.prepare(p.id,{task:'after'}).id;
  const digest=service.view(after).digest;
  assert.deepEqual(service.view(after).stages.map(s=>s.model),Object.values(changed));
  connections.get(entry.id).models=['base'];await assert.rejects(service.approve(after,{digest}),/モデル/);assert.deepEqual(seen,[]);
  connections.get(entry.id).models=['base','large'];await service.approve(after,{digest});await terminal(service,after);
  assert.deepEqual(seen,Object.values(changed));
  const legacy={...p};delete legacy.roleModels;c.u('update orch_projects set data=? where id=?',JSON.stringify(legacy),p.id);
  assert.deepEqual(service.view(service.prepare(p.id,{task:'old project'}).id).stages.map(s=>s.model),Object.values(base));
  assert.deepEqual(service.setModels(p.id,{previous:null,roleModels:changed}).roleModels,changed);
});

test('project registration binds an existing folder or creates exactly one new folder after validation',t=>{
  const {c,connections,init}=setup(t,[mock('own',async()=> 'ok')]);init();
  const root=mkdtempSync(join(tmpdir(),'lord-project-root-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const service=projectOrchestration(c,connections,projectFolders(root));
  service.registerConnection({id:'own',previous:[],classifications:['closed']});
  const base={name:'folder test',classification:'closed',allowed:['own'],roles:{planner:'own',worker:'own',reviewer:'own'}};
  mkdirSync(join(root,'既存'));writeFileSync(join(root,'既存','keep.txt'),'original');
  const existing=service.registerProject({...base,folder:{mode:'existing',path:'既存'}});
  assert.equal(existing.folder.path,'既存');assert.equal(readFileSync(join(root,'既存','keep.txt'),'utf8'),'original');
  const created=service.registerProject({...base,folder:{mode:'new',path:'既存/新規'}});
  assert.equal(created.folder.path,'既存/新規');assert.ok(existsSync(join(root,'既存','新規')));
  const count=()=>c.q('select count(*) n from orch_projects').n;
  assert.throws(()=>service.registerProject({...base,folder:{mode:'new',path:'既存'}}));assert.equal(count(),2);
  assert.throws(()=>service.registerProject({...base,classification:'oss',folder:{mode:'new',path:'forbidden'}}));assert.ok(!existsSync(join(root,'forbidden')));
  c.db.exec("create trigger fail_project before insert on orch_projects begin select raise(abort,'test rollback');end");
  assert.throws(()=>service.registerProject({...base,folder:{mode:'new',path:'rollback'}}));assert.ok(!existsSync(join(root,'rollback')));assert.equal(count(),2);
});

test('trusted project reads and edits its own files only after approval, and keeps an operation record',async t=>{
  const root=mkdtempSync(join(tmpdir(),'lord-trust-run-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'repo'));writeFileSync(join(root,'repo','README.md'),'original');
  let readingOnly=false;
  const adapter=mock('agent',async prompt=>{
    const h=JSON.parse(prompt.split('\n').at(-1));
    const worker=prompt.startsWith('担当: 実装');
    if(!h.length)return JSON.stringify({action:'list',path:''});
    if(h.length===1)return JSON.stringify({action:'read',path:'README.md'});
    if(worker&&h.length===2)return JSON.stringify({action:'write',path:'README.md',before:h.at(-1).result.digest,content:'edited'});
    if(worker&&h.length===3){assert.equal(!!h.at(-1).result.error,readingOnly);}
    if(!worker&&prompt.startsWith('担当: 独立')&&!readingOnly)assert.equal(h.at(-1).result.content,'edited');
    return JSON.stringify({action:'done',output:'finished'});
  });
  const {c,connections,init}=setup(t,[adapter]);init();
  const service=projectOrchestration(c,connections,projectFolders(root));
  const p=project(service,'closed',['agent']);
  assert.throws(()=>service.prepare(p.id,{task:'test',folderAccess:'edit',expectedFolderBinding:null}),error=>error.status===403&&/信頼/.test(error.message));
  const folder={mode:'existing',path:'repo',trusted:true};
  const bound=service.setFolder(p.id,{folder,previous:null}).folder;
  assert.throws(()=>service.setFolder(p.id,{folder:null,previous:null}),/登録先/);
  assert.throws(()=>service.prepare(p.id,{task:'stale binding',folderAccess:'edit',expectedFolderBinding:null}),error=>error.status===409&&error.details?.currentFolderBinding===bound.bindingId);
  assert.throws(()=>service.prepare(p.id,{task:'missing binding',folderAccess:'edit'}),error=>error.status===409&&error.details?.currentFolderBinding===bound.bindingId);
  assert.equal(service.list(p.id).runs.length,0,'a stale folder binding must not save a draft');
  const id=service.prepare(p.id,{task:'edit fixture',folderAccess:'edit',expectedFolderBinding:bound.bindingId}).id;
  assert.equal(readFileSync(join(root,'repo','README.md'),'utf8'),'original');
  await service.approve(id,{digest:service.view(id).digest});
  let run=await terminal(service,id);assert.equal(run.state,'completed');assert.equal(readFileSync(join(root,'repo','README.md'),'utf8'),'edited');
  assert.deepEqual(run.fileOperations.filter(o=>o.action==='updated').map(o=>o.role),['worker']);
  readingOnly=true;
  const read=service.prepare(p.id,{task:'read fixture',folderAccess:'read',expectedFolderBinding:bound.bindingId}).id;
  await service.approve(read,{digest:service.view(read).digest});run=await terminal(service,read);
  assert.equal(run.state,'completed');assert.ok(!run.fileOperations.some(o=>o.action==='updated'));
  const stale=service.prepare(p.id,{task:'stale',folderAccess:'edit',expectedFolderBinding:bound.bindingId}).id;
  service.setFolder(p.id,{folder:null,previous:bound.bindingId});
  await assert.rejects(service.approve(stale,{digest:service.view(stale).digest}),/信頼設定/);
  assert.ok(existsSync(join(root,'repo','README.md')));
});
test('trust revoked during an adapter call prevents reading or writing on its return',async t=>{
  let release,send;const started=new Promise(r=>send=r),wait=new Promise(r=>release=r);
  const {c,connections,init}=setup(t,[mock('agent',async()=>{send();await wait;return '{"action":"write","path":"oops.txt","before":null,"content":"no"}';})]);init();
  const root=mkdtempSync(join(tmpdir(),'lord-trust-revoke-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const service=projectOrchestration(c,connections,projectFolders(root)),p=project(service,'oss',['agent']);
  const f=service.setFolder(p.id,{folder:{mode:'new',path:'test',trusted:true},previous:null}).folder;
  const {id}=service.prepare(p.id,{task:'test',folderAccess:'edit',expectedFolderBinding:f.bindingId});await service.approve(id,{digest:service.view(id).digest});
  await started;service.setFolder(p.id,{folder:null,previous:f.bindingId});release();
  const r=await terminal(service,id);assert.equal(r.state,'held');assert.deepEqual(r.fileOperations,[]);
  assert.ok(!existsSync(join(root,'test','oops.txt')));assert.equal(c.q('select count(*) n from slot').n,0);
});

test('per-stage grants show exact recipient, shared inputs, expiry, and gate mediated file operations',async t=>{
  const root=mkdtempSync(join(tmpdir(),'lord-stage-grants-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'repo'));writeFileSync(join(root,'repo','README.md'),'original');
  const calls=[];let workerCalls=0,reviewerCalls=0;
  const adapter=mock('agent',async prompt=>{
    calls.push(prompt);
    if(prompt.startsWith('担当: 計画'))return 'plan';
    if(prompt.startsWith('担当: 実装'))return JSON.stringify(workerCalls++===0?{action:'list',path:''}:{action:'done',output:'worker'});
    if(prompt.startsWith('担当: 独立'))return JSON.stringify(reviewerCalls++===0?{action:'list',path:''}:{action:'done',output:'review'});
    return 'unexpected';
  });
  const {c,connections,init}=setup(t,[adapter]);init();
  const service=projectOrchestration(c,connections,projectFolders(root)),p=project(service,'oss',['agent']);
  const bound=service.setFolder(p.id,{folder:{mode:'existing',path:'repo',trusted:true},previous:null}).folder;
  assert.throws(()=>service.prepare(p.id,{task:'bad',stageAccess:{planner:'edit',worker:'read',reviewer:'none'}}));
  assert.throws(()=>service.prepare(p.id,{task:'bad',stageAccess:{planner:'none',worker:'read',reviewer:'none'}}));
  const noAccess=service.prepare(p.id,{task:'no folder access',stageAccess:{planner:'none',worker:'none',reviewer:'none'}});
  assert.deepEqual(service.view(noAccess.id).stages.map(stage=>stage.permission.target),['なし','なし','なし']);
  const {id}=service.prepare(p.id,{task:'stage scope',folderAccess:'edit',stageAccess:{planner:'none',worker:'edit',reviewer:'read'},expectedFolderBinding:bound.bindingId});
  const before=service.view(id),[planner,worker,reviewer]=before.stages;
  assert.deepEqual(planner.permission,{target:'なし',operations:[],shares:['依頼本文'],recipient:'agent / fixture:agent',expires:before.due});
  assert.ok(worker.permission.operations.every(x=>x.startsWith('LORD経由')));
  assert.ok(worker.permission.shares.includes('LORD経由の一覧・読み取り結果・操作結果'));
  assert.ok(reviewer.permission.shares.some(x=>x.includes('フォルダ由来の抜粋を含む場合があります')));
  assert.equal(before.versionedPermissions,true);
  await service.approve(id,{digest:before.digest});
  const run=await terminal(service,id);assert.equal(run.state,'completed',JSON.stringify(run));
  assert.deepEqual(run.fileOperations.map(op=>[op.role,op.action]).sort(),[['reviewer','list'],['worker','list']]);
  assert.match(calls[0],/"task":"stage scope"/);assert.doesNotMatch(calls[0],/README\.md|original/);
  assert.match(calls[2],/plan/);
});
test('assignment changes invalidate earlier grants after restoration while no-op saves retain them',async t=>{
  const {service,init}=setup(t,[mock('agent',async()=> 'ok'),mock('other',async()=> 'other')]);init();
  const p=project(service,'oss',['agent','other']);
  const noOp=service.prepare(p.id,{task:'noop'}),previous={roles:p.roles,roleModels:p.roleModels,allowed:p.allowed};
  service.setRouting(p.id,{...previous,previous});
  await service.approve(noOp.id,{digest:service.view(noOp.id).digest});assert.equal((await terminal(service,noOp.id)).state,'completed');
  const stale=service.prepare(p.id,{task:'stale assignment'}),digest=service.view(stale.id).digest;
  const changedRoles={...p.roles,worker:'agent'};
  service.setRouting(p.id,{roles:changedRoles,roleModels:p.roleModels,allowed:p.allowed,previous});
  service.setRouting(p.id,{roles:p.roles,roleModels:p.roleModels,allowed:p.allowed,previous:{roles:changedRoles,roleModels:p.roleModels,allowed:p.allowed}});
  await assert.rejects(service.approve(stale.id,{digest}),/設定が変わりました/);
});
test('history identifies runs using bounded single-line previews scoped to the project',t=>{
  const {service,init}=setup(t,[mock('history',async()=> 'fixture')]);init();
  const p=project(service,'closed',['history']);
  const other=service.registerProject({name:'another',classification:'closed',allowed:p.allowed,roles:p.roles});
  service.prepare(other.id,{task:'別件'});
  const text='本文\n\t'+ '😀'.repeat(64)+'非公開の末尾';
  const {id}=service.prepare(p.id,{task:text});
  const [row,...rest]=service.list(p.id).runs;
  assert.equal(rest.length,0);assert.equal(row.id,id);assert.equal(row.taskPreview,'本文 '+'😀'.repeat(61)+'…');
  assert.equal(row.due,service.view(id).due);assert.equal(service.view(id).task,text);
  assert.ok(!Object.hasOwn(row,'task'));assert.ok(!JSON.stringify(row).includes('非公開の末尾'));
});

test('optional instruction stage delivers its own model output to the worker, leaves old runs intact',async t=>{
  const calls=[];
  const stub=id=>({...mock(id,async(prompt,{model})=>{
    const input=JSON.parse(prompt.split('\n').at(-1));
    calls.push({id,model,input});
    return id+' result '+calls.length;
  }),models:['small','large'],model:'small'});
  const {service,init}=setup(t,['plan-fixture','codex-fixture','devin-fixture'].map(stub));init();
  const p=project(service,'closed',['plan-fixture','codex-fixture','devin-fixture']);
  const original=service.prepare(p.id,{task:'original contract'}).id;
  const previous={roles:p.roles,allowed:p.allowed,roleModels:p.roleModels};
  const roles={planner:'plan-fixture',instructor:'codex-fixture',worker:'devin-fixture',reviewer:'plan-fixture'};
  const roleModels={planner:'small',instructor:'large',worker:'small',reviewer:'large'};
  const body={previous,allowed:p.allowed,roles,roleModels};
  assert.throws(()=>service.setRouting(p.id,{...body,allowed:['plan-fixture','devin-fixture']}),/許可/);
  service.setRouting(p.id,body);
  assert.throws(()=>service.setRouting(p.id,body),/別の画面/);
  assert.deepEqual(service.view(original).stages.map(s=>s.role),['planner','worker','reviewer']);
  const next=service.prepare(p.id,{task:'split'}).id;
  assert.deepEqual(service.view(next).stages.map(s=>s.role),['planner','instructor','worker','reviewer']);
  await service.approve(next,{digest:service.view(next).digest});
  assert.equal((await terminal(service,next)).state,'completed');
  assert.deepEqual(calls.map(c=>[c.id,c.model]),Object.keys(roles).map(role=>[roles[role],roleModels[role]]));
  assert.equal(calls[2].input.previous[1].role,'instructor');
  assert.equal(calls[2].input.previous[1].output,'codex-fixture result 2');
  assert.equal(calls[3].input.previous[2].output,'devin-fixture result 3');
  const registered=service.registerProject({name:'four',classification:'closed',allowed:p.allowed,roles,roleModels});
  assert.equal(service.view(service.prepare(registered.id,{task:'new'}).id).stages.length,4);
});

test('project access defaults persist, compare previous state and follow folder and recipient changes', async t=>{
  const root=mkdtempSync(join(tmpdir(),'lord-project-access-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {c,connections,init}=setup(t,[{...mock('own',()=>assert.fail('unexpected invocation')),model:'base',models:['base','other']}]);init();
  const service=projectOrchestration(c,connections,projectFolders(root));
  service.registerConnection({id:'own',previous:[],classifications:['closed']});
  const roles={planner:'own',instructor:'own',worker:'own',reviewer:'own'};
  const p=service.registerProject({name:'project',classification:'closed',allowed:['own'],roles,folder:{mode:'new',path:'first',trusted:true}});
  const defaults={planner:'none',instructor:'none',worker:'edit',reviewer:'read'};
  const save={expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:0,previous:null,stageAccess:defaults};
  assert.throws(()=>service.setAccessDefaults(p.id,{...save,stageAccess:{...defaults,instructor:'edit'}}),/権限/);
  const id=service.prepare(p.id,{task:'sealed draft',folderAccess:'edit',stageAccess:defaults,expectedPermissionGeneration:0,expectedFolderBinding:p.folder.bindingId}).id;
  const before=service.view(id);
  assert.deepEqual(service.setAccessDefaults(p.id,save).stageAccessDefaults,defaults);
  assert.equal(service.view(id).state,'draft');
  assert.deepEqual(service.view(id).stages,before.stages);
  assert.equal(service.view(id).digest,before.digest);

  assert.deepEqual((await service.catalog()).projects.find(x=>x.id===p.id).stageAccessDefaults,defaults);
  assert.throws(()=>service.setAccessDefaults(p.id,save),/変わり/);
  const changed=service.setModels(p.id,{previous:p.roleModels,roleModels:{...p.roleModels,worker:'other'}});
  assert.deepEqual(changed.stageAccessDefaults,{...defaults,worker:'none'});
  assert.throws(()=>service.prepare(p.id,{task:'stale',expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:0,folderAccess:'edit',stageAccess:defaults}),/担当/);
  assert.throws(()=>service.setAccessDefaults(p.id,{...save,previous:changed.stageAccessDefaults}),/担当/);
  const rebound=service.setFolder(p.id,{previous:p.folder.bindingId,folder:{mode:'new',path:'second',trusted:true}});
  assert.equal(rebound.stageAccessDefaults,undefined);
  assert.throws(()=>service.setAccessDefaults(p.id,save),/フォルダ/);
});
test('held previews use evidence, suppress private causes and never trust a free-form stop code',t=>{
  const {c,service,init}=setup(t,[mock('hold-why',()=>assert.fail('read only'))]);
  init();
  const p=project(service,'closed',['hold-why']);
  const id=service.prepare(p.id,{task:'visible sample'}).id;
  const page=()=>service.listPage({query:'sample',offset:0}).runs[0];
  assert.equal(page().hold,undefined);
  c.u("update jobs set state='held' where id=?",id);
  c.u("update orch_runs set reason='call-limit' where id=?",id);
  assert.deepEqual(page().hold,{code:'unclassified'});
  c.u("insert into attempts(a,j,p,state,proof) values('first',?,'planner','rejected',?)",id,
    JSON.stringify({goalReplyError:'invalid-json',diagnostic:'private-output'}));
  c.u("insert into orch_stages(run,role,attempt) values(?,'planner','first')",id);
  assert.deepEqual(page().hold,{role:'planner',code:'reply-rejected'});
  assert.doesNotMatch(JSON.stringify(page()),/private-output|invalid-json|call-limit|proof|diagnostic/);
  c.u("update attempts set state='unknown',proof=? where a='first'",JSON.stringify({dispatches:[{state:'contact'}]}));
  c.u("insert into attempts(a,j,p,state,proof) values('second',?,'worker','rejected',?)",id,
    JSON.stringify({spendingStop:{code:'quota-exhausted'}}));
  c.u("insert into orch_stages(run,role,attempt) values(?,'worker','second')",id);
  assert.deepEqual(page().hold,{role:'planner',code:'result-unconfirmed'});
  assert.equal(c.q('select count(*) n from attempts').n,2);
});

test('request groups agree with their pages, follow the deadline and keep the home view small',t=>{
  const {c,service,init}=setup(t,[mock('group-fixture',async()=>assert.fail('listing must not invoke a provider'))]);
  assert.deepEqual(service.overview(),{counts:null,parallel:null,waiting:[],running:[],finished:[],projects:[]});
  assert.equal(service.listPage({offset:0,query:'',state:''}).counts,null);
  init();
  const one=project(service,'closed',['group-fixture']),two=service.registerProject({name:'二つ目',classification:'closed',allowed:one.allowed,roles:one.roles});
  const ids=[];for(let i=0;i<24;i++)ids.push(service.prepare(i%2?two.id:one.id,{task:(i<12?'甲':'乙')+' '+'文'.repeat(80)+' SECRET-TAIL '+i}).id);
  const set=(id,state,due)=>c.u('update jobs set state=?,due=coalesce(?,due) where id=?',state,due??null,id);
  set(ids[0],'held');set(ids[1],'completed');set(ids[2],'running');set(ids[3],'draft',Date.now()-1000);
  const counts=service.listPage({offset:0,query:'',state:''}).counts;
  assert.deepEqual(counts,{total:24,waiting:20,expired:1,running:1,held:1,completed:1});
  for(const [state,id] of [['held',ids[0]],['completed',ids[1]],['running',ids[2]],['expired',ids[3]]])
    assert.deepEqual(service.listPage({offset:0,query:'',state}).runs.map(run=>run.id),[id],state);
  const waiting=[0,5,10,15].flatMap(offset=>service.listPage({offset,query:'',state:'waiting'}).runs.map(run=>run.id));
  assert.deepEqual(waiting,service.listPage({offset:0,query:'',state:'waiting',limit:20}).runs.map(run=>run.id));assert.equal(new Set(waiting).size,20);
  const searched=service.listPage({offset:0,query:'甲',state:'waiting',limit:20});
  assert.equal(searched.total,8);assert.deepEqual(searched.counts,{total:12,waiting:8,expired:1,running:1,held:1,completed:1},'tabs count within the search');
  const anchored=service.listPage({offset:0,query:'',state:'waiting',anchorRunId:ids[4]});
  assert.equal(anchored.anchorFound,true);assert.ok(anchored.runs.some(run=>run.id===ids[4]));
  assert.equal(service.listPage({offset:0,query:'',state:'held',anchorRunId:ids[4]}).anchorFound,false);
  for(const bad of [{state:'draft'},{state:"held' or 1=1"},{state:null},{state:'toString'},{limit:50},{limit:'5'},{other:1}])assert.throws(()=>service.listPage({offset:0,query:'',...bad}),/検索条件/);
  const home=service.overview();
  assert.deepEqual(home.counts,counts);assert.equal(home.waiting.length,5);assert.deepEqual(home.running.map(run=>run.id),[ids[2]]);
  assert.deepEqual(new Set(home.finished.map(run=>run.id)),new Set([ids[0],ids[1]]));
  assert.deepEqual(new Set(home.projects.map(item=>item.id)),new Set([one.id,two.id]));
  assert.equal(home.parallel.used,0);
  assert.deepEqual(home.waiting.map(run=>run.due),home.waiting.map(run=>run.due).toSorted((a,b)=>a-b),'the nearest deadline comes first');
  // The first request finishes last. Only a leased run records when it stopped.
  c.u('update orch_runs set created=created-3600000');
  const now=Date.now(),leased=(id,at)=>{c.u("update orch_runs set contract=json_set(contract,'$.executionLeaseMs',86400000) where id=?",id);c.u("update jobs set state='completed',approvedAt=?,due=? where id=?",at-5000,at,id);};
  assert.equal(home.finished.find(run=>run.id===ids[0]).endedAt,undefined);
  for(let i=5;i<11;i++)leased(ids[i],now-60_000*i);
  leased(ids[4],now-1000);
  const finished=service.overview().finished;
  assert.equal(finished[0].id,ids[4]);assert.equal(finished[0].endedAt,now-1000);assert.equal(finished.length,5);
  // Withdraw a running request, then let its last call end without a known result.
  const gone=ids[11],at=Date.now();
  c.u("update orch_runs set contract=json_set(contract,'$.executionLeaseMs',86400000),reason=? where id=?",revokedReason,gone);
  c.u("update jobs set state='running',approval='x',approvedAt=?,due=? where id=?",at-5000,at+86400000,gone);
  c.u('update jobs set approval=null where id=?',gone);
  const withdrawn=c.q('select due from jobs where id=?',gone).due;assert.ok(withdrawn>=at&&withdrawn<at+60_000);
  c.u("insert into attempts(a,j,p,state,proof) values('gone',?,'worker','unknown','{}')",gone);c.u("insert into orch_stages(run,role,attempt) values(?,'worker','gone')",gone);
  c.u("update jobs set state='held' where id=?",gone);
  const row=service.overview().finished[0];
  assert.deepEqual([row.id,row.endedAt,row.revoked,row.hold.code],[gone,withdrawn,true,'result-unconfirmed']);
  assert.ok(finished.every(run=>!Object.hasOwn(run,'revoked')));
  assert.doesNotMatch(JSON.stringify([home,searched]),/SECRET-TAIL/);
});

test('request list pages across projects and searches full text without returning private tails',t=>{
  const {service,init}=setup(t,[mock('list-fixture',async()=>assert.fail('listing must not invoke a provider'))]);
  assert.deepEqual(service.listPage({offset:0,query:''}),{total:0,runs:[]});
  init();
  const first=project(service,'closed',['list-fixture']);
  const second=service.registerProject({name:'Another project',classification:'closed',allowed:first.allowed,roles:first.roles});
  const oldest=service.prepare(first.id,{task:'最初 '+ 'あ'.repeat(70)+'END-NEEDLE'}).id;
  for(let i=1;i<=6;i++)service.prepare(second.id,{task:'次の依頼 '+i});
  const page=service.listPage({offset:0,query:''}),tail=service.listPage({offset:5,query:''});
  assert.equal(page.total,7);assert.equal(page.runs.length,5);assert.equal(tail.runs.length,2);
  assert.equal(new Set([...page.runs,...tail.runs].map(r=>r.id)).size,7);
  const match=service.listPage({offset:0,query:'end-needle'});
  assert.equal(match.total,1);assert.equal(match.runs[0].id,oldest);assert.equal(match.runs[0].projectId,first.id);
  assert.ok(!JSON.stringify(match).includes('END-NEEDLE'));assert.equal(service.listPage({offset:0,query:'another PROJECT'}).total,6);
  assert.equal(service.listPage({offset:0,query:oldest.slice(-10)}).total,1);
  assert.throws(()=>service.listPage({offset:-1,query:''}),/検索条件/);
  assert.throws(()=>service.listPage({offset:0,query:'a'.repeat(121)}),/検索条件/);
});
test('anchored request pages resolve the filtered position and clamp a missing anchor',t=>{
  const {c,service,init}=setup(t,[mock('history',()=>assert.fail('unexpected invocation'))]);
  const anchored=(anchorRunId,query='',offset=0)=>service.listPage({anchorRunId,query,offset});
  const empty={total:0,runs:[],resolvedOffset:0,anchorFound:false};
  assert.deepEqual(anchored('missing','',30),empty);
  init();
  const p=project(service,'closed',['history']);
  const anchor=service.prepare(p.id,{task:'a'.repeat(80)+' search-only-tail'}).id;
  for(let i=0;i<23;i++)service.prepare(p.id,{task:i%2?'other':'search-only-tail'});
  c.u('update orch_runs set created=500');
  c.u('update orch_runs set created=499 where rowid=(select max(rowid) from orch_runs)');
  for(const [query,offset,total] of [['',20,24],['SEARCH-ONLY-TAIL',10,13],['fixture',20,24],[anchor,0,1]]){
    const result=anchored(anchor,query);
    assert.deepEqual(result,{...service.listPage({offset,query}),anchorFound:true,resolvedOffset:offset});
    assert.equal(result.total,total);
    const row=result.runs.find(run=>run.id===anchor);
    assert.equal(row.taskPreview,'a'.repeat(64)+'…');
    assert.ok(!Object.hasOwn(row,'task'));
  }
  for(const [query,requested,offset] of [['other',90,10],['other',6,5],['',90,20]]){
    const missing=anchored(query?anchor:'missing',query,requested);
    assert.deepEqual(missing,{...service.listPage({query,offset}),anchorFound:false,resolvedOffset:offset});
  }
  assert.deepEqual(anchored(anchor,'no match',90),empty);
  for(const bad of [null,4,'',' ','x'.repeat(129)])assert.throws(()=>anchored(bad),/検索条件/);
});
test('anchored page keeps its snapshot when another connection inserts between reads',t=>{
  const {c,service,connections,init}=setup(t,[mock('history',()=>assert.fail('unexpected invocation'))]);
  init();
  c.db.exec('pragma journal_mode=WAL');
  const other=new Core(c.root);
  const writer=projectOrchestration(other,connections);
  const p=project(service,'closed',['history']);
  const anchor=service.prepare(p.id,{task:'first'}).id;
  for(let i=0;i<4;i++)service.prepare(p.id,{task:'later'});
  const expected=service.listPage({offset:0,query:''});
  const original=c.q.bind(c);
  let inserted=false;
  c.q=(sql,...args)=>{
    const row=original(sql,...args);
    if(!inserted&&row&&Object.hasOwn(row,'position')){
      writer.prepare(p.id,{task:'arrived during the read'});
      inserted=true;
    }
    return row;
  };
  try{
    assert.deepEqual(service.listPage({offset:0,query:'',anchorRunId:anchor}),{...expected,anchorFound:true,resolvedOffset:0});
    assert.ok(inserted);
    assert.equal(service.listPage({offset:0,query:'',anchorRunId:anchor}).resolvedOffset,5);
  }finally{other.db.close();}
});
