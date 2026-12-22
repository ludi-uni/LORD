import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Core} from '../g2/core.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {installNormalProjectPolicy} from './normal-project-policy.mjs';
import {r22InsertSql,r22TransferSql,r22HoldActiveSql} from './swe2-qualification.mjs';
import {projectFolders} from './project-folders.mjs';
import {goalPlanCorrectionPrompt,parseGoalPlan,parseGoalPlanCorrection,GoalLoopError} from './goal-loop.mjs';
import {acceptedReportsNotice,rememberReports,withPlanProblems,holdEarlyChanges,applyPlanPolicy,enforcePrerequisites,formalCriteriaContract,formalProgress,mutationGuard,protectedPathMentions} from './goal-plan-policy.mjs';
import {markEmptyDevinReply,mayContinueDevin} from './orchestration-cli.mjs';
import {workspaceStage,workspaceOperationLabels} from './trusted-workspace-stage.mjs';
import {TrustedProjectFileError} from './trusted-project-files.mjs';
import {continuesDevinModel,diagnosesDevinModel} from './devin-empty-response.mjs';
import {formalCriteriaInput,formalCriteriaText} from './request-ui/formal-criteria.mjs';

const operations=['list','read','write','mkdir'];
const row=(id,extra={})=>({id,description:id+' を確認する',evidence:'read',requiredOperations:['read'],...extra});
const edit=(id,writes,extra={})=>row(id,{requiredOperations:['read','write'],writes,...extra});
const plan=(criteria,ownerDecision={needed:false})=>JSON.stringify({action:'goal-plan',criteria,capabilities:operations,ownerDecision});
const accept=(criteria,formal)=>applyPlanPolicy(parseGoalPlan(plan(criteria),{grantedOperations:operations,policy:{formal}}),{formal});
const verdict=(id,status='verified')=>({id,status,evidence:[],...(status==='verified'?{}:{cause:'未達'})});

test('protected mentions follow the real path rule without probing the disk',()=>{
  assert.deepEqual(protectedPathMentions('正規の.planning保存先と .planning/STATUS.md、g2/.local/state.sqlite を確認'),['.planning','.planning/STATUS.md','g2/.local/state.sqlite']);
  assert.deepEqual(protectedPathMentions('README.md と g6a/goal-loop.mjs、v1.2.3、https://example.com/.well-known/x を参照。完了。'),[]);
});

test('work that needs a protected path or an unavailable capability stops before implementation',()=>{
  const stopped=accept([row('c1',{description:'.planning の比較基準を転記する'}),row('c2',{needs:['test-execution']}),row('c3')]);
  assert.equal(stopped.ownerDecision.needed,true);
  assert.deepEqual(stopped.blockers.map(x=>[x.id,x.reason]),[['c1','protected-path'],['c2','missing-capability']]);
  assert.match(stopped.ownerDecision.reason,/\.planning.*試験の実行/);
  assert.equal(accept([row('c1',{description:'.planning は変更しない',avoids:['.planning']})]).ownerDecision.needed,false);
  assert.equal(accept([edit('c1',['.env'])]).ownerDecision.needed,true);
  assert.throws(()=>accept([row('c1',{needs:['anything']})]),/needs/);
});

test('ordinary plans are unchanged and fixed plans keep their closed fields',()=>{
  const ordinary=[row('c1')],before=parseGoalPlan(plan(ordinary),{grantedOperations:operations});
  assert.deepEqual(applyPlanPolicy(before),before);
  assert.throws(()=>parseGoalPlan(plan([row('c1',{dependsOn:['c2']})]),{grantedOperations:operations}),GoalLoopError);
});

test('prerequisites reject missing, circular, undeclared and overlapping work',()=>{
  assert.throws(()=>accept([row('a',{dependsOn:['x']})]),/前提 x/);
  assert.throws(()=>accept([row('a',{dependsOn:['b']}),row('b',{dependsOn:['a']})]),/循環/);
  assert.throws(()=>accept([row('a'),row('b',{dependsOn:['a'],requiredOperations:['read','write']})]),/writes/);
  assert.throws(()=>accept([edit('a',['docs']),edit('b',['Docs/base.md'],{dependsOn:['a']})]),/重なって/);
});

test('only an independent verdict opens dependent changes, including indirect ones',()=>{
  const {criteria}=accept([edit('a',['docs/base.md']),edit('b',['src/value.mjs'],{dependsOn:['a']}),edit('c',['src/value.test.mjs'],{dependsOn:['b']})]);
  const first=mutationGuard(criteria,undefined);
  assert.equal(first('write','docs/base.md'),null);
  assert.equal(first('mkdir','docs'),null);
  for(const [action,target] of [['write','src/value.mjs'],['write','SRC\\value.mjs'],['write','other.txt'],['trash','docs/base.md'],['mkdir','src']])assert.match(first(action,target),/前提条件/);
  const second=mutationGuard(criteria,{criteria:[verdict('a'),verdict('b','unmet'),verdict('c','unmet')]});
  assert.equal(second('write','src/value.mjs'),null);
  assert.match(second('write','src/value.test.mjs'),/前提 b/);
  assert.equal(mutationGuard(criteria,{criteria:['a','b'].map(id=>verdict(id))}),null);
  const shared=accept([edit('a',['a.txt']),edit('b',['src'],{dependsOn:['a']}),edit('x',['src/x.txt'])]).criteria;
  assert.match(mutationGuard(shared,undefined)('write','src/x.txt'),/前提/,'a waiting target stays closed when another condition names it');
  const review=enforcePrerequisites({criteria:[verdict('a','unmet'),verdict('b'),verdict('c')]},criteria);
  assert.deepEqual(review.criteria.map(x=>x.status),['unmet','unmet','unmet']);
});

test('formal criteria cannot be dropped, reused, weakened or passed while held',()=>{
  const formal=formalCriteriaContract([{id:'C1',description:'基準値を確定する'},{id:'C2',description:'基準値に合わせ、試験に合格する',dependsOn:['C1']},
    {id:'C3',description:'本番で確認する',disposition:'held'}]);
  const w1=edit('W1',['docs/base.md'],{formal:['C1']}),w2=edit('W2',['src/value.mjs'],{formal:['C2'],description:'コードがある'});
  const accepted=accept([w1,w2],formal);
  assert.equal(accepted.criteria[1].originalRequirement,'C2：基準値に合わせ、試験に合格する');
  assert.deepEqual(accepted.criteria[1].dependsOn,['W1'],'the owner order binds even when the plan omits it');
  assert.throws(()=>accept([w1],formal),/C2/);
  assert.throws(()=>accept([w1,w2,row('c1')],formal),/重複/);
  assert.throws(()=>accept([w1,w2,row('W3',{formal:['C3']})],formal),/対象ではない/);
  assert.throws(()=>accept([w1,w2,row('W3',{formal:['C9']})],formal),/C9/);
  assert.throws(()=>accept([row('W1',{formal:['C1']})]),/登録されていません/);
  const progress=formalProgress(formal,accepted.criteria,{criteria:[verdict('W1'),verdict('W2')]});
  assert.deepEqual(progress.items.map(x=>x.verified),[true,true,false]);
  assert.equal(progress.complete,false);assert.equal(progress.digest,formal.digest);
  assert.throws(()=>formalCriteriaContract([{id:'C1',description:'x'},{id:'c1',description:'y'}]),GoalLoopError);
  assert.throws(()=>formalCriteriaContract([{id:'C1',description:'x',dependsOn:['C2']},{id:'C2',description:'y',disposition:'held'}]),/対象ではありません/);
});

test('a correction cannot remove a declared need or prerequisite',()=>{
  const previousReply=plan([row('a'),row('b',{dependsOn:['a'],needs:['test-execution']})]);
  const correct=criteria=>parseGoalPlanCorrection(plan(criteria),{grantedOperations:operations,previousReply,error:new GoalLoopError('invalid-criteria','x'),policy:{}});
  assert.throws(()=>correct([row('a'),row('b',{dependsOn:['a']})]),/削除/);
  assert.equal(correct([row('a'),row('b',{dependsOn:['a'],needs:['test-execution','database-read']})]).criteria[1].needs.length,2);
});

test('form lines become a formal contract with clear errors',()=>{
  const {items}=formalCriteriaInput('C1 基準値を確定\n\nC2 [前提 C1] 修正する\nC3 [保留] 本番で確認');
  assert.deepEqual(items,[{id:'C1',description:'基準値を確定'},{id:'C2',description:'修正する',dependsOn:['C1']},{id:'C3',description:'本番で確認',disposition:'held'}]);
  assert.equal(formalCriteriaContract(items).items.length,3);
  assert.deepEqual(formalCriteriaInput(formalCriteriaText(items)).items,items,'reuse keeps the contract');
  assert.deepEqual(formalCriteriaInput(undefined),{});
  for(const text of ['','本文だけ','C1 a\nc1 b','C1 [不明] a'])assert.ok(formalCriteriaInput(text).error,text);
});

test('extensions, members and field names in prose are not protected paths',()=>{
  for(const text of ['docs配下の.mdファイルの見出しを直す','*.test.mjs を追加','.map() と .button と .NET','user.password と process.env.TOKEN、core.db、event.key','email/password の検証','node_modules を増やさない'])
    assert.deepEqual(protectedPathMentions(text),[],text);
  for(const [text,path] of [['D:/Develop/LORD/.planning/x.md を読む','D:/Develop/LORD/.planning/x.md'],['./.planning/a','.planning/a'],['../.planning/x','../.planning/x'],['資料/.env','.env'],['app/config/server.key','app/config/server.key'],['state.sqlite','state.sqlite']])
    assert.deepEqual(protectedPathMentions(text),[path],text);
});

test('write targets are normalised, and unclear ones can be corrected',()=>{
  assert.deepEqual(accept([edit('a',['docs/','./src\\a.mjs'])]).criteria[0].writes,['docs','src/a.mjs']);
  for(const target of ['src/*.mjs','../x','D:/x/a.mjs',' ./ '])assert.throws(()=>accept([edit('a',[target])]),/相対パス/,target);
  assert.equal(accept([edit('a',['.git/config'])]).blockers[0].reason,'protected-path');
});

test('prerequisites need a deliverable and must fit the approved rounds and calls',()=>{
  assert.throws(()=>accept([row('a'),edit('b',['x.txt'],{dependsOn:['a']})]),/writes/);
  assert.equal(accept([row('a',{evidence:'worker-output'}),edit('b',['x.txt'],{dependsOn:['a']})]).criteria.length,2);
  assert.equal(accept([edit('a',['a.txt']),row('b',{dependsOn:['a'],checkOnly:true})]).criteria[1].evidence,'read','a later check keeps its read evidence');
  for(const extra of [{},{checkOnly:false},{requiredOperations:['read','write'],checkOnly:true}])
    assert.throws(()=>accept([edit('a',['a.txt']),row('b',{dependsOn:['a'],...extra})]),/writes|checkOnly/);
  const chain=n=>Array.from({length:n},(_,i)=>edit('s'+i,['f'+i+'.txt'],i?{dependsOn:['s'+(i-1)]}:{}));
  const limited=(n,limits)=>applyPlanPolicy(parseGoalPlan(plan(chain(n)),{grantedOperations:operations,policy:{}}),{limits});
  assert.throws(()=>limited(9,{maxRounds:8,maxCalls:128}),/段/);
  assert.throws(()=>limited(5,{maxRounds:8,maxCalls:32}),/段/);
  assert.equal(limited(4,{maxRounds:8,maxCalls:32}).criteria.length,4);
});

test('waiting work is unmet even when the reviewer calls it unverifiable',()=>{
  const {criteria}=accept([edit('a',['a.txt']),edit('b',['b.txt'],{dependsOn:['a']})]);
  const review=enforcePrerequisites({criteria:[verdict('a','unmet'),verdict('b','unverifiable')]},criteria);
  assert.deepEqual(review.criteria.map(x=>x.status),['unmet','unmet']);
  assert.match(review.criteria[1].cause,/前提条件 a/);
  const opened={criteria:[verdict('a'),verdict('b','unverifiable')]};
  assert.equal(enforcePrerequisites(opened,criteria,undefined).criteria[1].status,'unmet','b was closed during this round');
  assert.equal(enforcePrerequisites(opened,criteria,opened).criteria[1].status,'unverifiable','b was open during this round');
});

test('formal plans refuse unlinked changes, and originals are checked for protected paths',()=>{
  const formal=formalCriteriaContract([{id:'C1',description:'確定する'},{id:'C2',description:'直す',dependsOn:['C1']}]);
  const linked=[edit('W1',['base.md'],{formal:['C1']}),edit('W2',['src/a.mjs'],{formal:['C2']})];
  assert.throws(()=>accept([...linked,edit('W3',['src/b.mjs'])],formal),/W3/);
  const hidden=formalCriteriaContract([{id:'C1',description:'.planning に記録する'}]);
  assert.equal(accept([edit('W1',['base.md'],{formal:['C1']})],hidden).blockers[0].reason,'protected-path');
});

test('each host refusal can actually be corrected without losing a declared need',()=>{
  const formal=formalCriteriaContract([{id:'C1',description:'確定する'},{id:'C2',description:'直す',dependsOn:['C1']}]);
  const good=[edit('W1',['base.md'],{formal:['C1']}),edit('W2',['a.mjs'],{formal:['C2']})];
  const correct=(before,after,contract)=>{
    let error;try{accept(before,contract);}catch(cause){error=cause;}
    assert.ok(error,'the first plan must be refused');
    const policy={formal:contract};
    return applyPlanPolicy(parseGoalPlanCorrection(plan(after),{grantedOperations:operations,previousReply:plan(before),error,policy}),policy);
  };
  for(const before of [[edit('c1',['base.md'],{formal:['C1']}),good[1]],[good[0]],[edit('W1',['base.md'],{formal:['C1','C2']})]])
    assert.equal(correct(before,good,formal).criteria.length,2);
  assert.equal(correct([row('a',{dependsOn:['a']})],[row('a')]).criteria.length,1);
  assert.throws(()=>correct([row('a',{dependsOn:['x']})],[row('b')]),/ID/);
  assert.throws(()=>correct([edit('W1',['base.md'],{formal:['C1'],needs:['test-execution']})],good,formal),/削除/);
  assert.throws(()=>correct([good[0]],[good[0],row('W2',{formal:[]})],formal),/C2/);
});

test('empty-response diagnosis and paid continuation keep separate model lists',()=>{
  assert.deepEqual(['swe-2-1','swe-2-1-high','swe-2-max'].map(diagnosesDevinModel),[true,true,false]);
  assert.deepEqual(['swe-2-1','swe-2-1-high','swe-2-max'].map(continuesDevinModel),[true,false,false]);
});

const refusal=(criteria,policy={})=>{try{applyPlanPolicy(parseGoalPlan(plan(criteria),{grantedOperations:operations,policy}),policy);}catch(error){return withPlanProblems(error,policy);}assert.fail('the plan must be refused');};
const correction=(before,after,policy={})=>applyPlanPolicy(parseGoalPlanCorrection(plan(after),{grantedOperations:operations,previousReply:plan(before),error:refusal(before,policy),policy}),policy);

test('an unrelated refusal cannot be used to drop a prerequisite',()=>{
  const a=edit('a',['a.txt']);
  for(const broken of [{writes:['src/*.mjs']},{writes:['src/a.mjs'],needs:['anything']}]){
    const before=[a,edit('b',broken.writes,{dependsOn:['a'],...(broken.needs?{needs:broken.needs}:{})})];
    assert.throws(()=>correction(before,[a,edit('b',['src/a.mjs'])]),/前提/);
    assert.deepEqual(correction(before,[a,edit('b',['src/a.mjs'],{dependsOn:['a']})]).criteria[1].dependsOn,['a']);
  }
  assert.equal(correction([a,edit('b',['b.txt'],{dependsOn:['x']})],[a,edit('b',['b.txt'],{dependsOn:['a']})]).criteria.length,2);
  const three=c=>[a,edit('b',['b.txt'],{dependsOn:['a']}),edit('c',['c.txt'],c)];
  assert.throws(()=>correction(three({dependsOn:['x']}),[a,edit('b',['b.txt']),edit('c',['c.txt'])]),/条件 b/,'a sound order is not opened by another error');
  assert.deepEqual(correction(three({dependsOn:['x']}),three({})).criteria[1].dependsOn,['a']);
});

test('avoided protected paths match in absolute and relative spelling only',()=>{
  for(const avoids of [['.planning'],['D:/Develop/LORD/.planning'],['./.planning/']])
    assert.equal(accept([row('c1',{description:'D:/Develop/LORD/.planning は変更しない',avoids})]).ownerDecision.needed,false,avoids[0]);
  assert.equal(accept([row('c1',{description:'.planning は変更しない',avoids:['D:\\Develop\\LORD\\.planning']})]).ownerDecision.needed,false);
  for(const [description,avoids] of [['.env を読む',['backup/.env']],['.planning/STATUS.md を読む',['old/.planning/STATUS.md']],['old/.planning を読む',['.planning']]])
    assert.equal(accept([row('c1',{description,avoids})]).ownerDecision.needed,true,avoids[0]);
  for(const avoids of [['Develop'],['.git'],['planning']])
    assert.equal(accept([row('c1',{description:'D:/Develop/LORD/.planning を読む',avoids})]).ownerDecision.needed,true,avoids[0]);
});

test('only waiting targets count as early planner changes',()=>{
  const accepted=accept([edit('a',['a.txt']),edit('b',['src'],{dependsOn:['a']})]);
  const hold=(action,path,to)=>holdEarlyChanges(accepted,[{action,path,...(to?{to}:{})}]).ownerDecision.needed;
  assert.deepEqual([hold('created','notes/plan.md'),hold('directory-created','notes'),hold('read','src/a.mjs')],[false,false,false]);
  assert.deepEqual([hold('updated','SRC/a.mjs'),hold('moved','x.txt','src/x.txt'),hold('trashed','src')],[true,true,true]);
  const checking=accept([edit('a',['a.txt']),row('b',{description:'value.txt を直す',dependsOn:['a'],checkOnly:true})]);
  assert.equal(holdEarlyChanges(checking,[{action:'updated',path:'value.txt'}]).ownerDecision.needed,true,'a claimed check cannot hide an earlier change');
  assert.equal(holdEarlyChanges(checking,[{action:'updated',path:'a.txt'}]).ownerDecision.needed,false);
});

test('length and structure problems share the single correction',()=>{
  const formal=formalCriteriaContract([{id:'C1',description:'確定する'}]),policy={formal},long='あ'.repeat(300);
  const before=[edit('c1',['a.txt'],{formal:['C1'],description:long})],error=refusal(before,policy);
  assert.match(error.message,/バイト.*重複/);
  assert.match(goalPlanCorrectionPrompt({task:'t',grantedOperations:operations,error,previousReply:plan(before),policy}),/構成も同時に/);
  const fixed=correction(before,[edit('W1',['a.txt'],{formal:['C1']})],policy).criteria[0];
  assert.match(fixed.originalRequirement,/C1：確定する/);assert.ok(fixed.originalRequirement.includes(long),'the shortened text stays binding');
  const two=formalCriteriaContract([{id:'C1',description:'一'},{id:'C2',description:'二'}]);
  const swapped=correction([edit('A',['a.txt'],{formal:['C1'],description:long}),edit('c2',['b.txt'],{formal:['C2']})],[edit('B',['a.txt'],{formal:['C1']}),edit('A',['b.txt'],{formal:['C2']})],{formal:two}).criteria;
  assert.deepEqual(swapped.map(x=>x.originalRequirement.includes(long)),[true,false],'the text follows the formal criterion, not the reused ID');
});

test('a read-only check can stand between two changes',()=>{
  const make=edit('W1',['a.txt'],{formal:['C1']}),fix=edit('W3',['b.txt'],{formal:['C3']}),check=row('W2',{formal:['C2'],checkOnly:true});
  const formal=formalCriteriaContract([{id:'C1',description:'作る'},{id:'C2',description:'読んで照合する',dependsOn:['C1']},{id:'C3',description:'直す',dependsOn:['C2']}]);
  const {criteria}=accept([make,check,fix],formal);
  assert.equal(criteria[1].evidence,'read');
  assert.match(mutationGuard(criteria,{criteria:[verdict('W1'),verdict('W2','unmet'),verdict('W3','unmet')]})('write','b.txt'),/W2/);
  assert.equal(mutationGuard(criteria,{criteria:[verdict('W1'),verdict('W2'),verdict('W3','unmet')]}),null);
  assert.throws(()=>accept([make,row('W2',{formal:['C2']}),fix],formal),/checkOnly/);
});

test('a path shown to the planner can be repeated in avoids',()=>{
  const [shown]=protectedPathMentions('D:/Develop/LORD/.planning は触らない');
  assert.equal(shown,'D:/Develop/LORD/.planning');
  assert.equal(accept([row('c1',{description:'.planning は変更しない',avoids:[shown]})]).ownerDecision.needed,false);
});

test('an owner order that cannot fit is refused when the request is made',()=>{
  const items=n=>Array.from({length:n},(_,i)=>({id:'C'+(i+1),description:'x',...(i?{dependsOn:['C'+i]}:{})}));
  assert.throws(()=>formalCriteriaContract(items(5),{maxRounds:8,maxCalls:32}),/5段/);
  assert.equal(formalCriteriaContract(items(4),{maxRounds:8,maxCalls:32}).items.length,4);
});

test('an accepted prerequisite report stays available until it is judged otherwise',()=>{
  const {criteria}=accept([row('a',{evidence:'worker-output',requiredOperations:[]}),edit('b',['b.txt'],{dependsOn:['a']})]),reports=new Map();
  rememberReports(reports,criteria,{criteria:[verdict('a'),verdict('b','unmet')]},1,'基準は 5');
  rememberReports(reports,criteria,{criteria:[verdict('a'),verdict('b','unmet')]},2,'別の報告');
  assert.match(acceptedReportsNotice(reports),/"round":2.*"round":1.*基準は 5/);
  assert.match(acceptedReportsNotice(reports),/"round":2.*別の報告/,'a corrected report is also kept');
  assert.doesNotMatch(acceptedReportsNotice(reports),/omitted のある/);
  assert.match(acceptedReportsNotice(reports,3),/省略[\s\S]*合格にしない/);
  rememberReports(reports,criteria,{criteria:[verdict('a','unmet'),verdict('b','unmet')]},3,'x');
  assert.equal(acceptedReportsNotice(reports),'');
});

test('the CLI passes its model to the diagnosis and pays only for the approved one',()=>{
  const seen=[],mark=(model,code='process-failure')=>markEmptyDevinReply({devinCode:code},{model,prompt:'p'},call=>{seen.push(call.model);return {sessionId:'s'};});
  assert.equal(mark('swe-2-1-high').devinCode,'provider-empty');
  assert.equal(mark('swe-2-max').devinCode,'process-failure');
  assert.equal(mark('swe-2-1','output-limit').devinCode,'output-limit');
  assert.deepEqual(seen,['swe-2-1-high']);
  const next=()=>{};
  assert.equal(mayContinueDevin(mark('swe-2-1'),'swe-2-1',next),true);
  assert.equal(mayContinueDevin(mark('swe-2-1-high'),'swe-2-1-high',next),false);
  assert.equal(mayContinueDevin(mark('swe-2-1'),'swe-2-1',undefined),false);
});

test('stages outside the plan policy keep the original refusal text and records',async()=>{
  const run=async extra=>{
    const inputs=[],records=[];let step=0;
    await workspaceStage({prompt:'p',role:'worker',mode:'read',strictActions:true,turnBudget:2,check:()=>{},record:op=>records.push(op),
      files:{read(){throw new TrustedProjectFileError('保護されたパスは操作できません。',{code:'protected-path'});}},
      permission:{operations:[workspaceOperationLabels.list,workspaceOperationLabels.read],expires:Date.now()+60000},
      invoke:async input=>{inputs.push(input);return JSON.stringify(step++?{action:'done',output:'x'}:{action:'read',path:'.planning/a',offset:0});},...extra});
    return {text:inputs[1],records};
  };
  const plain=await run({}),policy=await run({recordRefusals:true});
  assert.match(plain.text,/操作できません。権限・パス・上限/);assert.doesNotMatch(plain.text,/保護されたパス/);assert.deepEqual(plain.records,[]);
  assert.match(policy.text,/保護されたパス/);assert.equal(policy.records[0].reason,'protected-path');
});

// Full runs with fixed replies. No client process, credential or network is used.
async function desk(t,reply){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-plan-policy-')),core=new Core(root);
  t.after(()=>{core.db.close();fs.rmSync(root,{recursive:true,force:true});});
  migrateOrchestration(core);
  core.db.exec("create table b3Chat(id text primary key);create table localRelease(attempt text primary key,at integer,record text);");
  core.u("insert into localRelease values('older-unresolved',0,?)",JSON.stringify({revision:'G7-R2.2/separate'}));
  core.db.exec([r22InsertSql,r22HoldActiveSql,r22TransferSql].join(';'));
  const calls=[],connections=new Map();
  for(const [id,destination,model] of [['codex','OpenAI / Codex','gpt-6.2-sol'],['devin','Cognition / Devin CLI','swe-2-medium']])
    connections.set(id,{id,label:id,kind:'cli',destination,version:'fixture',models:[model],billing:'fixture',available:()=>true,
      invoke:async(prompt,context)=>{context.onContact?.();const role=/^担当: (計画|実装指示|実装案|独立レビュー)/.exec(prompt)?.[1]??'訂正';calls.push({role,prompt});return JSON.stringify(reply(role,prompt,calls));}});
  const status=()=>({enabled:true,identity:{dev:'1',ino:'2'},workspace:'fixture',availableForStart:true});
  const service=projectOrchestration(core,connections,projectFolders(path.join(root,'projects')),undefined,{enable:status,status,disable:()=>{}});
  for(const id of connections.keys())service.registerConnection({id,previous:[],classifications:['oss']});
  let project=service.registerProject({name:'policy',classification:'oss',allowed:['codex','devin'],
    roles:{planner:'codex',instructor:'codex',worker:'devin',reviewer:'codex'},
    roleModels:{planner:'gpt-6.2-sol',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'}});
  installNormalProjectPolicy(core);
  service.setNormalPermission(project.id,{enabled:true,previous:null});
  fs.mkdirSync(path.join(root,'projects'));
  project=service.setFolder(project.id,{folder:{mode:'new',path:'case',trusted:true},previous:null});
  const folder=path.join(root,'projects','case');
  fs.writeFileSync(path.join(folder,'value.txt'),'old');
  const run=async(task,extra={})=>{
    const id=service.prepare(project.id,{task,goalMode:true,goalMaxCalls:64,folderAccess:'edit',
      stageAccess:{planner:'none',instructor:'none',worker:'edit',reviewer:'read'},
      expectedFolderBinding:project.folder.bindingId,expectedPermissionGeneration:project.permissionGeneration,...extra}).id;
    const draft=service.view(id);await service.approve(id,{digest:draft.digest});
    for(let i=0;i<600;i++){const view=service.view(id);if(view.state!=='running')return {id,draft,view};await new Promise(r=>setTimeout(r,5));}
    throw Error('run did not settle');
  };
  return {core,calls,folder,run,lanes:()=>core.q('select count(*) n from orch_normal_lanes').n};
}

test('an R72-like request stops after one planning call with nothing written',async t=>{
  const d=await desk(t,()=>({action:'goal-plan',criteria:[row('c1',{description:'R71の比較基準を復元する'}),row('c9',{description:'正規の.planning保存先に進捗を記録する'})],
    capabilities:operations,ownerDecision:{needed:false}}));
  const {draft,view}=await d.run('正規の.planningに進捗を記録する。');
  assert.deepEqual(draft.restrictedPaths,['.planning']);
  assert.match(d.calls[0].prompt,/保護されており.*\.planning/);
  assert.equal(view.state,'held');assert.match(view.reason,/条件 c9.*保護されたパス/);
  assert.equal(view.ownerQuestion,view.reason,'the owner is asked to decide and can reuse the request');
  assert.equal(d.calls.length,1);assert.equal(d.lanes(),0);
  assert.deepEqual(fs.readdirSync(d.folder),['value.txt']);
});

test('dependent work waits for the review, then completes with the formal text unchanged',async t=>{
  let worker=0,reviewer=0,round=0;
  const hash=text=>createHash('sha256').update(text).digest('hex');
  const read=path=>({action:'read',path,offset:0});
  const criteria=[edit('W1',['base.txt'],{formal:['C1']}),edit('W2',['value.txt'],{formal:['C2']})];
  const first=[read('.planning/x.md'),read('value.txt'),{action:'write',path:'value.txt',before:hash('old'),content:'new'},
    {action:'write',path:'base.txt',before:null,content:'new'},{action:'done',output:'基準を確定'}];
  const second=[read('value.txt'),{action:'write',path:'value.txt',before:hash('old'),content:'new'},{action:'done',output:'修正した'}];
  const d=await desk(t,(role)=>{
    if(role==='計画')return {action:'goal-plan',criteria,capabilities:operations,ownerDecision:{needed:false}};
    if(role==='実装指示')return 'follow the plan';
    if(role==='実装案')return (round?second:first)[worker++];
    const steps=[read('base.txt'),read('value.txt')];
    if(reviewer<2)return steps[reviewer++];
    const ok=path=>[{kind:'read',path,observed:true}];
    const done={action:'goal-review',criteria:[{id:'W1',status:'verified',evidence:ok('base.txt')},
      round?{id:'W2',status:'verified',evidence:ok('value.txt')}:{id:'W2',status:'unmet',cause:'前提待ち'}]};
    round++;worker=0;reviewer=0;return done;
  });
  const formalCriteria=[{id:'C1',description:'基準値を確定する'},{id:'C2',description:'基準値に合わせる',dependsOn:['C1']}];
  const {id,view}=await d.run('値を直す',{formalCriteria});
  assert.equal(view.state,'completed',JSON.stringify(view.reason));
  assert.equal(view.goalProgress.iteration,2);
  assert.equal(view.goalProgress.formal.complete,true);
  assert.deepEqual(view.goalProgress.formal.items.map(x=>x.description),formalCriteria.map(x=>x.description));
  assert.equal(fs.readFileSync(path.join(d.folder,'value.txt'),'utf8'),'new');
  const refused=view.fileOperations.filter(op=>op.action==='refused');
  assert.deepEqual(refused.map(({operation,path,reason})=>[operation,path,reason]),[['read','.planning/x.md','protected-path'],['write','value.txt','prerequisite']]);
  const workers=d.calls.filter(call=>call.role==='実装案');
  assert.match(workers[1].prompt,/再試行せず/);assert.match(workers[3].prompt,/前提 W1/);
  assert.doesNotMatch(workers.at(-1).prompt,/LORD_PREREQUISITES/);
  assert.match(d.calls.find(call=>call.role==='独立レビュー').prompt,/C2：基準値に合わせる/);
  assert.equal(d.lanes(),0);
  assert.equal(JSON.parse(d.core.q('select contract from orch_runs where id=?',id).contract).formalCriteria.digest,view.goalProgress.formal.digest);
});

test('a planner with edit permission cannot get ahead of the prerequisite order',async t=>{
  const stageAccess={planner:'edit',instructor:'none',worker:'edit',reviewer:'read'},early={action:'write',path:'early.txt',before:null,content:'early'};
  const criteria=[edit('W1',['base.txt'],{formal:['C1']}),edit('W2',['early.txt'],{formal:['C2'],needs:['test-execution']})];
  let step=0;
  const strict=await desk(t,()=>[early,{action:'goal-plan',criteria,capabilities:operations,ownerDecision:{needed:false}}][step++]);
  const first=await strict.run('値を直す',{stageAccess,formalCriteria:[{id:'C1',description:'確定'},{id:'C2',description:'修正',dependsOn:['C1']}]});
  assert.equal(fs.existsSync(path.join(strict.folder,'early.txt')),false);
  assert.match(strict.calls[1].prompt,/計画が受理されるまで/);
  assert.ok(fs.existsSync(path.join(strict.folder,'docs','lord-plans')),'LORD still saves the plan record');
  assert.match(first.view.reason,/試験の実行/);
  let turn=0;
  const plain=await desk(t,()=>[early,{action:'goal-plan',criteria:[edit('W1',['base.txt']),edit('W2',['early.txt'],{dependsOn:['W1']})],capabilities:operations,ownerDecision:{needed:false}}][turn++]);
  const second=await plain.run('値を直す',{stageAccess});
  assert.equal(second.view.state,'held');assert.match(second.view.reason,/early\.txt を変更しました/);
  assert.equal(plain.calls.length,2,'no implementation call follows');
});

test('an owner question survives optional plan fields',async t=>{
  const d=await desk(t,()=>({action:'goal-plan',criteria:[row('c1',{needs:['test-execution']})],capabilities:operations,ownerDecision:{needed:true,reason:'試験環境を用意しますか'}}));
  const {view}=await d.run('値を直す');
  assert.equal(view.ownerQuestion,'試験環境を用意しますか');
});

test('a refused plan is corrected once, refusals are named, and early verdicts do not finish the run',async t=>{
  let plans=0,worker=0,reviewer=0,round=0;
  const hash=text=>createHash('sha256').update(text).digest('hex'),read=path=>({action:'read',path,offset:0});
  const w2=edit('W2',['value.txt'],{formal:['C2']});
  const works=[[read('missing.txt'),{action:'write',path:'base.txt',before:hash('stale'),content:'x'},{action:'write',path:'base.txt',before:null,content:'x'},{action:'done',output:'a'}],
    [{action:'done',output:'b'}],[read('value.txt'),{action:'write',path:'value.txt',before:hash('old'),content:'new'},{action:'done',output:'c'}]];
  const d=await desk(t,(role)=>{
    if(role==='計画'||role==='訂正')return {action:'goal-plan',criteria:[edit(plans++?'W1':'c1',['base.txt'],{formal:['C1']}),w2],capabilities:operations,ownerDecision:{needed:false}};
    if(role==='実装指示')return 'follow';
    if(role==='実装案')return works[round][worker++];
    if(reviewer<2)return read(['base.txt','value.txt'][reviewer++]);
    const ok=(id,path)=>({id,status:'verified',evidence:[{kind:'read',path,observed:true}]});
    const first=round===0?{id:'W1',status:'unmet',cause:'出典がない'}:ok('W1','base.txt');
    round++;worker=0;reviewer=0;
    return {action:'goal-review',criteria:[first,round<3?{id:'W2',status:'unverifiable',cause:'前提待ち'}:ok('W2','value.txt')]};
  });
  const formalCriteria=[{id:'C1',description:'基準値を確定する'},{id:'C2',description:'基準値に合わせる',dependsOn:['C1']}];
  await assert.rejects(d.run('値を直す',{formalCriteria,reviewBaseline:{paths:['value.txt']}}),/併用できません/);
  const {view}=await d.run('値を直す',{formalCriteria});
  assert.equal(view.state,'completed',view.reason);
  assert.equal(plans,2);assert.equal(view.goalProgress.iteration,3,'waiting work must not stop the run as unverifiable');
  assert.deepEqual(view.fileOperations.filter(op=>op.action==='refused').map(op=>op.reason),['not-found','version']);
});

test('an owner-fixed comparison request keeps its original planning prompt',async t=>{
  const d=await desk(t,()=>({action:'goal-plan',criteria:[],capabilities:[],ownerDecision:{needed:true,reason:'要相談'}}));
  await d.run('.planning を参照して値を直す',{reviewBaseline:{paths:['value.txt']}});
  assert.doesNotMatch(d.calls[0].prompt,/dependsOn|保護されており/);
});

test('limits, reopened work and accepted reports hold across a real run',async t=>{
  const chain=[0,1,2,3,4].map(i=>edit('s'+i,['f'+i+'.txt'],i?{dependsOn:['s'+(i-1)]}:{}));
  const deep=await desk(t,()=>({action:'goal-plan',criteria:chain,capabilities:operations,ownerDecision:{needed:false}}));
  const stopped=await deep.run('順に直す',{goalMaxCalls:32});
  assert.equal(stopped.view.state,'held');assert.equal(deep.calls.length,2);assert.match(stopped.view.reason,/5段/);
  await assert.rejects(deep.run('順に直す',{goalMaxCalls:32,formalCriteria:[1,2,3,4,5].map(i=>({id:'C'+i,description:'x',...(i>1?{dependsOn:['C'+(i-1)]}:{})}))}),/5段/);
  let round=0,worker=0,reviewer=0;
  const criteria=[row('W1',{evidence:'worker-output',requiredOperations:[]}),edit('W2',['new.txt'],{dependsOn:['W1']})];
  const d=await desk(t,role=>{
    if(role==='計画')return {action:'goal-plan',criteria,capabilities:operations,ownerDecision:{needed:false}};
    if(role==='実装指示')return 'follow';
    if(role==='実装案'){
      if(round&&!worker++)return {action:'write',path:'new.txt',before:null,content:'5'};
      return {action:'done',output:round?'修正した':'基準は 5'};
    }
    if(round&&!reviewer++)return {action:'read',path:'new.txt',offset:0};
    const first={id:'W1',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]};
    return {action:'goal-review',criteria:[first,{id:'W2',status:'unverifiable',cause:round++?'判断できない':'前提待ち'}]};
  });
  const {view}=await d.run('基準に合わせる');
  assert.equal(view.goalProgress.iteration,2);
  assert.equal(view.state,'held','work that was open and still unverifiable needs the owner');
  assert.equal(view.reason,'owner-decision-needed');
  const reviews=d.calls.filter(call=>call.role==='独立レビュー');
  assert.doesNotMatch(reviews[0].prompt,/LORD_ACCEPTED_REPORTS/);
  assert.match(reviews.at(-1).prompt,/LORD_ACCEPTED_REPORTS=.*基準は 5/);
});

test('a long description and a clashing ID are fixed by one correction in a real run',async t=>{
  let plans=0;
  const d=await desk(t,role=>{
    if(role==='計画'||role==='訂正')return {action:'goal-plan',criteria:[edit(plans++?'W1':'c1',['a.txt'],{formal:['C1'],...(plans===1?{description:'あ'.repeat(300)}:{})})],capabilities:operations,ownerDecision:{needed:false}};
    throw Error('stop after planning');
  });
  await d.run('値を直す',{formalCriteria:[{id:'C1',description:'確定する'}]});
  assert.equal(plans,2);assert.match(d.calls[1].prompt,/重複/);
  assert.equal(d.calls[2]?.role,'実装指示','the corrected plan is accepted');
});
