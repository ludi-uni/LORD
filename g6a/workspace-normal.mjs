import {consultationTurn} from './consultation-receipt.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {diff,digest,materialize,workspaceName,scan,sum} from '../g4b/workspace-tree.mjs';
import {checkWorkspaceCandidate} from '../g4b/workspace-post-edit.mjs';
import {executionBoundary} from './execution-boundary.mjs';
import {readDelivery} from './workspace-store.mjs';
import {retainedExamplePrefix} from './retained-examples.mjs';

const holdStages={planner:'計画の具体化',writer:'実装',review:'独立レビュー',repair:'修正',test:'テスト',verification:'独立検収'};
const holdFailureText={scope:'承認された範囲外のファイル変更があったため、作業を保留しました。',review:'独立レビューの結果を検証できませんでした。',repair:'テストまたは独立レビューの条件を満たさず、承認された修正回数では完了できませんでした。',verification:'独立検収で承認済みの条件を満たしませんでした。',deadline:'作業期限に達しました。',local:'ローカル工程の終了または結果を確認できませんでした。'};
const holdCheckText={prepare:'承認・実行環境・作業元を再確認',reserve:'作業領域を準備し実行枠を確保',transport:'実行から正常な終了証拠までを確認',collect:'成果物と承認済みの変更範囲を照合',local:'隔離したローカル工程の結果と終了を確認',plan:'AIの実装計画を読み取り',review:'独立レビューの判定と候補の一致を確認',candidate:'検収対象の成果物を照合',acceptance:'承認済みの検収条件と結果を照合',publish:'納品ファイルと納品記録を確定'};
const holdFailureCodes=new Map([['change outside contract','scope'],['invalid review','review'],['stale review','review'],['review terminal/independence not proved','review'],['revision without evidence','review'],['candidate requires further work','repair'],['independent acceptance failed','verification'],['work deadline','deadline'],['local termination unconfirmed','local']]);
const jobEnded=area=>area?.kind==='windows-job-v1'&&Number.isSafeInteger(area.pid)&&area.pid>0&&Number.isSafeInteger(area.total)&&area.total>0&&area.active===0&&Number.isSafeInteger(area.exitCode)&&typeof area.stopRequested==='boolean';

export function catalogTerms(p,mode,preview){
  const {scope,test,repairLimit,maxStarts,deadlineMs=2700000,continueAfterUnknown=false,localInstructions=false}=preview?{
    scope:[{path:'src/',ops:mode==='new'?['add']:['add','edit']},{path:'test/',ops:['add']}],
    test:{profile:'node-test-v1',files:['test/main.test.mjs']},repairLimit:1,maxStarts:5,...p
  }:p;
  const name=n=>workspaceName(n,{contractArtifacts:!preview});
  assert.ok(Array.isArray(scope)&&scope.length&&scope.every(r=>{
    name(r.path.replace(/\/$/,''));
    return Array.isArray(r.ops)&&r.ops.length&&r.ops.every(op=>['add','edit','delete'].includes(op));
  }),'approved change scope required');
  assert.ok(typeof test?.profile==='string'&&test.profile&&Array.isArray(test.files)&&test.files.length,'approved test configuration required');
  for(const file of test.files)name(file);
  assert.ok(Number.isSafeInteger(repairLimit)&&repairLimit>=0&&Number.isSafeInteger(maxStarts)&&maxStarts>=3&&repairLimit<=Math.floor((maxStarts-3)/2),'approved attempt budget required');
  assert.ok(Number.isSafeInteger(deadlineMs)&&deadlineMs>0&&Number.isSafeInteger(Date.now()+deadlineMs),'approved deadline required');
  assert.equal(typeof continueAfterUnknown,'boolean');assert.equal(typeof localInstructions,'boolean');
  const terms={scope,test,repairLimit,maxStarts,deadlineMs,continueAfterUnknown,localInstructions};
  if(p.retainedExamples!==undefined){
    const examples=p.retainedExamples;
    assert.ok(!preview&&['new','delivered'].includes(mode)&&test.profile==='node-test-v1'&&test.files.includes('test/main.test.mjs')&&p.verifier?.profile==='relative-esm-v1');
    assert.ok(Array.isArray(examples)&&examples.length>0&&examples.length<=24);
    const accepted=new Map(p.cases);
    for(const [input,expect] of examples){
      assert.ok(accepted.has(input),'納品テストの入力が検収条件に含まれていません。');
      assert.deepEqual(expect,accepted.get(input),'納品テストの期待結果が検収条件と異なります。');
    }
    assert.ok(Buffer.byteLength(retainedExamplePrefix(p))<=16384,'納品テストに残す例がファイルのサイズ上限を超えています。');
    terms.retainedExamples=examples;
  }
  return structuredClone(terms);
}

import {beforeApproval} from './approval-readiness.mjs';
export function attachNormalWorkspace(c,core,options){
  assert.ok(core.normalDialog&&core.readModel);
  const workspace=normalWorkspace(c,core.dialogs,options), model=core.readModel, capabilities=core.uiCapabilities;
  const project=row=>{const w=workspace.summary(row.id);return w?{...row,state:{...row.state,key:w.state,source:'Workspaceの作業記録'}}:row;};
  for(const name of ['create','turn','handoff','carry','fork']){
    const fn=core.dialogs[name];if(!fn)continue;
    const checkIdle=()=>assert.ok(!workspace.running(),'workspace execution in progress');
    core.dialogs[name]=(...args)=>{if(name==='turn')consultationTurn(checkIdle);else checkIdle();if(name==='handoff')assert.ok(!workspace.ownsDialog(args[0]),'workspace already planned');return fn(...args);};
  }
  if(core.workspaceQualification){const approve=core.workspaceQualification.approve;core.workspaceQualification.approve=x=>{beforeApproval(()=>assert.ok(!workspace.running()));return approve(x);};}
  core.uiCapabilities=()=>({...capabilities(),workspaceRequest:true,workspacePreview:options.preview===true,...(workspace.running()?{dialogCanCreate:false}:{})});
  const attentionSummaries=()=>new Map(c.db.prepare(`
    select w.request,j.id,j.state,json_extract(j.body,'$.goal') title,
      case when j.state='held' then (select json_extract(data,'$.reason') from events
        where project=w.job and kind='workspace-held' order by seq desc limit 1) end holdReason
    from normal_workspace_requests w join jobs j on j.id=w.job
  `).all().map(row=>[row.request,row]));
  core.readModel={...model,read(resource,opts){const result=model.read(resource,opts,attentionSummaries);if(result&&resource==='detail')return {...result,request:project(result.request)};if(result&&(resource==='requests'||resource==='requests-search'))return {...result,requests:result.requests.map(project)};return result;}};
  core.workspaceRequest=workspace;return core;
}

// Shared normal-request path. Port/config are trusted composition inputs,
// never received over HTTP. Qualification grants are not used here.
export function normalWorkspace(c,dialogs,{catalog,transport,test,verify,qualified,fundingMode=()=> 'included-only',preview=false,interruption=null}){
  assert.ok([catalog,transport,test,verify,qualified].every(f=>typeof f==='function'));
  c.db.exec('create table if not exists normal_workspace_requests(request text primary key, dialog text not null unique, job text not null unique)');
  const log=(job,kind,data={})=>c.u('insert into events(kind,data,project) values(?,?,?)',kind,JSON.stringify(data),job);
  const job=id=>c.q('select * from jobs where id=?',id);
  const linked=request=>c.q('select j.* from normal_workspace_requests w join jobs j on j.id=w.job where w.request=?',request);
  const own=(request,selected)=>{
    assert.match(request,/^req-[a-f0-9-]{36}$/);
    const base="select m.record_id dialog from request_members m join requests r on r.id=m.request_id where r.id=? and m.kind='dialog'";
    const m=selected===undefined?c.q(base+" and m.evidence='new-consultation'",request)
      :c.q(base+" and m.record_id=? and m.evidence in ('new-consultation','carry-confirmed')",request,selected);
    assert.ok(m&&dialogs.list().some(x=>x.id===m.dialog),'request not visible');return m.dialog;
  };
  const hasMultipleDialogs=request=>c.q("select count(*) n from request_members where request_id=? and kind='dialog'",request).n>1;
  const ready=()=>!c.q('select a from slot')&&!c.q("select id from jobs where state in ('approved','running')");
  const running=()=>!!c.q("select w.job from normal_workspace_requests w join jobs j on j.id=w.job where j.state in ('approved','running')");
  const treeOptions={contractArtifacts:!preview};
  const validSpec=spec=>preview?spec?.valid:spec?.workspaceReady===true;
  function resumePlan(request,{resumeFrom,dialogId}){
    assert.ok(!preview&&resumeFrom&&Object.keys(resumeFrom).sort().join(',')==='digest,request'&&resumeFrom.request!==request);
    const parent=heldContract(resumeFrom);
    return plan(request,{mode:parent.mode,revision:parent.revision,deliverySource:parent.baseline.deliverySource,dialogId},resumeFrom);
  }
  function heldContract(ref){
    const j=linked(ref.request);own(ref.request);
    assert.ok(j?.state==='held'&&j.approval===digest(j.id+j.body),'承認済みの保留計画がありません');
    const s=JSON.parse(j.body);
    assert.equal(savedSpecification(ref.request).digest,ref.digest,'引き継ぎ元の仕様が変わりました');
    assert.ok(['new','delivered'].includes(s.mode)&&s.verifier?.profile==='relative-esm-v1'&&s.test?.profile==='node-test-v1'&&Array.isArray(s.acceptance)&&s.acceptance.length&&sum(s.acceptance)===s.oracle,'この保留計画は引き継げません');
    return s;
  }
  function resumedTarget(ref){
    const s=heldContract(ref),before=s.mode==='delivered'?deliveredBaseline(s.baseline.deliverySource).files:{};
    assert.equal(sum(before),s.baseline.tree,'元の作業領域が一致しません');
    return {...s,repoId:s.baseline.repo,commit:s.baseline.commit,before,cases:s.acceptance};
  }
  function retainedChanges(request,revision,deliverySource,next){
    if(!deliverySource)return {};
    const parent=deliveredSpecification(deliverySource.request);
    assert.equal(parent.digest,deliverySource.digest,'元の納品版が変わりました。');
    const selected=new Map(next);
    const changes=[];
    for(const [input,before] of parent.retainedExamples??[]){
      const after=selected.get(input)??null;
      if(!isDeepStrictEqual(before,after))changes.push({input,before,after});
    }
    return changes.length?{retainedExampleChanges:changes,retainedChangesDigest:sum({request,revision,deliverySource,changes})}:{};
  }
  function plan(request,{mode,revision,deliverySource,dialogId},resumeFrom){ 
    assert.ok(['new','existing','delivered'].includes(mode)&&Number.isSafeInteger(revision));
    if(mode==='delivered')assert.ok(!preview&&deliverySource&&deliverySource.request!==request&&Object.keys(deliverySource).sort().join(',')==='digest,request');
    else assert.equal(deliverySource,undefined);
    if(dialogId!==undefined)assert.ok(!preview&&typeof dialogId==='string'&&dialogId.length>0);
    const dialog=own(request,dialogId),d=dialogs.list().find(x=>x.id===dialog),spec=d?.revisions.at(-1);
    assert.ok(d&&!d.project&&(resumeFrom?!spec:validSpec(spec)&&spec.rev===revision),'latest specification required');
    const p=resumeFrom?resumedTarget(resumeFrom):catalog(mode,{request,spec:structuredClone(spec),deliverySource,deliveredBaseline});
    assert.ok(p&&p.classification==='PUBLIC'&&p.maxJPY===0&&p.model==='gpt-6.2-sol');
    assert.ok(mode==='new'?p.commit===null&&Object.keys(p.before).length===0:mode==='delivered'?p.commit===null&&Object.keys(p.before).length>0:/^[a-f0-9]{40}$/.test(p.commit));
    assert.ok(typeof p.repoId==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(p.repoId));
    assert.ok(Array.isArray(p.cases)&&p.cases.length&&typeof p.verifier?.profile==='string'&&p.verifier.profile);
    const terms=catalogTerms(p,mode,preview);
    const base=structuredClone(p.before);
    assert.ok(typeof p.goal==='string'&&p.goal.trim()&&Object.keys(base).length<=24&&Buffer.byteLength(JSON.stringify(base))<=65536);
    for(const [n,v] of Object.entries(base)){workspaceName(n,treeOptions);assert.ok(typeof v==='string'&&!v.includes('\0')&&Buffer.byteLength(v)<=16384);}
    return c.tx(()=>{
      assert.ok(!linked(request));
      if(!preview&&dialogId===undefined)assert.ok(!hasMultipleDialogs(request),'計画に使う会話を選択してください。');
      const latest=dialogs.list().find(x=>x.id===dialog)?.revisions.at(-1);
      if(resumeFrom)assert.equal(latest,undefined);else assert.equal(sum(latest),sum(spec));
      const id='ws-'+randomUUID(),due=Date.now()+terms.deadlineMs;
      const specificationOrigin=resumeFrom
        ? p.specificationOrigin??(!p.resumeFrom&&p.dialog?{request:resumeFrom.request,dialogId:p.dialog,revision:p.revision}:null)
        : dialogId===undefined?null:{request,dialogId:dialog,revision};
      const s={destination:'normal-codex-workspace',version:1,request,dialog,mode,revision,source:resumeFrom?null:sum(spec),goal:p.goal,due,fundingMode:fundingMode(),...(resumeFrom?{resumeFrom,specification:p.specification}:!preview?{specification:{requirements:spec.draft.requirements??'',outputs:spec.draft.outputs??''}}:{}),
        ...(specificationOrigin?{specificationOrigin}:{}),baseline:{repo:p.repoId,commit:p.commit,tree:sum(base),...(deliverySource?{deliverySource}:{})},classification:p.classification,model:p.model,
        ...terms,...retainedChanges(request,revision,deliverySource,p.retainedExamples),verifier:p.verifier,...(p.verifier.profile==='relative-esm-v1'&&!preview?{acceptance:p.cases}:{}),oracle:sum(p.cases),review:'separate-read-only',maxJPY:0,
        provider:'openai',external:'approved-public-content-to-codex',externalChanges:false};
      c.u("insert into jobs(id,body,due,state,n) values(?,?,?,'draft',0)",id,JSON.stringify(s),due);
      c.u('insert into normal_workspace_requests values(?,?,?)',request,dialog,id);log(id,'workspace-plan-created');return view(request);
    });
  }
  function source(s){
    own(s.request,s.dialog);
    const spec=dialogs.list().find(x=>x.id===s.dialog)?.revisions.find(x=>x.rev===s.revision);
    if(!s.resumeFrom)assert.ok(validSpec(spec)&&sum(spec)===s.source,'workspace specification changed');
    const p=s.resumeFrom?resumedTarget(s.resumeFrom):catalog(s.mode,{request:s.request,spec:structuredClone(spec),deliverySource:s.baseline.deliverySource,deliveredBaseline});
    assert.ok(p?.repoId===s.baseline.repo&&p.commit===s.baseline.commit&&p.goal===s.goal&&p.classification===s.classification&&p.model===s.model&&p.maxJPY===s.maxJPY&&sum(p.before)===s.baseline.tree&&sum(p.cases)===s.oracle&&sum(p.verifier)===sum(s.verifier),'workspace source changed');
    for(const [key,value] of Object.entries(catalogTerms(p,s.mode,preview)))assert.deepEqual(value,s[key],'workspace terms changed');
    assert.deepEqual(p.retainedExamples,s.retainedExamples,'retained test examples changed');
    const changes=retainedChanges(s.request,s.revision,s.baseline.deliverySource,p.retainedExamples);
    assert.deepEqual(changes.retainedExampleChanges,s.retainedExampleChanges);
    assert.equal(changes.retainedChangesDigest,s.retainedChangesDigest);
    return p;
  }
  function approval(j){assert.ok(j&&j.approver==='paired-web-owner'&&j.approval===digest(j.id+j.body)&&j.due>Date.now(),'workspace approval changed or expired');}
  function approve(request,{digest:approvedDigest,retainedChangesDigest}){
    const id=c.tx(()=>{
      const j=linked(request);assert.ok(j?.state==='draft'&&digest(j.body)===approvedDigest&&j.due>Date.now()&&ready());
      const s=JSON.parse(j.body),d=dialogs.list().find(x=>x.id===own(request,s.dialog));
      assert.equal(retainedChangesDigest,s.retainedChangesDigest,'納品テストの変更内容を確認してください。');
      assert.ok(!d.project&&(s.resumeFrom?!d.revisions.length:sum(d.revisions.at(-1))===s.source)&&qualified(s)===true&&!c.q("select 1 from sqlite_schema where type='trigger' and name='r22_dialog_slot'"),'workspace readiness not confirmed');source(s);
      assert.equal(c.u("update jobs set state='approved',approval=?,approvedAt=?,approver='paired-web-owner' where id=? and state='draft'",digest(j.id+j.body),Date.now(),j.id).changes,1);
      return j.id;
    });
    setImmediate(()=>void execute(id).catch(()=>{}));return {accepted:true};
  }
  async function execute(id){
    let phase='準備', check='prepare';
    try{
      const {s,approvedBody}=c.tx(()=>{const j=job(id);approval(j);assert.equal(j.state,'approved');const s=JSON.parse(j.body);assert.ok(qualified(s)===true);c.u("update jobs set state='running' where id=? and state='approved'",id);return {s,approvedBody:j.body};});
      const p=source(s),before=structuredClone(p.before),threads=new Set();
      async function role(name,input,initial={}){
        phase=holdStages[name];check='reserve';
        const a=randomUUID(),workspace=fs.mkdtempSync(path.join(c.root,'ws-stage-'));materialize(workspace,initial,treeOptions);
        const writer=name==='writer'||name==='repair';
        if(!writer){for(const n of Object.keys(initial))fs.chmodSync(path.join(workspace,n),0o444);}
        const packet={contract:digest(approvedBody),role:name,goal:s.goal,...(s.specification?{specification:s.specification}:{}),...input};
        c.tx(()=>{
          const j=job(id);approval(j);assert.ok(j.body===approvedBody&&j.state==='running'&&j.n<s.maxStarts&&qualified(s)===true&&!c.q('select a from slot'));
          c.u("insert into attempts(a,j,p,state) values(?,?,?,'sending')",a,id,sum(packet));c.u('insert into slot values(1,?)',a);c.u('update jobs set n=n+1 where id=?',id);log(id,'workspace-'+name,{a});
        });
        let closedEvidence=null;
        try{
          check='transport';
          const boundary=executionBoundary(c,id,a);
          const r=await transport({id,a,role:name,workspace,packet,deadline:s.due,model:s.model,contract:structuredClone(s),localInstructions:s.localInstructions,boundary:{...boundary,jobBound(b){if(!preview)log(id,'workspace-job-binding',{a,proof:b.proof,nonceSha256:b.nonceSha256,at:Date.now()});},failedArea(area,process){
            if(!preview&&process?.observed===true&&jobEnded(area))log(id,'workspace-local-closure',{a,area});
          }}});
          assert.ok(r?.areaSettled===true&&r.process?.observed===true&&r.process.code===0&&!r.process.signal&&!r.process.stopRequested&&!r.process.processError&&typeof r.thread==='string'&&typeof r.turn==='string'&&!threads.has(r.thread),'workspace execution boundary unconfirmed');
          const area=r.area??null;
          if(!preview)assert.ok(jobEnded(area)&&area.exitCode===0&&area.stopRequested===false,'workspace Job Object evidence missing');
          assert.equal(c.q("select count(*) n from events where project=? and kind='execution-boundary' and json_extract(data,'$.a')=? and json_extract(data,'$.phase')='terminal-observed'",id,a).n,1);
          closedEvidence={thread:r.thread,turn:r.turn,process:r.process,area};
          threads.add(r.thread);check='collect';
          const files=scan(workspace,treeOptions);
          c.tx(()=>{
            const j=job(id);approval(j);assert.ok(j.body===approvedBody&&j.state==='running'&&c.q('select a from slot')?.a===a);
            assert.equal(c.u("update attempts set state='verified',externalRef=?,proof=? where a=? and j=? and p=? and state='sending'",r.thread,JSON.stringify({turn:r.turn,process:r.process,areaSettled:true,area,tree:sum(files)}),a,id,sum(packet)).changes,1);
            assert.equal(c.u('delete from slot where a=?',a).changes,1);
          });
          if(writer)diff(before,files,s.scope,treeOptions);
          else assert.equal(sum(files),sum(initial),'read-only role modified files');
          return {...r,files};
        }catch(e){c.tx(()=>{
          if(closedEvidence&&c.q('select a from slot')?.a===a){
            assert.equal(c.u("update attempts set state='rejected',externalRef=?,proof=? where a=? and state='sending'",closedEvidence.thread,JSON.stringify({...closedEvidence,collection:'rejected'}),a).changes,1);
            log(id,'workspace-collection-rejected',{a});assert.equal(c.u('delete from slot where a=?',a).changes,1);return;
          }
          if(!c.u("update attempts set state='unknown' where a=? and state='sending'",a).changes)return;
          log(id,'workspace-attempt-held',{a,automaticResend:false});
          // Explicitly approved with this contract. Only free the local slot;
          // the held job, original attempt, cost and external outcome stay unresolved.
          if(!preview&&s.continueAfterUnknown&&c.q("select 1 from events where project=? and kind='workspace-local-closure' and json_extract(data,'$.a')=?",id,a)){
            log(id,'workspace-local-slot-release',{a,contract:digest(approvedBody),external:'unknown',automaticResend:false});
            assert.equal(c.u('delete from slot where a=?',a).changes,1);
          }
        });throw e;}
      }
      async function localPhase(name,input,run,terminal){
        phase=holdStages[name];check='reserve';
        const a=randomUUID(),packet=sum(input);
        c.tx(()=>{const j=job(id);approval(j);assert.ok(j.body===approvedBody&&j.state==='running'&&!c.q('select a from slot'));
          c.u("insert into attempts(a,j,p,state) values(?,?,?,'reserved')",a,id,packet);c.u('insert into slot values(1,?)',a);log(id,'workspace-'+name,{a});});
        try{
          check='local';
          const result=await run();assert.ok(terminal(result),'local termination unconfirmed');
          c.tx(()=>{assert.equal(c.q('select a from slot')?.a,a);assert.equal(c.u("update attempts set state='verified',proof=? where a=? and j=? and state='reserved'",JSON.stringify({local:name,result:sum(result)}),a,id).changes,1);assert.equal(c.u('delete from slot where a=?',a).changes,1);});return result;
        }catch(e){c.tx(()=>{c.u("update attempts set state='unknown' where a=? and state='reserved'",a);log(id,'workspace-attempt-held',{a,automaticResend:false});});throw e;}
      }
      const planning=await role('planner',{scope:s.scope,test:s.test,verifier:s.verifier,task:'Describe an implementation plan for the approved scope.'},before);
      check='plan';
      assert.ok(typeof planning.output==='string'&&planning.output.trim(),'implementation plan missing');
      const guidance={scope:s.scope,tests:s.test,verifier:s.verifier,plan:planning.output,task:'Work only in this workspace and within the approved change scope. You may use standard sandboxed tools. No external writes, push, publishing, network access or spending.'};
      if(s.retainedExamples)guidance.requiredTestPrefix={path:'test/main.test.mjs',content:retainedExamplePrefix(s),instruction:'Keep this exact executable block at the start of the delivered test file, followed by the other tests. Preserve existing test coverage.'};
      let writerFiles=before;
      if(s.retainedExampleChanges)guidance.approvedRetainedExampleChanges=s.retainedExampleChanges;
      if(guidance.requiredTestPrefix||s.retainedExampleChanges){
        const file='test/main.test.mjs',prefix=guidance.requiredTestPrefix?.content??'';
        let existing=before[file]??'';
        if(s.mode==='delivered'){
          const parent=deliveredSpecification(s.baseline.deliverySource.request);
          if(parent.retainedExamples){
            const previous=retainedExamplePrefix({verifier:s.verifier,retainedExamples:parent.retainedExamples});
            const oldPrefix=[previous,previous.replaceAll('\n','\r\n')].find(value=>existing.startsWith(value));
            if(oldPrefix)existing=existing.slice(oldPrefix.length);
          }
        }
        if(Buffer.byteLength(prefix+existing)<=16384)writerFiles={...before,[file]:prefix+existing};
      }
      const first=await role('writer',guidance,writerFiles);let candidateFiles=first.files;
      const checked=await checkWorkspaceCandidate({before,files:first.files,scope:s.scope,config:s.test,repairLimit:s.repairLimit,writer:first.thread,deadline:s.due,contractArtifacts:!preview},{
        test:async(files,config,deadline)=>{const result=await localPhase('test',{tree:sum(files),config},async()=>{const v=await test(files,config,deadline,s);log(id,'workspace-test-result',v);return v;},v=>v?.treeDigest===sum(files)&&v.profile===config.profile&&(v.pass===true||v.reason==='tests-not-passed'));return result;},
        review:async data=>{const r=await role('review',{...data,task:'Read-only review. Return JSON with digest, verdict (accept or revise), findings (array). Do not change files.'});check='review';let reply;try{reply=JSON.parse(r.output??'null');assert.deepEqual(Object.keys(reply).sort(),['digest','findings','verdict']);}catch{throw Error('invalid review');}return {...reply,reviewer:r.thread,normal:true,closed:true};},
        repair:async data=>{const r=await role('repair',{...guidance,...data},candidateFiles);candidateFiles=r.files;return {files:r.files,parent:data.digest,normal:true,closed:true};}
      });
      phase='独立検収';check='candidate';
      source(s);assert.deepEqual(checked.candidate,diff(before,checked.files,s.scope,treeOptions));
      if(s.retainedExamples)assert.equal(checked.test.retainedExampleCount,s.retainedExamples.length,'納品テストの指定例をすべて実行できたか確認できません。');
      const files=preview?Object.fromEntries(Object.entries(checked.files).filter(([n])=>/^src\/.+\.mjs$/.test(n))):checked.files;
      if(preview)assert.ok(Object.keys(checked.files).every(n=>Object.hasOwn(files,n)||s.test.files.includes(n)),'unverified extra files');
      const treeDigest=sum(files),checks=p.cases.length;
      const v=await localPhase('verification',{tree:treeDigest,oracle:s.oracle},()=>verify(structuredClone(files),structuredClone(p.cases),structuredClone(s.verifier),s.due,s),v=>v?.treeDigest===treeDigest&&v.checks===checks&&(v.pass===true||v.pass===false&&v.reason==='criteria-not-met'));
      check='acceptance';
      assert.ok(v.pass,'independent acceptance failed');
      log(id,'workspace-verification-result',{pass:true,digest:checked.candidate.digest,checks:v.checks});
      phase='納品';check='publish';
      const bytes=JSON.stringify({baseline:s.baseline,scope:s.scope,...checked.candidate,evidence:[{verdict:'pass',checks:v.checks,digest:checked.candidate.digest}],test:checked.test,review:{digest:checked.review.digest,verdict:checked.review.verdict,findings:checked.review.findings}});
      c.tx(()=>{const j=job(id);approval(j);assert.ok(j.body===approvedBody&&j.state==='running'&&!c.q('select a from slot')&&!c.q('select j from inbox where j=?',id));
        const file=path.join(c.root,id+'.delivery.json');fs.writeFileSync(file,bytes,{flag:'wx',flush:true});assert.equal(digest(fs.readFileSync(file)),digest(bytes));
        c.u("insert into inbox values(?,'delivery',?)",id,digest(bytes));assert.equal(c.u("update jobs set state='delivered' where id=? and state='running'",id).changes,1);
      });
    }catch(error){try{c.tx(()=>{if(c.u("update jobs set state='held' where id=? and state in ('approved','running') and not exists(select 1 from inbox where j=? and kind='delivery')",id,id).changes){const code=holdFailureCodes.get(error?.message);
      const reasonText=code?holdFailureText[code]:`「${phase}」で必要な確認（${holdCheckText[check]}）を完了できなかったため、作業を保留しました。詳しい原因は特定できていません。`;
      log(id,'workspace-held',{phase,check,reason:code??'check-failed',reasonText});c.u("insert or ignore into inbox values(?,'exception','Workspace held')",id);}});}catch{/* uncertain readback: preserve */}}
  }
  function view(request){own(request);const j=linked(request);if(!j)return {plan:null};const s=JSON.parse(j.body);
    const {source,dialog,request:_request,oracle,...summary}=s;
    return {plan:{...summary,...(!s.resumeFrom&&dialog?{dialogId:dialog}:{}),state:j.state,digest:digest(j.body),stages:c.db.prepare("select kind from events where project=? and kind like 'workspace-%' order by seq").all(j.id).map(x=>x.kind),delivery:j.state==='delivered'?readDelivery(c,c.root,j.id):null,interruption:j.state==='held'&&interruption?interruption(j.id):null,hold:j.state==='held'?describeHold(j.id):null}};
  }
  function describeHold(id){
    const rows=c.db.prepare("select kind,data from events where project=? and kind like 'workspace-%' order by seq").all(id);
    const stopped=interruption?.(id);
    const event=kind=>{try{return JSON.parse(rows.findLast(r=>r.kind===kind)?.data??'null');}catch{return null;}};
    const lastStage=rows.findLast(r=>Object.hasOwn(holdStages,r.kind.slice('workspace-'.length)));
    const record=event('workspace-held'),stage=Object.values(holdStages).includes(record?.phase)||['準備','納品'].includes(record?.phase)?record.phase:holdStages[lastStage?.kind.slice('workspace-'.length)]??null;
    const test=event('workspace-test-result'), counts=test?.counts;
    const testFailure=test?.reason==='test-create-timeout'?'Docker のテスト用コンテナの作成が時間内に確認できず、このテストは開始していません。':test?.retainedExamplesFailed===true?'納品テストに残すよう指定した例を確認できませんでした。計画の指定例と test/main.test.mjs を確認してください。':test?.pass===false&&test.reason==='tests-not-passed'?(Number.isSafeInteger(counts?.fail)&&Number.isSafeInteger(counts?.tests)?`実装後のテストは${counts.tests}件中${counts.fail}件が不合格でした。`:'実装後のテストが不合格でした。'):null;
    const reason=stopped?.interrupted?'LORDの終了により作業が中断されました。':typeof record?.reasonText==='string'?record.reasonText:Object.hasOwn(holdFailureText,record?.reason)?holdFailureText[record.reason]:'保留の直接の理由は記録されていません。';
    return {reason,stage,testFailure,external:stopped?.external??'unknown',hasDelivery:false,automaticResend:false};
  }
  function savedSpecification(request,{choices=false,dialogId,revision}={}){
    if(/^[a-f0-9]{10}$/.test(request)){
      const matches=c.db.prepare('select id from requests where substr(id,-10)=?').all(request);
      assert.equal(matches.length,1,'仕様元の依頼を特定できません');request=matches[0].id;
    }
    const j=linked(request),s=j&&JSON.parse(j.body);
    let selected=s?.dialog??dialogId,includeDialog=false;
    if(!j&&hasMultipleDialogs(request)){
      const members=new Set(c.db.prepare("select record_id from request_members where request_id=? and kind='dialog' and evidence in ('new-consultation','carry-confirmed')").all(request).map(x=>x.record_id));
      const candidates=dialogs.list().filter(d=>members.has(d.id)&&d.revisions.at(-1)?.draft)
        .map(d=>({dialogId:d.id,revision:d.revisions.at(-1).rev,goal:d.revisions.at(-1).draft.goal}));
      if(choices&&candidates.length>1)return {choices:candidates};
      if(selected===undefined){
        assert.equal(candidates.length,1,'添付する仕様の会話と版を選んでください。');
        selected=candidates[0].dialogId;
      }
      includeDialog=true;
    }
    const dialog=own(request,selected);
    if(dialogId!==undefined)assert.equal(dialogId,dialog,'選択した仕様の会話が変わりました。');
    const revisions=dialogs.list().find(x=>x.id===dialog)?.revisions??[];
    if(j?.state==='delivered'){
      const specification={...deliveredSpecification(request),kind:'delivery',baselineSource:{request,digest:readDelivery(c,c.root,j.id).deliveryDigest}};
      if(revision!==undefined)assert.equal(revision,specification.revision);
      return choices?{specification}:specification;
    }
    const spec=s?revisions.find(x=>x.rev===s.revision):revisions.at(-1);
    assert.ok(spec?.draft||s?.resumeFrom&&s.specification,'保存された仕様がありません');
    if(revision!==undefined)assert.equal(revision,s?.revision??spec.rev,'選択した仕様の版が変わりました。');
    let baselineSource=s?.baseline?.deliverySource;
    if(baselineSource)try{deliveredBaseline(baselineSource);}catch{baselineSource=undefined;}
    const hold=j?.state==='held'?describeHold(j.id):null;
    const result={kind:'specification',request,...(includeDialog||(!s?.resumeFrom&&s?.specificationOrigin)?{dialogId:dialog}:{}),revision:s?.revision??spec.rev,state:j?.state??'consult',goal:s?.goal??spec.draft.goal,
      requirements:s?.specification?.requirements??spec.draft.requirements,outputs:s?.specification?.outputs??spec.draft.outputs,
      acceptance:s?.acceptance??[],...(s?.retainedExamples?{retainedExamples:s.retainedExamples}:{}),entry:s?.verifier?.entry??null,symbol:s?.verifier?.symbol??null,...(baselineSource?{baselineSource}:{})};
    const specification={...result,digest:sum(result),...(hold?{hold}:{}),canResume:j?.state==='held'&&j.approval===digest(j.id+j.body)&&['new','delivered'].includes(s.mode)&&s.verifier?.profile==='relative-esm-v1'&&s.test?.profile==='node-test-v1'&&Array.isArray(s.acceptance)&&(s.mode==='new'||!!baselineSource)};
    return choices?{specification}:specification;
  }
  function deliveredSpecification(request){
    if(/^[a-f0-9]{10}$/.test(request)){
      const matches=c.db.prepare("select w.request from normal_workspace_requests w join jobs j on j.id=w.job where j.state='delivered' and substr(w.request,-10)=?").all(request);
      assert.equal(matches.length,1,'納品元の依頼を特定できません');request=matches[0].request;
    }
    const j=linked(request);approvalRecord(j);
    const s=JSON.parse(j.body), delivery=readDelivery(c,c.root,j.id);
    const dialog=own(request,s.dialog);
    const spec=dialogs.list().find(x=>x.id===dialog)?.revisions.find(x=>x.rev===s.revision);
    assert.ok(s.specification||spec&&sum(spec)===s.source,'納品時の仕様を照合できません');
    return {request,...(!s.resumeFrom&&s.specificationOrigin?{dialogId:dialog}:{}),revision:s.revision,digest:delivery.deliveryDigest,goal:s.goal,requirements:s.specification?.requirements??spec.draft.requirements,
      outputs:s.specification?.outputs??spec.draft.outputs,acceptance:s.acceptance??[],...(s.retainedExamples?{retainedExamples:s.retainedExamples}:{}),entry:s.verifier?.entry??null,symbol:s.verifier?.symbol??null};
  }
  function deliveredBaseline({request,digest:confirmed}){
    assert.match(request,/^req-[a-f0-9-]{36}$/);
    const spec=deliveredSpecification(request);assert.equal(spec.digest,confirmed,'取り込み元の納品が一致しません');
    const j=linked(request),s=JSON.parse(j.body);
    assert.ok(['new','delivered'].includes(s.mode)&&s.verifier?.profile==='relative-esm-v1'&&s.test?.profile==='node-test-v1','この納品は改修元として使えません');
    const delivery=readDelivery(c,c.root,j.id);
    const before=s.mode==='delivered'?deliveredBaseline(s.baseline.deliverySource).files:{};
    const files={...before};for(const x of delivery.changes){if(x.op==='delete')delete files[x.path];else files[x.path]=x.content;}
    return {...spec,files,testFiles:s.test.files};
  }
  function approvalRecord(j){assert.ok(j?.state==='delivered'&&j.approval===digest(j.id+j.body));}
  function summary(request){const j=linked(request);if(!j)return null;return {title:JSON.parse(j.body).goal,state:({draft:'approve',approved:'awaiting-start',running:'working',held:'held',delivered:'delivered'})[j.state]};}
  return {plan,resumePlan,approve,view,summary,running,savedSpecification,deliveredSpecification,ownsDialog:id=>!!c.q('select job from normal_workspace_requests where dialog=?',id)};
}
