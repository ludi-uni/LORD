import {execFileSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {installNormalProjectPolicy,normalProjectPolicyReady,previousNormalProjectPolicyShapes} from './normal-project-policy.mjs';
import {r22InsertSql,r22TransferSql,r22HoldActiveSql} from './swe2-qualification.mjs';
import {projectFolders} from './project-folders.mjs';
import {workspaceOperationLabels} from './trusted-workspace-stage.mjs';
import {trustedProjectFiles} from './trusted-project-files.mjs';
import {captureCleanupManifest} from './cleanup-git.mjs';
import {parseGoalReview} from './goal-loop.mjs';

const roles={planner:'codex',instructor:'codex',worker:'devin',reviewer:'codex'};
const models={planner:'gpt-6.2-sol',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'};
const access={planner:'none',instructor:'none',worker:'edit',reviewer:'read'};
async function fixture(t,handler){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-normal-project-')),c=new Core(root);
 t.after(()=>{c.db.close();fs.rmSync(root,{recursive:true,force:true})});migrateOrchestration(c);
 c.db.exec("create table b3Chat(id text primary key);create table localRelease(attempt text primary key,at integer,record text);");
 c.u("insert into localRelease values('older-unresolved',0,?)",JSON.stringify({revision:'G7-R2.2/separate'}));
 c.db.exec([r22InsertSql,r22HoldActiveSql,r22TransferSql].join(';'));
 const set=new Map(),calls=[];
 for(const id of ['codex','devin','claude'])set.set(id,{id,label:id,kind:'cli',destination:id==='codex'?'OpenAI / Codex':id==='claude'?'Anthropic / Claude Code':'Cognition / Devin CLI',version:'1',billing:'fixture',models:id==='codex'?[models.planner,'gpt-6.2-astra']:id==='claude'?['opus','sonnet']:['swe-2-medium'],available:()=>true,invoke:async(text,ctx)=>{calls.push({id,text,ctx});return handler?await handler(text,ctx,calls):'OK'}});
 const area=path.join(root,'areas');fs.mkdirSync(area);
 const workspaces={enable:()=>({identity:{dev:'1',ino:'2'},workspace:'fixture-cwd',enabled:true,availableForStart:true}),status:()=>({identity:{dev:'1',ino:'2'},workspace:'fixture-cwd',enabled:true,availableForStart:true}),disable:()=>{}};
 const s=projectOrchestration(c,set,projectFolders(area),undefined,workspaces);
 for(const id of set.keys())s.registerConnection({id,previous:[],classifications:['closed']});
 const project=(name,planner='codex',plannerModel=models.planner)=>s.registerProject({name,classification:'closed',allowed:['codex','devin','claude'],roles:{...roles,planner},roleModels:{...models,planner:plannerModel},folder:{mode:'new',path:name,trusted:true}});
 const p=project('private-app'),other=project('other-app');
 installNormalProjectPolicy(c);installNormalProjectPolicy(c);
 const enable=(id,previous=null)=>s.setNormalPermission(id,{enabled:true,previous});
 const draft=(id=p.id)=>s.prepare(id,{task:'通常のテキストファイルを確認してください。',folderAccess:'edit',stageAccess:access,expectedFolderBinding:(id===p.id?p:other).folder.bindingId}).id;
 const approve=id=>s.approve(id,{digest:s.view(id).digest});
 async function terminal(id){for(let i=0;i<100;i++){const v=s.view(id);if(v.state!=='running')return v;await new Promise(r=>setTimeout(r,10))}throw Error('fixture timed out')}
 return {s,c,p,other,project,enable,draft,approve,terminal,calls};
}
const changeRouting=(s,p,changes={})=>s.setRouting(p.id,{roles:changes.roles??p.roles,roleModels:changes.roleModels??p.roleModels,allowed:changes.allowed??p.allowed,previous:{roles:p.roles,roleModels:p.roleModels,allowed:p.allowed}});
const changeModels=(s,p,roleModels)=>s.setModels(p.id,{roleModels,previous:p.roleModels});
const projectNow=(c,id)=>JSON.parse(c.q('select data from orch_projects where id=?',id).data);
test('only opted-in projects can run newly approved requests; each stage receives its own scope',async t=>{
 const {s,c,p,other,enable,draft,approve,terminal,calls}=await fixture(t);
 const old=draft();await assert.rejects(()=>approve(old));const e=await enable(p.id);
 await assert.rejects(()=>approve(old));await assert.rejects(()=>approve(draft(other.id)));
 for(let i=0;i<2;i++){
  const id=draft();assert.equal(s.view(id).normalPermissionEligible,true);assert.equal(s.view(id).normalPermissionId,e.normalPermissionId);
  await approve(id);assert.equal((await terminal(id)).state,'completed');await assert.rejects(()=>approve(id));
 }
 assert.deepEqual(calls.map(x=>x.id),['codex','codex','devin','codex','codex','codex','devin','codex']);
 assert.equal(calls[2].ctx.normalProjectId,p.id);assert.equal(c.q('select a from slot'),undefined);
});

test('planner may save an explicitly approved plan while other stages retain their own scope',async t=>{
 const plan='docs/implementation-plan.md',body='# 実装計画\n保存済み';let callsSoFar=0;
 const {s,c,p,enable,approve,terminal,calls}=await fixture(t,async()=>{
  callsSoFar++;
  if(callsSoFar===1)return JSON.stringify({action:'mkdir',path:'docs'});
  if(callsSoFar===2)return JSON.stringify({action:'write',path:plan,before:null,content:body});
  if(callsSoFar===3)return JSON.stringify({action:'done',output:'計画書を保存しました'});
  return 'OK';
 });
 enable(p.id);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const id=s.prepare(p.id,{task:'実装計画をdocs/implementation-plan.mdに保存してください',folderAccess:'edit',stageAccess,expectedFolderBinding:p.folder.bindingId}).id;
 await approve(id);const completed=await terminal(id);assert.equal(completed.state,'completed',completed.reason);
 assert.equal(fs.readFileSync(path.join(p.folder.root,p.folder.path,plan),'utf8'),body);
 const planner=c.q("select a.proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='planner'",id);
 assert.deepEqual(JSON.parse(planner.proof).fileOperations.map(x=>x.action),['mkdir-requested','directory-created','write-requested','created','list','list','mkdir-requested','directory-created','planner-record-requested','planner-record-created']);
 const record='docs/lord-plans/'+id+'.md';
 assert.match(fs.readFileSync(path.join(p.folder.root,p.folder.path,record),'utf8'),/実装計画をdocs\/implementation-plan.mdに保存してください/);
 const run=s.view(id);assert.deepEqual(run.stages.find(x=>x.role==='planner').permission.operations,['list','read','mkdir','write'].map(key=>workspaceOperationLabels[key]));
 assert.deepEqual(run.stages.find(x=>x.role==='instructor').permission.operations,[workspaceOperationLabels.list,workspaceOperationLabels.read]);
 assert.equal(calls.length,6);
});

test('planner edits require an explicit stage grant on a normal project; older cap-only requests stay read-only',async t=>{
 const {s,p,enable}=await fixture(t);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const base={task:'計画を作成',folderAccess:'edit',expectedFolderBinding:p.folder.bindingId};
 assert.throws(()=>s.prepare(p.id,{...base,stageAccess}),/権限|通常/);
 assert.throws(()=>s.setAccessDefaults(p.id,{expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:p.permissionGeneration??0,previous:null,stageAccess}),/権限|通常/);
 enable(p.id);
 const older=s.view(s.prepare(p.id,base).id);
 assert.deepEqual(older.stages[0].permission.operations,['LORD経由の一覧取得','LORD経由のファイル読み取り']);
 assert.throws(()=>s.prepare(p.id,{...base,stageAccess:{...stageAccess,reviewer:'edit'}}),/権限/);
});

test('only planner and worker can receive edit access',async t=>{
 const {s,p,enable}=await fixture(t);enable(p.id);
 const bad={planner:'read',instructor:'edit',worker:'edit',reviewer:'read'};
 assert.throws(()=>s.prepare(p.id,{task:'権限確認',folderAccess:'edit',stageAccess:bad,expectedFolderBinding:p.folder.bindingId}),/各工程/);
 const planner={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 assert.throws(()=>s.prepare(p.id,{task:'権限確認',folderAccess:'read',stageAccess:planner,expectedFolderBinding:p.folder.bindingId}),/各工程/);
});

test('file management is explicitly selected for each editing role and frozen per request',async t=>{
 const {s,p,enable}=await fixture(t);
 const enabled=enable(p.id);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const binding={expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration};
 const form={task:'整理',folderAccess:'edit',stageAccess,...binding};
 const before=s.prepare(p.id,form);
 const actions={planner:['rename'],worker:['move','trash','delete']};
 s.setAccessDefaults(p.id,{...binding,previous:null,stageAccess,stageFileActions:actions,previousFileActions:null});
 const id=s.prepare(p.id,{...form,stageFileActions:actions}).id;
 const [plan,instruct,worker,review]=s.view(id).stages;
 assert.ok(plan.permission.operations.includes(workspaceOperationLabels.rename));
 assert.ok(!plan.permission.operations.includes(workspaceOperationLabels.delete));
 for(const action of actions.worker)assert.ok(worker.permission.operations.includes(workspaceOperationLabels[action]));
 for(const stage of [instruct,review,...s.view(before.id).stages,...s.view(s.prepare(p.id,form).id).stages]){
   for(const action of ['move','rename','trash','delete'])assert.ok(!stage.permission.operations.includes(workspaceOperationLabels[action]));
 }
 assert.throws(()=>s.prepare(p.id,{...form,stageAccess:{...stageAccess,planner:'read'},stageFileActions:actions}));
 assert.throws(()=>s.prepare(p.id,{...form,stageFileActions:{...actions,reviewer:['delete']}}));
 assert.throws(()=>s.prepare(p.id,{...form,stageFileActions:{...actions,worker:['exec']}}));
 assert.throws(()=>s.setAccessDefaults(p.id,{...binding,previous:stageAccess,stageAccess,stageFileActions:actions,previousFileActions:null}));
});

test('cleanup status is an explicit read-only goal option and selected cleanup requires worker deletion',async t=>{
 const {s,p,enable}=await fixture(t);
 const enabled=enable(p.id),stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const base={task:'整理状態を確認',goalMode:true,folderAccess:'edit',stageAccess,
   expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration};
 const status=s.view(s.prepare(p.id,{...base,cleanupSelection:{receipts:[],cargoTargets:[]}}).id);
 assert.deepEqual(status.cleanupSelection,{receipts:[],cargoTargets:[]});
 const options=s.cleanupOptions(p.id);
 assert.deepEqual(options.receipts,[]);
 assert.deepEqual(options.cargoTargets.map(item=>item.path),['ui-bakeoff/target']);
 assert.equal(options.cargoTargets[0].eligible,false);
 assert.throws(()=>s.prepare(p.id,{...base,stageFileActions:{planner:[],worker:[]},cleanupSelection:{receipts:['00000000-0000-4000-8000-000000000000'],cargoTargets:[]}}),/完全削除|退避記録/);
});

test('selected cleanup receipt is frozen from a prior audited trash record', {skip:process.platform!=='win32'},async t=>{
 const {s,c,p,enable}=await fixture(t);
 const enabled=enable(p.id);
 fs.mkdirSync(path.join(p.folder.root,p.folder.path,'temp'));
 fs.writeFileSync(path.join(p.folder.root,p.folder.path,'temp','old.txt'),'old');
 const files=trustedProjectFiles(p.folder.root,p.folder.path);
 const staged=files.trash({path:'temp/old.txt',before:files.inspect('temp/old.txt').token});
 const receipt=staged.restoreRef;
 const priorRun='orch-prior-cleanup-'+p.id;
 c.u("insert into jobs(id,state,body) values(?,?,?)",priorRun,'completed','{}');
 c.u('insert into orch_runs(id,project,contract,created) values(?,?,?,?)',priorRun,p.id,
   JSON.stringify({normalPermissionId:enabled.normalPermissionId,folder:p.folder,stageFileActions:{planner:[],worker:['trash']}}),Date.now());
 c.u("insert into attempts(a,j,p,state,proof) values(?,?,?,'verified',?)",'prior-attempt-'+p.id,priorRun,'worker',
   JSON.stringify({fileOperations:[{action:'trashed',path:'temp/old.txt',restoreRef:receipt,restoreDigest:staged.restoreDigest,entry:'file'}]}));
 assert.deepEqual(s.cleanupOptions(p.id).receipts,[{restoreRef:receipt,path:'temp/old.txt'}]);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const id=s.prepare(p.id,{task:'退避済み項目を完全削除',goalMode:true,cleanupSelection:{receipts:[receipt],cargoTargets:[]},
   stageFileActions:{planner:[],worker:['delete']},folderAccess:'edit',stageAccess,
   expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 const run=s.view(id);
 assert.deepEqual(run.cleanupSelection,{receipts:[{restoreRef:receipt,path:'temp/old.txt'}],cargoTargets:[]});
 assert.ok(run.stages.find(stage=>stage.role==='worker').permission.operations.includes(workspaceOperationLabels.delete));
 assert.throws(()=>s.prepare(p.id,{task:'bad cleanup',goalMode:true,cleanupSelection:{receipts:['22222222-2222-4222-8222-222222222222'],cargoTargets:[]},
   stageFileActions:{planner:[],worker:['delete']},folderAccess:'edit',stageAccess,
   expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}),/退避記録/);
});

test('selected cleanup runs through worker actions and independent Git/receipt verification',{skip:process.platform!=='win32'},async t=>{
 let worker=0,reviewer=0,receipt;
 const {s,c,p,enable,approve,terminal}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'clean',description:'選択した生成物と退避物を削除し除外規則を確認',requiredOperations:['cleanup-status','purge-trash','clean-cargo','ignore-temp'],evidence:'cleanup'}],capabilities:['cleanup-status','purge-trash','clean-cargo','ignore-temp'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return '選択対象を整理';
   if(prompt.startsWith('担当: 実装')){
     return JSON.stringify([{action:'purge-trash',restoreRef:receipt},{action:'clean-cargo',path:'ui-bakeoff/target'},{action:'ignore-temp'},{action:'done',output:'完了報告'}][worker++]);
   }
   if(++reviewer===1)return JSON.stringify({action:'cleanup-status'});
   const status=JSON.parse(prompt.split('\n').at(-1)).at(-1).result;
   assert.equal(status.report.summary.git.ignore.temp.ignored,true);
   assert.equal(status.report.summary.receipts[0].status,'purged');
   assert.equal(status.report.summary.cargoTargets[0].exists,false);
   return JSON.stringify({action:'goal-review',criteria:[{id:'clean',status:'verified',evidence:[status.evidence]}]});
 });
 const root=path.join(p.folder.root,p.folder.path),target=path.join(root,'ui-bakeoff','target','debug');
 fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'output.d'),'generated');
 fs.writeFileSync(path.join(root,'ui-bakeoff','Cargo.toml'),'[workspace]\nmembers = ["slint"]\n');
 fs.writeFileSync(path.join(root,'ui-bakeoff','.gitignore'),'target/\n');
 const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'ignore'});git('init');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture');
 fs.writeFileSync(path.join(root,'retired.txt'),'old');const files=trustedProjectFiles(p.folder.root,p.folder.path);
 const staged=files.trash({path:'retired.txt',before:files.inspect('retired.txt').token});receipt=staged.restoreRef;
 const enabled=enable(p.id),prior='prior-'+p.id;
 c.u("insert into jobs(id,state,body) values(?,'completed','{}')",prior);c.u('insert into orch_runs(id,project,contract,created) values(?,?,?,?)',prior,p.id,JSON.stringify({normalPermissionId:enabled.normalPermissionId,folder:p.folder,stageFileActions:{worker:['trash']}}),Date.now());
 c.u("insert into attempts(a,j,p,state,proof) values(?,?,'worker','verified',?)",'prior-a-'+p.id,prior,JSON.stringify({fileOperations:[{action:'trashed',path:'retired.txt',restoreRef:receipt,restoreDigest:staged.restoreDigest}]}));
 const options=s.cleanupOptions(p.id);assert.equal(options.cargoTargets[0].eligible,true);assert.equal(options.ignoreTemp.eligible,true);
 const id=s.prepare(p.id,{task:'整理確認',goalMode:true,folderAccess:'edit',stageAccess:access,stageFileActions:{planner:[],worker:['delete']},cleanupSelection:{receipts:[receipt],cargoTargets:['ui-bakeoff/target'],ignoreTemp:true},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);const run=await terminal(id);assert.equal(run.state,'completed',run.reason);assert.equal(run.goalProgress.criteria[0].status,'verified');
 assert.equal(run.cleanupManifestVersion,1);assert.equal(run.cleanupComparison.complete,true);assert.deepEqual(run.cleanupComparison.unexpected,[]);assert.ok(run.cleanupComparison.observedPaths.includes('.gitignore'));
 const reviewerRecord=c.q("select s.output,a.proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='reviewer'",id);
 const proof=JSON.parse(reviewerRecord.proof),cleanup=proof.fileOperations.filter(op=>op.action==='cleanup-status'&&op.complete).map(({path,digest})=>({path,digest}));
 const workerRecord=c.q("select s.output from orch_stages s where s.run=? and s.role='worker'",id);
 const criteria=JSON.parse(c.q('select criteria from orch_goal_runs where run=?',id).criteria);
 assert.equal(parseGoalReview(reviewerRecord.output,{criteria,observedCleanup:cleanup,workerOutput:{role:'worker',digest:createHash('sha256').update(workerRecord.output).digest('hex')}}).criteria[0].status,'verified');
 assert.equal(fs.existsSync(target),false);assert.equal(fs.readFileSync(path.join(root,'.gitignore'),'utf8').trim(),'/temp/');
 assert.deepEqual(s.cleanupOptions(p.id).receipts,[]);
});

test('cleanup baseline holds an unexpected replacement even when the dirty entry count is unchanged',async t=>{
 let calls=0,root;
 const {s,c,p,enable,approve,terminal}=await fixture(t,async prompt=>{
   calls++;
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'report',description:'作業結果を確認',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return JSON.stringify({action:'done',output:'指定ファイルだけを整理'});
   if(prompt.startsWith('担当: 実装'))return JSON.stringify({action:'done',output:'変更なし'});
   fs.unlinkSync(path.join(root,'dirty.txt'));fs.writeFileSync(path.join(root,'replacement.txt'),'external replacement');
   return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}]});
 });
 root=path.join(p.folder.root,p.folder.path);fs.writeFileSync(path.join(root,'README.md'),'baseline');
 const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'ignore'});git('init');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','baseline');
 fs.writeFileSync(path.join(root,'dirty.txt'),'before');
 const enabled=enable(p.id),stageAccess={planner:'read',instructor:'read',worker:'edit',reviewer:'read'};
 const id=s.prepare(p.id,{task:'同数の変更を照合',goalMode:true,folderAccess:'edit',stageAccess,stageFileActions:{planner:[],worker:[]},cleanupSelection:{receipts:[],cargoTargets:[]},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'held',run.reason);assert.equal(run.cleanupComparison.complete,true);assert.deepEqual(run.cleanupComparison.targets,[]);assert.deepEqual(run.cleanupComparison.unexpected.map(x=>x.path),['dirty.txt','replacement.txt']);assert.equal(calls,4);
});

test('cleanup refuses to start when the baseline cannot safely record a protected path',async t=>{
 let calls=0;
 const {s,c,p,enable,approve,terminal}=await fixture(t,async()=>{calls++;return 'must not send';});
 const root=path.join(p.folder.root,p.folder.path);fs.writeFileSync(path.join(root,'README.md'),'baseline');
 const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'ignore'});git('init');git('add','.');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','baseline');
 fs.writeFileSync(path.join(root,'.private-notes'),'do not expose');
 const enabled=enable(p.id),stageAccess={planner:'read',instructor:'read',worker:'edit',reviewer:'read'};
 const preview=s.cleanupOptions(p.id).pathCheck;
 assert.deepEqual(preview,{status:'blocked',protectedCount:1,excludedCount:0,paths:['.private-notes']});
 const id=s.prepare(p.id,{task:'安全な整理前記録',goalMode:true,folderAccess:'edit',stageAccess,stageFileActions:{planner:[],worker:[]},cleanupSelection:{receipts:[],cargoTargets:[]},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'held');assert.match(run.reason,/保護されたパス/);assert.equal(calls,0);assert.equal(c.q('select count(*) n from orch_normal_lanes where run=?',id).n,0);
 assert.equal(c.q('select count(*) n from orch_cleanup_baselines where run=?',id).n,0);
 assert.deepEqual(run.cleanupPathCheck,{phase:'before',...preview});
 assert.doesNotMatch(JSON.stringify(run),/do not expose/);
 assert.doesNotMatch(run.reason,/private-notes/);
 fs.unlinkSync(path.join(root,'.private-notes'));
 assert.equal(s.cleanupOptions(p.id).pathCheck.status,'ok');
 assert.equal(s.view(id).cleanupPathCheck.status,'blocked');
 c.u("update attempts set proof='{}' where j=?",id);
 assert.deepEqual(s.view(id).cleanupPathCheck,{phase:'before',status:'legacy'});
 assert.equal(calls,0);
});

test('normal cleanup skips generated bytecode and never gives blocked paths to a reviewer', {skip:process.platform!=='win32'},async t=>{
 for(const blocked of [false,true]){
  let root,reviewInput;
  const {s,c,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'report',description:'結果の確認',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return '出力のみ';
   if(prompt.startsWith('担当: 実装')){
     fs.writeFileSync(path.join(root,'scripts','__pycache__','test.cpython-312.pyc'),'cache changed');
     if(blocked)fs.writeFileSync(path.join(root,'.private-notes'),'sensitive content');
     return JSON.stringify({action:'done',output:'変更なし'});
   }
   reviewInput=prompt;
   return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}]});
  });
  root=path.join(p.folder.root,p.folder.path);
  const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'ignore'});
  git('init');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','fixture');
  const dir=path.join(root,'scripts','__pycache__');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'test.cpython-312.pyc'),'cache bytes');
  const enabled=enable(p.id);
  assert.equal(s.cleanupOptions(p.id).pathCheck.excludedCount,1);
  const id=s.prepare(p.id,{task:'整理の判定',goalMode:true,folderAccess:'edit',stageAccess:access,cleanupSelection:{receipts:[],cargoTargets:[]},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
  await approve(id);const run=await terminal(id);
  assert.equal(run.state,blocked?'held':'completed',run.reason);
  assert.equal(calls.length,4);
  assert.doesNotMatch(reviewInput,/private-notes|sensitive content|__pycache__|cache bytes|cache changed/);
  assert.equal(run.cleanupComparison.complete,!blocked);
  assert.equal(c.q('select count(*) n from orch_normal_lanes').n,0);
  assert.equal(fs.readFileSync(path.join(dir,'test.cpython-312.pyc'),'utf8'),'cache changed');
  if(blocked){
    assert.deepEqual(run.cleanupPathCheck,{phase:'after',status:'blocked',protectedCount:1,excludedCount:1,paths:['.private-notes']});
    assert.doesNotMatch(JSON.stringify(run.fileOperations),/private-notes|sensitive content/);
  }else assert.equal(run.cleanupPathCheck,undefined);
 }
});

test('only a worker management grant enables inspect in an implementation plan',async t=>{
 const plan={action:'goal-plan',criteria:[{id:'report',description:'対象を確認',evidence:'worker-output',requiredOperations:['inspect']}],capabilities:['inspect'],ownerDecision:{needed:false}};
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async()=>JSON.stringify(plan));
 const enabled=enable(p.id);
 for(const plannerEdit of [false,true]){
   const id=s.prepare(p.id,{task:'権限境界の確認',goalMode:true,folderAccess:'edit',stageAccess:{...access,planner:plannerEdit?'edit':'read',worker:'read'},
     stageFileActions:{planner:plannerEdit?['trash']:[],worker:[]},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
   await approve(id);const run=await terminal(id);assert.equal(run.state,'held');assert.match(run.reason,/承認済みの操作範囲/);
   assert.equal(run.stages.find(stage=>stage.role==='worker').state,'waiting');
 }
 assert.equal(calls.length,2);
});

test('a granted worker trash action lets a goal plan require inspect before retirement', {skip:process.platform!=='win32'},async t=>{
 let workerCalls=0,reviewCalls=0;
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'retired',description:'退避したフォルダが一覧にない',evidence:'list',requiredOperations:['list','inspect','trash']}],capabilities:['list','inspect','trash'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return '確認後に退避する';
   const history=()=>JSON.parse(prompt.split('\n').at(-1));
   if(prompt.startsWith('担当: 実装')){
     if(++workerCalls===1)return JSON.stringify({action:'inspect',path:'retire'});
     if(workerCalls===2)return JSON.stringify({action:'trash',path:'retire',before:history().at(-1).result.token});
     return JSON.stringify({action:'done',output:'退避済み'});
   }
   if(++reviewCalls===1)return JSON.stringify({action:'list',path:'',cursor:0,limit:100});
   const page=history().at(-1).result;
   assert.ok(!page.entries.some(entry=>entry.name==='retire'));
   return JSON.stringify({action:'goal-review',criteria:[{id:'retired',status:'verified',evidence:[page.evidence]}]});
 });
 const enabled=enable(p.id),root=path.join(p.folder.root,p.folder.path);
 fs.mkdirSync(path.join(root,'retire'));
 const id=s.prepare(p.id,{task:'空のフォルダを退避する',goalMode:true,folderAccess:'edit',stageAccess:access,stageFileActions:{planner:[],worker:['trash']},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);
 const run=await terminal(id);
 assert.equal(run.state,'completed',run.reason);
 assert.equal(workerCalls,3);
 assert.ok(calls[0].text.includes('inspect'));
 assert.equal(run.goalProgress.criteria[0].status,'verified');
 assert.equal(fs.existsSync(path.join(root,'retire')),false);
 assert.equal(run.fileOperations.find(operation=>operation.action==='trashed').path,'retire');
});

test('a worker can quarantine a folder and its owner can restore the audited item', {skip:process.platform!=='win32'},async t=>{
 let step=0;
 const {s,p,enable,approve,terminal}=await fixture(t,async prompt=>{
   if(!prompt.startsWith('担当: 実装')||prompt.startsWith('担当: 実装指示'))return 'OK';
   step++;
   if(step===1)return JSON.stringify({action:'inspect',path:'samples'});
   if(step===2){
     const history=JSON.parse(prompt.split('\n').at(-1));
     return JSON.stringify({action:'trash',path:'samples',before:history.at(-1).result.token});
   }
   return JSON.stringify({action:'done',output:'folder retired'});
 });
 const enabled=enable(p.id),root=path.join(p.folder.root,p.folder.path),folder=path.join(root,'samples');
 fs.mkdirSync(folder);fs.writeFileSync(path.join(folder,'demo.txt'),'example');
 const id=s.prepare(p.id,{task:'検証用フォルダを退避',folderAccess:'edit',stageAccess:access,
   stageFileActions:{planner:[],worker:['trash']},expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);
 const run=await terminal(id);
 assert.equal(run.state,'completed',run.reason);assert.equal(fs.existsSync(folder),false);
 const receipt=run.fileOperations.find(op=>op.action==='trashed');
 assert.equal(receipt.path,'samples');assert.match(receipt.restoreDigest,/^[a-f0-9]{64}$/);
 fs.mkdirSync(folder);
 assert.throws(()=>s.restoreFile(id,{restoreRef:receipt.restoreRef}));fs.rmdirSync(folder);
 assert.equal(s.restoreFile(id,{restoreRef:receipt.restoreRef}).restored,true);
 assert.equal(fs.readFileSync(path.join(folder,'demo.txt'),'utf8'),'example');
 assert.equal(s.view(id).fileOperations.find(op=>op.action==='trashed').restored,true);
 assert.equal(s.restoreFile(id,{restoreRef:receipt.restoreRef}).restored,true);
});

test('goal-mode folder rename reaches independent review using the complete root listing', {skip:process.platform!=='win32'},async t=>{
 let workerCalls=0,reviewCalls=0;
 const {s,p,enable,approve,terminal}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'renamed',description:'新しいフォルダ名を照合する',evidence:'list',requiredOperations:['list','rename']}],capabilities:['list','rename'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return 'rename folder';
   const result=()=>JSON.parse(prompt.split('\n').at(-1)).at(-1).result;
   if(prompt.startsWith('担当: 実装')){
     if(++workerCalls===1)return JSON.stringify({action:'inspect',path:'before'});
     if(workerCalls===2)return JSON.stringify({action:'rename',path:'before',to:'after',before:result().token});
     return JSON.stringify({action:'done',output:'renamed'});
   }
   if(++reviewCalls===1)return JSON.stringify({action:'list',path:''});
   const listing=result();assert.ok(listing.entries.some(e=>e.name==='after'));assert.ok(!listing.entries.some(e=>e.name==='before'));
   return JSON.stringify({action:'goal-review',criteria:[{id:'renamed',status:'verified',evidence:[listing.evidence]}]});
 });
 const enabled=enable(p.id);fs.mkdirSync(path.join(p.folder.root,p.folder.path,'before'));
 const id=s.prepare(p.id,{task:'模擬改名',goalMode:true,folderAccess:'edit',stageAccess:access,stageFileActions:{planner:[],worker:['rename']},
    expectedFolderBinding:p.folder.bindingId,expectedPermissionGeneration:enabled.permissionGeneration}).id;
 await approve(id);
 const run=await terminal(id);assert.equal(run.state,'completed',run.reason);
 assert.equal(run.goalProgress.criteria[0].evidence[0].kind,'list');
 const op=run.fileOperations.find(o=>o.action==='renamed');assert.equal(op.path,'before');assert.equal(op.to,'after');
});

test('planner record finds its dedicated folder after a full docs inventory',async t=>{
 let calls=0;const {s,p,enable,approve,terminal}=await fixture(t,async()=>{
  calls++;
  if(calls===1)return JSON.stringify({action:'write',path:'docs/requested.md',before:null,content:'# 手動計画'});
  return 'OK';
 });
 const root=path.join(p.folder.root,p.folder.path);fs.mkdirSync(path.join(root,'docs'));
 for(let index=0;index<130;index++)fs.writeFileSync(path.join(root,'docs','reference-'+index+'.md'),'x');
 enable(p.id);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const id=s.prepare(p.id,{task:'計画を保存',folderAccess:'edit',stageAccess,expectedFolderBinding:p.folder.bindingId}).id;
 await approve(id);assert.equal((await terminal(id)).state,'completed');
 assert.ok(fs.existsSync(path.join(root,'docs/lord-plans',id+'.md')));
});

test('goal planner saves a canonical record only after its goal plan validates',async t=>{
 const requested='docs/requested-plan.md',content='# 要求された計画\n内容';let call=0;
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async()=>{
  call++;
  if(call===1)return JSON.stringify({action:'mkdir',path:'docs'});
  if(call===2)return JSON.stringify({action:'write',path:requested,before:null,content});
  if(call===3)return JSON.stringify({action:'goal-plan',criteria:[{id:'result',description:'実装結果を確認する',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}})+'\n\n実施手順案: 成果を照合する。\n未確認点: テストデータを確認する。';
  if(call===4)return JSON.stringify({action:'done',output:'実装指示'});
  if(call===5)return JSON.stringify({action:'done',output:'実装済み'});
  return JSON.stringify({action:'goal-review',criteria:[{id:'result',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:createHash('sha256').update('実装済み').digest('hex')}]}]});
 });
 enable(p.id);
 const stageAccess={planner:'edit',instructor:'read',worker:'edit',reviewer:'read'};
 const id=s.prepare(p.id,{task:'計画書を保存してから実装する',goalMode:true,folderAccess:'edit',stageAccess,expectedFolderBinding:p.folder.bindingId}).id;
 await approve(id);const completed=await terminal(id);assert.equal(completed.state,'completed',completed.reason+' calls='+JSON.stringify(calls.map(x=>x.text)));
 const root=path.join(p.folder.root,p.folder.path);
 assert.equal(fs.readFileSync(path.join(root,requested),'utf8'),content);
 const record=fs.readFileSync(path.join(root,'docs/lord-plans',id+'.md'),'utf8');
 assert.match(record,/計画書を保存してから実装する/);assert.match(record,/実装結果を確認する/);
 assert.match(record,/## 計画担当の補足\n\n実施手順案: 成果を照合する。\n未確認点: テストデータを確認する。/);
});
test('changing Claude models and roles requires a new grant and approval for the new route',async t=>{
 const {s,c,project,enable,draft,approve,terminal,calls}=await fixture(t);
 const p=project('opus-planner','claude','opus');enable(p.id);
 const makeDraft=()=>s.prepare(p.id,{task:'通常のテキストファイルを確認してください。',folderAccess:'edit',stageAccess:access,expectedFolderBinding:p.folder.bindingId}).id;
 const id=makeDraft();assert.equal(s.view(id).normalPermissionEligible,true);await approve(id);
 assert.equal((await terminal(id)).state,'completed');assert.deepEqual(calls.map(x=>x.id),['claude','codex','devin','codex']);
 assert.equal(calls[0].ctx.model,'opus');assert.equal(calls[2].ctx.normalProjectId,p.id);
 const stale=makeDraft();changeRouting(s,p,{roles:{...p.roles,instructor:'claude'},roleModels:{...p.roleModels,instructor:'sonnet'}});
 assert.equal(s.view(stale).normalPermissionEligible,false);
 enable(p.id);
 await assert.rejects(()=>approve(stale));
 const next=makeDraft();await approve(next);
 assert.equal((await terminal(next)).state,'completed');
 assert.deepEqual(calls.slice(4).map(x=>[x.id,x.ctx.model]),[['claude','opus'],['claude','sonnet'],['devin','swe-2-medium'],['codex','gpt-6.2-sol']]);
 assert.ok(enable(project('sonnet-planner','claude','sonnet').id).normalPermissionId);
 assert.throws(()=>project('unknown-model','claude','not-registered'),/モデル/);
});
test('Claude planner timeout records only safe provisional diagnostics and keeps result unknown',async t=>{
 const {s,c,project,enable,draft,approve,terminal}=await fixture(t,async(_text,ctx)=>{
  if(ctx.onDiagnostic)ctx.onDiagnostic({provider:'claude',event:'started',startedAt:'2026-12-03T00:00:00.000Z',localPid:1234,receivedStructuredFinalResult:false,rawStdout:'secret',prompt:'private',auth:'secret'});
  if(ctx.onDiagnostic)ctx.onDiagnostic({provider:'claude',event:'aborted',localOutcome:'timeout',receivedStructuredFinalResult:false});
  throw Error('timeout fixture');
 });
 const p=project('claude-timeout','claude','opus');enable(p.id);const id=s.prepare(p.id,{task:'通常のテキストファイルを確認してください。',folderAccess:'edit',stageAccess:access,expectedFolderBinding:p.folder.bindingId}).id;await approve(id);const run=await terminal(id);
 assert.equal(run.state,'held');assert.equal(run.reason,'Claude計画の実行が時間切れになりました。結果を照合できないため実行枠を保持しています。診断情報を確認してください。');
 assert.equal(run.stages[0].state,'unknown');assert.ok(c.q('select a from orch_normal_lanes'));
 const attempt=c.q("select attempt from orch_stages where run=? and role='planner'",id).attempt;const proof=JSON.parse(c.q('select proof from attempts where a=?',attempt).proof);
 assert.equal(proof.claudePlannerDiagnostic.localOutcome,'timeout');assert.equal(proof.claudePlannerDiagnostic.localPid,1234);
 assert.equal(proof.claudePlannerDiagnostic.descendantClosure,'unverified');assert.equal(proof.claudePlannerDiagnostic.directChildClosedAt,undefined);
 assert.equal(proof.claudePlannerDiagnostic.rawStdout,undefined);assert.equal(proof.claudePlannerDiagnostic.prompt,undefined);assert.equal(proof.claudePlannerDiagnostic.auth,undefined);
});
test('Claude planner stores only metrics from a matching structured final result',async t=>{
 const {s,c,project,enable,approve,terminal}=await fixture(t,async(_text,ctx)=>{
  if(ctx.onDiagnostic)ctx.onDiagnostic({provider:'claude',event:'closed',localOutcome:'close',exitCode:0,providerSessionId:'session-456',receivedStructuredFinalResult:true,providerModel:'claude-opus-4-6',providerUsage:{input_tokens:17,output_tokens:8},providerReportedCostUsdEstimate:0.03,providerCostLabel:'provider-reported estimate; not verified billed amount',transcript:'discard'});
  return 'plan';
 });
 const p=project('claude-metrics','claude','opus');enable(p.id);const id=s.prepare(p.id,{task:'通常のテキストファイルを確認してください。',folderAccess:'edit',stageAccess:access,expectedFolderBinding:p.folder.bindingId}).id;await approve(id);assert.equal((await terminal(id)).state,'completed');
 const attempt=c.q("select attempt from orch_stages where run=? and role='planner'",id).attempt,proof=JSON.parse(c.q('select proof from attempts where a=?',attempt).proof),diag=proof.claudePlannerDiagnostic;
 assert.ok(Number.isFinite(Date.parse(diag.directChildClosedAt)));assert.equal(diag.descendantClosure,'unverified');
 assert.equal(diag.receivedStructuredFinalResult,true);assert.equal(diag.providerSessionId,'session-456');assert.equal(diag.providerReportedCostUsdEstimate,0.03);assert.equal(diag.transcript,undefined);
});
test('migration preserves legacy Codex grants and revokes a stale Claude grant atomically',async t=>{
 const {c,p,project,enable}=await fixture(t);const grant=enable(p.id),claude=project('stale-claude','claude','opus');
 const stale=projectNow(c,claude.id);stale.normalPermissionId='obsolete-legacy-id';stale.permissionGeneration=4;
 c.u('update orch_projects set data=? where id=?',JSON.stringify(stale),claude.id);
 const previous=previousNormalProjectPolicyShapes();
 c.db.exec(['DROP TRIGGER r22_dialog_slot','DROP TRIGGER r22_no_transfer',previous.dialogSlot,previous.noTransfer].join(';'));
 installNormalProjectPolicy(c);assert.ok(normalProjectPolicyReady(c));
 assert.equal(projectNow(c,p.id).normalPermissionId,grant.normalPermissionId);
 assert.equal(projectNow(c,claude.id).normalPermissionId,undefined);assert.equal(projectNow(c,claude.id).permissionGeneration,5);
});
test('migration rejects an unexpected previous guard and rolls back without altering it',async t=>{
 const {c}=await fixture(t);c.db.exec("DROP TRIGGER r22_dialog_slot; CREATE TRIGGER r22_dialog_slot BEFORE INSERT ON slot BEGIN SELECT RAISE(ABORT,'unexpected'); END");
 const before=c.q("select sql from sqlite_schema where name='r22_dialog_slot'").sql;
 assert.throws(()=>installNormalProjectPolicy(c),/Unknown previous normal permission guard/);
 assert.equal(c.q("select sql from sqlite_schema where name='r22_dialog_slot'").sql,before);assert.ok(!normalProjectPolicyReady(c));
});
test('ordinary folder access is mediated by the grant; reviewer cannot write',async t=>{
 const {s,p,enable,draft,approve,terminal}=await fixture(t,async(text,ctx,calls)=>{
   if(ctx.normalProjectId){
     const count=calls.filter(x=>x.ctx.normalProjectId).length;
     return JSON.stringify(count===1?{action:'write',path:'result.txt',before:null,content:'project test'}:{action:'done',output:'worker done'});
   }
   if(text.startsWith('担当: 独立')){
     const count=calls.filter(x=>x.text.startsWith('担当: 独立')).length;
     if(count===1)return JSON.stringify({action:'write',path:'denied.txt',before:null,content:'no'});
     if(count===2){assert.match(text,/操作できません/);return JSON.stringify({action:'read',path:'result.txt'})}
     assert.match(text,/project test/);return JSON.stringify({action:'done',output:'reviewed'});
   }
   assert.ok(!text.includes('LORDの信頼済みプロジェクトを対象'));return 'text only';
 });
 enable(p.id);const id=draft();await approve(id);const r=await terminal(id);
 assert.equal(r.state,'completed',r.reason);
 assert.deepEqual(r.fileOperations.map(x=>[x.role,x.action]),[['worker','write-requested'],['worker','created'],['reviewer','read']]);
 assert.deepEqual(fs.readdirSync(path.join(p.folder.root,p.folder.path)),['result.txt']);
});
test('revoked permission stops the next send and does not revive after re-enabling',async t=>{
 let entered,reply;const active=new Promise(r=>entered=r),response=new Promise(r=>reply=r);
 const {s,c,p,calls,draft,approve,terminal,enable}=await fixture(t,async()=>{entered();return response});
 const e=enable(p.id);const id=draft(),stale=draft();await approve(id);await active;
 s.setNormalPermission(p.id,{enabled:false,previous:e.normalPermissionId});
 try{assert.ok(c.q('select a from orch_normal_lanes'));assert.ok(!s.view(stale).normalPermissionEligible)}finally{reply('returned')}
 assert.equal((await terminal(id)).state,'held');assert.equal(calls.length,1);assert.equal(c.q('select a from slot'),undefined);
 const next=enable(p.id);assert.notEqual(next.normalPermissionId,e.normalPermissionId);
 await assert.rejects(()=>approve(stale));assert.equal(calls.length,1);
});
test('routing and model changes revoke normal permission until a fresh enable',async t=>{
 for(const change of ['routing','models'])await t.test(change,async t=>{
  const {s,c,p,enable,draft,approve}=await fixture(t);
  const original=enable(p.id),stale=draft();
   if(change==='routing')changeRouting(s,p,{roles:{...p.roles,worker:'codex'},roleModels:{...p.roleModels,worker:'gpt-6.2-sol'}});
  else changeModels(s,p,{...p.roleModels,reviewer:'gpt-6.2-astra'});
  assert.equal(s.view(stale).normalPermissionEligible,false,`${change} change must invalidate existing permission`);
  assert.equal(projectNow(c,p.id).normalPermissionId,undefined,`${change} change must revoke the permission id`);
  await assert.rejects(()=>approve(stale));
  const changed=projectNow(c,p.id);
   if(change==='routing')changeRouting(s,changed,{roles:p.roles,roleModels:p.roleModels});
  else changeModels(s,changed,p.roleModels);
  assert.equal(s.view(stale).normalPermissionEligible,false,'restoring the old configuration must not restore permission');
  const renewed=enable(p.id);
  assert.notEqual(renewed.normalPermissionId,original.normalPermissionId);
  await assert.rejects(()=>approve(stale));
 });
});
test('no-op routing edits and allowed connection reordering preserve normal permission',async t=>{
 const {s,c,p,enable,draft}=await fixture(t);const e=enable(p.id),id=draft();
 changeRouting(s,p,{allowed:[...p.allowed].reverse()});
 assert.equal(projectNow(c,p.id).normalPermissionId,e.normalPermissionId);
 assert.equal(s.view(id).normalPermissionEligible,true);
 changeModels(s,projectNow(c,p.id),p.roleModels);
 assert.equal(projectNow(c,p.id).normalPermissionId,e.normalPermissionId);
 assert.equal(s.view(id).normalPermissionEligible,true);
});
test('routing change during an in-flight send holds safely without starting another stage',async t=>{
 let entered,reply;const active=new Promise(r=>entered=r),response=new Promise(r=>reply=r);
 const {s,c,p,draft,approve,terminal,enable,calls}=await fixture(t,async()=>{entered();return response});
 const e=enable(p.id),id=draft();await approve(id);await active;
 changeRouting(s,p,{roles:{...p.roles,worker:'codex'},roleModels:{...p.roleModels,worker:'gpt-6.2-sol'}});
 assert.ok(c.q('select a from orch_normal_lanes'));
 reply('returned');
 const result=await terminal(id);
 assert.equal(result.state,'held');assert.equal(calls.length,1);assert.equal(calls[0].id,'codex');
 assert.equal(c.q('select a from slot'),undefined);
 assert.notEqual(projectNow(c,p.id).normalPermissionId,e.normalPermissionId);
});
test('transport failure leaves unknown worker and occupied slot',async t=>{
 const {p,c,enable,draft,approve,terminal}=await fixture(t,async(_,ctx)=>{if(ctx.normalProjectId)throw Error('no receipt');return 'plan'});
 enable(p.id);const id=draft();await approve(id);const r=await terminal(id);assert.equal(r.state,'held');
 assert.equal(r.stages[2].state,'unknown');assert.ok(c.q('select a from orch_normal_lanes'));
});
test('different normal projects use configurable lanes while a held lane consumes capacity',async t=>{
 let entered=0,release;const wait=new Promise(resolve=>release=resolve);
 const {s,c,p,other,enable,draft,approve,terminal}=await fixture(t,async(_text,ctx)=>{
   if(ctx.normalProjectId){entered++;if(entered<=2)await wait;}return 'OK';
 });
 enable(p.id);enable(other.id);
 const first=draft(p.id),second=draft(other.id);
 assert.deepEqual(s.parallelStatus(),{limit:1,used:0,active:0,held:0,available:1});
 await approve(first);
 await new Promise(resolve=>setTimeout(resolve,10));
 await assert.rejects(()=>approve(second),/同時実行数/);
 assert.deepEqual(s.setParallelLimit(2),{limit:2,used:1,active:1,held:0,available:1});
 await approve(second);await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(c.q('select count(*) n from orch_normal_lanes').n,2);
 assert.throws(()=>s.setParallelLimit(1),/使用中/);
 release();assert.equal((await terminal(first)).state,'completed');assert.equal((await terminal(second)).state,'completed');
 assert.deepEqual(s.parallelStatus(),{limit:2,used:0,active:0,held:0,available:2});
});
test('ten distinct projects use all configured lanes and the eleventh waits for capacity',async t=>{
 const gates=new Map();let entered=0;
 const {s,p,other,project,enable,draft,approve,terminal}=await fixture(t,async(_text,ctx)=>{
   const gate=gates.get(ctx.normalProjectId);
   if(gate){entered++;await gate.wait;}
   return 'OK';
 });
 const projects=[p,other,...Array.from({length:9},(_,index)=>project('parallel-'+index))];
 for(const item of projects)enable(item.id);
 for(const item of projects){let release;gates.set(item.id,{wait:new Promise(resolve=>release=resolve),release});}
 const draftFor=item=>s.prepare(item.id,{task:'通常のテキストファイルを確認してください。',folderAccess:'edit',stageAccess:access,expectedFolderBinding:item.folder.bindingId}).id;
 assert.deepEqual(s.setParallelLimit(10),{limit:10,used:0,active:0,held:0,available:10});
 assert.throws(()=>s.setParallelLimit(11),/1から10/);
 const firstTen=projects.slice(0,10).map(draftFor);
 const eleventh=draftFor(projects[10]);
 for(const id of firstTen)await approve(id);
 for(let i=0;i<100&&entered<10;i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(entered,10);
 assert.deepEqual(s.parallelStatus(),{limit:10,used:10,active:10,held:0,available:0});
 await assert.rejects(()=>approve(eleventh),/同時実行数/);
 gates.get(projects[0].id).release();assert.equal((await terminal(firstTen[0])).state,'completed');
 assert.deepEqual(s.parallelStatus(),{limit:10,used:9,active:9,held:0,available:1});
 await approve(eleventh);
 for(let i=0;i<100&&entered<11;i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(entered,11);assert.deepEqual(s.parallelStatus(),{limit:10,used:10,active:10,held:0,available:0});
 for(const item of projects.slice(1))gates.get(item.id).release();
 for(const id of [...firstTen.slice(1),eleventh])assert.equal((await terminal(id)).state,'completed');
});
test('unknown normal run retains only its own lane',async t=>{
 const {s,c,p,other,enable,draft,approve,terminal}=await fixture(t,async(_text,ctx)=>{
   if(ctx.normalProjectId===p.id)throw Error('provider outcome unknown');return 'OK';
 });
 enable(p.id);enable(other.id);const failed=draft(p.id),next=draft(other.id);
 await approve(failed);assert.equal((await terminal(failed)).state,'held');
 assert.deepEqual(s.parallelStatus(),{limit:1,used:1,active:0,held:1,available:0});
 await assert.rejects(()=>approve(next),/同時実行数/);s.setParallelLimit(2);await approve(next);
 assert.equal((await terminal(next)).state,'completed');assert.equal(c.q('select count(*) n from orch_normal_lanes').n,1);
});
test('a held project also excludes other registrations for its folder or a child',async t=>{
 const {s,p,enable,draft,approve,terminal}=await fixture(t,async()=>{throw Error('unknown');});
 enable(p.id);s.setParallelLimit(4);
 const first=draft();await approve(first);assert.equal((await terminal(first)).state,'held');
 await assert.rejects(()=>approve(draft()),/同じプロジェクト/);
 for(const folder of [{mode:'existing',path:p.folder.path},{mode:'new',path:p.folder.path+'/sub'}]){
   const project=s.registerProject({name:'別プロジェクト',classification:'closed',allowed:['codex','devin','claude'],roles,roleModels:models,folder:{...folder,trusted:true}});
   enable(project.id);
   const id=s.prepare(project.id,{task:'確認',folderAccess:'edit',stageAccess:access,expectedFolderBinding:project.folder.bindingId}).id;
   await assert.rejects(()=>approve(id),/重なる作業フォルダ/);
   assert.equal(s.view(id).state,'draft');
 }
 assert.equal(s.parallelStatus().used,1);
});
test('legacy slot path is refused while a normal lane is retained',async t=>{
 const {s,c,p,enable,draft,approve,terminal}=await fixture(t,async()=>{throw Error('unconfirmed');});
 enable(p.id);const id=draft();await approve(id);assert.equal((await terminal(id)).state,'held');
 c.tx(()=>{
   const a='legacy-while-lane',job='legacy-job',grant={a,id:job,packet:'p',provider:'openai',model:'gpt-6.2-sol',purpose:'PUBLIC Dialog',actor:'paired-web-owner',classification:'PUBLIC',maxJPY:0,maxStarts:1,prior:null,expires:Date.now()+30000};
   c.u('insert into b3Chat(id) values(?)',job);c.u("insert into jobs(id,state) values(?,'limited-dialog')",job);
   c.u("insert into attempts(a,j,p,state,proof) values(?,?,?,'sending',?)",a,job,'p',JSON.stringify({grant}));
   assert.throws(()=>c.u('insert into slot values(1,?)',a),/normal project lanes are active/);
 });
});
test('original PUBLIC dialog rule remains available; arbitrary reservations remain denied',async t=>{
 const {c}=await fixture(t);
 assert.throws(()=>c.u("insert into slot values(1,'unapproved')"));
 c.tx(()=>{
   const a='dialog-attempt',id='public-dialog',p='packet',grant={a,id,packet:p,provider:'openai',model:'gpt-6.2-sol',purpose:'PUBLIC Dialog',actor:'paired-web-owner',classification:'PUBLIC',maxJPY:0,maxStarts:1,prior:null,expires:Date.now()+30000};
   c.u('insert into b3Chat(id) values(?)',id);c.u("insert into jobs(id,state) values(?,'limited-dialog')",id);
   c.u("insert into attempts(a,j,p,state,proof) values(?,?,?,'sending',?)",a,id,p,JSON.stringify({grant}));
   c.u('insert into slot values(1,?)',a);assert.throws(()=>c.u("update slot set a='other'"));
   c.u("update attempts set state='verified' where a=?",a);c.u('delete from slot where a=?',a);
 });
});

test('a file goal needs the independent reviewer to read the real file in each round',async t=>{
 const filename='goal-note.md',content='accepted text',digest=createHash('sha256').update(content).digest('hex');
 const plan={action:'goal-plan',criteria:[{id:'file',description:'成果物を確認する',evidence:'read',requiredOperations:['read','write']}],capabilities:['read','write'],ownerDecision:{needed:false}};
 const evidence={kind:'read',path:filename,digest};
 for(const reuse of [false,true]){
  let reads=0,workers=0,reviews=0;
  const {s,p,enable,approve,terminal}=await fixture(t,async(prompt)=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify(plan);
   if(prompt.startsWith('担当: 実装指示'))return 'write the artifact';
   if(prompt.startsWith('担当: 実装')){
    if(workers++===0)return JSON.stringify({action:'write',path:filename,before:null,content});
    return JSON.stringify({action:'done',output:'file ready'});
   }
   if(reads++===0)return JSON.stringify({action:'read',path:filename});
   const criterion=reuse&&reviews++===0?{id:'file',status:'unmet',cause:'needs another pass',evidence:[]}:{id:'file',status:'verified',evidence:[evidence]};
   return JSON.stringify({action:'done',output:JSON.stringify({action:'goal-review',criteria:[criterion]})});
  });
  enable(p.id);
  const id=s.prepare(p.id,{task:'ファイルを作成して確認する',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
  await approve(id);
  const result=await terminal(id);
  assert.equal(result.state,reuse?'held':'completed',result.reason);
  if(reuse)assert.match(result.reason,/証拠/);
 }
});

// Distinct folders use up calls. Repeating one request would stop the stage.
const areas=p=>{const root=path.join(p.folder.root,p.folder.path);for(let i=0;i<40;i++)fs.mkdirSync(path.join(root,'area-'+i),{recursive:true});};
test('goal call budget includes folder-operation turns and retains the last review when one call remains',async t=>{
 let workCalls=0,reviewCalls=0;
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async(prompt)=>{
  if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'text',description:'文章の確認',requiredOperations:[],evidence:'worker-output'}],capabilities:[],ownerDecision:{needed:false}});
  if(prompt.startsWith('担当: 実装指示'))return 'revise';
  if(prompt.startsWith('担当: 実装'))return JSON.stringify(++workCalls%4===0?{action:'done',output:'draft'}:{action:'list',path:'area-'+workCalls%4});
  return JSON.stringify({action:'done',output:JSON.stringify({action:'goal-review',criteria:[{id:'text',status:'unmet',cause:'issue '+(++reviewCalls),evidence:[]}]})});
 });
 enable(p.id);areas(p);
 const id=s.prepare(p.id,{task:'文案',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
 await approve(id);
 const run=await terminal(id);
 assert.equal(run.state,'held');assert.match(run.reason,/必要な3回分/);
 assert.equal(run.goalProgress.calls,31);assert.equal(calls.length,31);assert.equal(s.parallelStatus().used,0);
 assert.equal(run.goalProgress.criteria[0].status,'unmet');
});

test('audited worker changes at its local budget reach review only as incomplete handoff',async t=>{
 let workerCalls=0,reviewCalls=0;
 const {s,c,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
  if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'artifact',description:'成果物を確認する',evidence:'worker-output',requiredOperations:[]}],capabilities:['list','write'],ownerDecision:{needed:false}});
  if(prompt.startsWith('担当: 実装指示'))return '作成後に完了を報告する';
  if(prompt.startsWith('担当: 実装')){
   workerCalls++;
   if(workerCalls===1)return JSON.stringify({action:'write',path:'partial.md',before:null,content:'partial artifact'});
   return JSON.stringify({action:'list',path:'area-'+workerCalls,cursor:0,limit:100});
  }
  reviewCalls++;
  assert.match(prompt,/実装担当の完了報告はありません/);
  return JSON.stringify({action:'goal-review',criteria:[{id:'artifact',status:'unverifiable',cause:'実装担当は途中経過を渡し、完了報告をしていない',evidence:[]}]});
 });
 enable(p.id);areas(p);
 const id=s.prepare(p.id,{task:'途中成果を確認',goalMode:true,goalMaxCalls:32,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'held',run.reason);assert.equal(run.reason,'owner-decision-needed');
 // A 32-call grant leaves 10 calls for a repair round, so 22 are shared here.
 assert.equal(workerCalls,14);assert.equal(reviewCalls,1);assert.equal(calls.length,17);
 assert.equal(fs.readFileSync(path.join(p.folder.root,p.folder.path,'partial.md'),'utf8'),'partial artifact');
 const worker=c.q("select a.proof from orch_stages s join attempts a on a.a=s.attempt where s.run=? and s.role='worker'",id);
 assert.equal(JSON.parse(worker.proof).partialHandoff,true);
 assert.equal(run.stages.find(stage=>stage.role==='worker').partialHandoff,true);
 assert.deepEqual(JSON.parse(worker.proof).partialWorkerHandoff,{reason:'turn-budget-exhausted',paths:['partial.md'],operationCount:14});
 assert.equal(run.goalProgress.criteria[0].status,'unverifiable');
 assert.equal(c.q('select count(*) n from orch_normal_lanes').n,0);
});

test('large docs inventory can pass eight worker calls, write the map, and get independent review',async t=>{
 const target='docs/repository-map.md',content='Temporary project map',digest=createHash('sha256').update(content).digest('hex');
 let workerCalls=0,reviewCalls=0;
 const {s,c,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'map',description:'構成図を読む',evidence:'read',requiredOperations:['write','read']}],capabilities:['list','write','read'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return 'Survey the project, then write the map';
   if(prompt.startsWith('担当: 実装')){
     const turn=++workerCalls;
     if(turn<=3)return JSON.stringify({action:'list',path:'docs',cursor:(turn-1)*100});
     if(turn<=9)return JSON.stringify({action:'list',path:'part-'+turn});
     if(turn===10)return JSON.stringify({action:'write',path:target,before:null,content});
     return JSON.stringify({action:'done',output:'Map written'});
   }
   if(++reviewCalls===1)return JSON.stringify({action:'read',path:target});
   return JSON.stringify({action:'done',output:JSON.stringify({action:'goal-review',criteria:[{id:'map',status:'verified',evidence:[{kind:'read',path:target,digest}]}]})});
 });
 const root=path.join(p.folder.root,p.folder.path);
 fs.mkdirSync(path.join(root,'docs'));
 for(let i=0;i<205;i++)fs.writeFileSync(path.join(root,'docs',i+'.md'),'data');
 for(let i=4;i<=9;i++)fs.mkdirSync(path.join(root,'part-'+i));
 enable(p.id);
 const id=s.prepare(p.id,{task:'構成図を作成してレビュー',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'completed',run.reason);assert.equal(workerCalls,11);
 assert.equal(fs.readFileSync(path.join(root,target),'utf8'),content);
 const proof=JSON.parse(c.q("select proof from attempts where j=? and p='worker'",id).proof);
 assert.deepEqual(proof.fileOperations.filter(op=>op.path==='docs').map(({cursor,count,next})=>[cursor,count,next]),[[0,100,100],[100,100,200],[200,5,null]]);
 assert.equal(run.goalProgress.calls,calls.length);assert.ok(calls.length<=32);
});

test('last approved call accepts the reviewer verdict object only with matching evidence',async t=>{
 const file='repository-map.md',content='verified on disk';
 const digest=createHash('sha256').update(content).digest('hex');
 for(const valid of [true,false]){
   let reviewCalls=0,workerCalls=0;
   const {s,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
     if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'map',description:'構成図を確認',requiredOperations:['read','write'],evidence:'read'}],capabilities:['read','write'],ownerDecision:{needed:false}});
     if(prompt.startsWith('担当: 実装指示'))return 'Write the map';
     if(prompt.startsWith('担当: 実装'))return JSON.stringify(++workerCalls===1?{action:'write',path:file,before:null,content}:{action:'done',output:'written'});
     if(++reviewCalls===1)return JSON.stringify({action:'read',path:file});
     if(!prompt.includes('最後の呼び出しです。'))return JSON.stringify({action:'list',path:'area-'+reviewCalls});
     return JSON.stringify({action:'done',output:{action:'goal-review',criteria:[{id:'map',status:'verified',evidence:[{kind:'read',path:file,digest:valid?digest:'d'.repeat(64)}]}]}});
   });
   enable(p.id);areas(p);
   const id=s.prepare(p.id,{task:'構成図を作成して確認',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
   await approve(id);const run=await terminal(id);
   // The last call of this round. The kept calls allow one correction of bad evidence.
   assert.equal(calls.length,valid?22:25);
   assert.equal(run.state,valid?'completed':'held',run.reason);
   if(valid)assert.equal(run.goalProgress.criteria[0].status,'verified');
   else assert.match(run.reason,/証拠/);
 }
});

// From a real run: the first round used its whole share, then a worker with four
// calls read three times and had to report without changing anything.
test('a repair round after a fully used first round still writes its change',async t=>{
 const file='report.md',first='first draft',fixed='fixed draft',sha=value=>createHash('sha256').update(value).digest('hex');
 let round=0,step=0,role='',workerInfo=[],guidance=[];
 const count=name=>{if(role!==name){role=name;step=0;}return ++step;};
 const list=(who,n)=>JSON.stringify({action:'list',path:'area-'+(n+(who==='reviewer'?20:0))});
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'report',description:'報告書を直す',requiredOperations:['read','write'],evidence:'read',writes:[file]}],capabilities:['read','write'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示')){
     const n=count('instructor');if(n===1)guidance.push(prompt.match(/実装担当が使える呼び出しは約(\d+)回/)?.[1]);
     return round&&n===1?JSON.stringify({action:'read',path:file,offset:0}):JSON.stringify({action:'done',output:'報告書を直す'});
   }
   if(prompt.startsWith('担当: 実装')){
     const n=count('worker'),last=prompt.includes('最後の1回は完了報告')&&/呼び出し (\d+)\/\1。/.test(prompt);
     if(!round)return n===1?JSON.stringify({action:'write',path:file,before:null,content:first}):last?JSON.stringify({action:'done',output:'draft'}):list('worker',n);
     workerInfo.push(/変更に使えるのは、この回を含めて残り(\d)回/.exec(prompt)?.[1]??null);
     if(prompt.includes('残り1回です'))return JSON.stringify({action:'write',path:file,before:sha(first),content:fixed});
     return last?JSON.stringify({action:'done',output:'fixed'}):n===1?JSON.stringify({action:'read',path:file,offset:0}):list('worker',n);
   }
   const n=count('reviewer');
   if(n===1)return JSON.stringify({action:'read',path:file,offset:0});
   if(!round){
     if(!prompt.includes('最後の呼び出しです。'))return list('reviewer',n);
     round=1;return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'unmet',cause:'本文が古い'}]});
   }
   return JSON.stringify({action:'goal-review',criteria:[{id:'report',status:'verified',evidence:[{kind:'read',path:file,observed:true}]}]});
 });
 enable(p.id);areas(p);
 const id=s.prepare(p.id,{task:'報告書を直す',goalMode:true,goalMaxCalls:32,expectedFolderBinding:p.folder.bindingId,stageAccess:{...access,instructor:'read'},folderAccess:'edit'}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'completed',run.reason);
 assert.equal(fs.readFileSync(path.join(p.folder.root,p.folder.path,file),'utf8'),fixed);
 assert.ok(calls.length>22&&calls.length<=32,String(calls.length));
 assert.deepEqual(workerInfo.filter(Boolean),['3','2','1'],'the worker is told before its last chance');
 assert.ok(workerInfo.length>=5,'one more call than the stopped run had');
 assert.ok(guidance.every(Boolean)&&Number(guidance[1])<Number(guidance[0]));
});

test('the instructor is not told to plan a change when no criterion needs one',async t=>{
 for(const changes of [false,true]){
   let notice='';
   const {s,p,enable,approve,terminal}=await fixture(t,async prompt=>{
     if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'c',description:'報告する',requiredOperations:changes?['read','write']:[],evidence:changes?'read':'worker-output'}],capabilities:changes?['read','write']:[],ownerDecision:{needed:false}});
     if(prompt.startsWith('担当: 実装指示')){notice=prompt;return JSON.stringify({action:'done',output:'指示'});}
     if(prompt.startsWith('担当: 実装'))return JSON.stringify({action:'done',output:'報告'});
     return JSON.stringify({action:'goal-review',criteria:[{id:'c',status:'unverifiable',cause:'確認終了',evidence:[]}]});
   });
   enable(p.id);
   const id=s.prepare(p.id,{task:'確認する',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:{...access,instructor:'read'},folderAccess:'edit'}).id;
   await approve(id);await terminal(id);
   assert.match(notice,/実装担当が使える呼び出しは約/);
   assert.equal(/変更にも1回以上/.test(notice),changes);
 }
});

test('a failure right after a verdict is recorded on the next stage, not on the reviewer',async t=>{
 let reviews=0;
 const {s,c,p,enable,approve,terminal}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'c',description:'報告する',requiredOperations:[],evidence:'worker-output'}],capabilities:[],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return JSON.stringify({action:'done',output:'指示'});
   if(prompt.startsWith('担当: 実装'))return JSON.stringify({action:'done',output:'報告'});
   reviews++;return JSON.stringify({action:'goal-review',criteria:[{id:'c',status:'unmet',cause:'不足'}]});
 });
 enable(p.id);
 const id=s.prepare(p.id,{task:'確認する',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
 const prepare=c.db.prepare.bind(c.db);let failed=0;
 c.db.prepare=sql=>{
   if(!failed&&sql==='select calls from orch_goal_runs where run=?'&&prepare("select 1 from orch_goal_iterations s join attempts a on a.a=s.attempt where s.run=? and s.role='instructor' and a.state='reserved'").get(id)){
     failed++;throw Object.assign(Error('disk'),{code:'ERR_SQLITE_ERROR',errcode:10}); // Not a brief conflict: never retried.
   }
   return prepare(sql);
 };
 await approve(id);const run=await terminal(id);c.db.prepare=prepare;
 assert.equal(failed,1);assert.equal(reviews,1);assert.equal(run.state,'held');
 const rows=c.db.prepare("select p,json_extract(proof,'$.stageFailure') failure from attempts where j=? and json_type(proof,'$.stageFailure') is not null").all(id);
 assert.deepEqual(rows.map(row=>[row.p,JSON.parse(row.failure)]),[['instructor',{point:'prepare',role:'instructor',cause:{kind:'database',code:'failed',errcode:10}}]]);
 assert.match(run.reason,/準備中に停止しました（データベースの処理の失敗）。$/);
});

test('only the reviewer obtains a missing file observation in one correction phase',async t=>{
 const file='map.md',content='review only';
 let workerCalls=0,reviewCalls=0;
 const verdict={action:'goal-review',criteria:[{id:'map',status:'verified',evidence:[{kind:'read',path:file,observed:true}]}]};
 const {s,p,enable,approve,terminal,calls}=await fixture(t,async prompt=>{
   if(prompt.startsWith('担当: 計画'))return JSON.stringify({action:'goal-plan',criteria:[{id:'map',description:'構成図を読む',requiredOperations:['read','write'],evidence:'read'}],capabilities:['read','write'],ownerDecision:{needed:false}});
   if(prompt.startsWith('担当: 実装指示'))return 'Write and independently check the map';
   if(prompt.startsWith('担当: 実装'))return JSON.stringify(++workerCalls===1?{action:'write',path:file,before:null,content}:{action:'done',output:'written'});
   reviewCalls++;
   if(reviewCalls===2)return JSON.stringify({action:'read',path:file});
   return JSON.stringify(verdict);
 });
 enable(p.id);
 const id=s.prepare(p.id,{task:'独立レビューで構成図を確認',goalMode:true,expectedFolderBinding:p.folder.bindingId,stageAccess:access,folderAccess:'edit'}).id;
 await approve(id);const run=await terminal(id);
 assert.equal(run.state,'completed',run.reason);assert.equal(reviewCalls,3);assert.equal(workerCalls,2);assert.equal(calls.length,7);
 assert.equal(run.goalProgress.calls,7);assert.equal(run.goalProgress.criteria[0].status,'verified');
 assert.equal(run.fileOperations.filter(x=>x.action==='created'&&x.path===file).length,1);
 assert.equal(run.fileOperations.filter(x=>x.action==='read'&&x.role==='reviewer'&&x.path===file).length,1);
});
