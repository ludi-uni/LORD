import {consultationTurn,supervisedConsultationTurn} from './consultation-receipt.mjs';
// Composition for a new, owner-local normal Workspace environment; no trial routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {normalCodexTransport} from '../g4b/codex-workspace-turn.mjs';
import {editModel} from '../g4b/codex-edit-profile.mjs';
import {b3Dialog,workspaceSpecification} from './dialog-b3.mjs';
import {executionBoundary} from './execution-boundary.mjs';
import {attachNormalWorkspace} from './workspace-normal.mjs';
import {createReadModel} from './read-model.mjs';
import {migrateM2} from './m2-records.mjs';
import {migrateM3} from './request-identity.mjs';
import {migrateRequestManagement} from './request-management.mjs';
import {dialogSchema} from '../g4b/pure-trial.mjs';
import {newWorkTarget,newWorkTargetIssue,targetRuntimeReady,testNewWork,verifyNewWork} from './consultation-work-target.mjs';
import {includedOnly} from '../g4b/codex-funding.mjs';
import {connectionStatus,providerFor,reported} from './connections.mjs';
import {interruptedWork} from './interrupted-work.mjs';

export function normalOperation(c,{registration:given={},setup=null,projectConsultationTurnOnce=null}={}){
  // The UI-driven setup supplies the Codex environment; an owner registration may still add
  // work targets (repositories/test/verify) and, for compatibility, its own environment.
  const registration={...given,environment:given.environment??setup?.environment};
  const {environment,repositories={},test,verify}=registration;
  const automaticNew=!!setup&&!repositories.new;
  const registered=mode=>typeof repositories[mode]==='function'&&typeof test==='function'&&typeof verify==='function';
  const autoSchema={...dialogSchema,required:[...dialogSchema.required,'target','entry','symbol','retainedRevision'],properties:{...dialogSchema.properties,target:{type:'string',enum:['undecided','new-node-function','existing','other']},entry:{type:'string'},symbol:{type:'string'},retainedRevision:{type:'string',enum:['preserve','revise']},criteria:{...dialogSchema.properties.criteria,items:{...dialogSchema.properties.criteria.items,properties:{...dialogSchema.properties.criteria.items.properties,cases:{...dialogSchema.properties.criteria.items.properties.cases,items:{...dialogSchema.properties.criteria.items.properties.cases.items,properties:{...dialogSchema.properties.criteria.items.properties.cases.items.properties,messageIncludes:{type:'string'},retainInTest:{type:'boolean'}},required:[...dialogSchema.properties.criteria.items.properties.cases.items.required,'messageIncludes','retainInTest']}}}}}}};
  const autoInstruction=`相談から実行契約の不足を順番に埋めます。まず新規か既存かと目的・成果物を確認し、次に変更範囲、最後にテストと独立検収で見る入力・期待結果を確認してください。一度に聞くのは進行を妨げる重要な1〜2点だけ。分かる点は既回答・過去の仕様から拾い、既定案を提案し、既回答を再質問しません。新規の文字列入力Node.js関数は target=new-node-function とし、entry（src/で始まり、小文字英字で始まる小文字英数字・_・-だけの.mjsファイル名）、symbol（公開関数名）、各要求に対応する criteria を用意してください。形式の詳細を利用者に設定ファイルやJSONで書かせず、自然文で確認し、構造化はAIが行います。criteria.requirement には対応する要求IDだけを入れ、全要求に検収例を割り当て、重複を除き24件以内（正常例は1件以上）。正常時は expectedJSON、例外時は reject=true。例外メッセージに含むべき文字列があれば各ケースの messageIncludes、なければ空文字。利用者が納品物の test/main.test.mjs に残す例を明示して求めたときだけ、その個別ケースに retainInTest=true を付けます。求められていない例や独立検収だけの例は retainInTest=false とします。既存の隔離テストと独立検収を使い、コマンドやテストコードを渡さないこと。条件がまだ確定していなければ ready=false とし、次に答えるべき質問を reply に書きます。既存リポジトリの作業は${registered('existing')?'登録済みの対象に限ります。':'この環境では未登録です。パスの入力だけで進められるとは言わず、希望を確認してください。'} その他の形式も未対応なら明示し、新規Node.jsへ無断で変更しないでください。`;
  const autoRevisionInstruction=`納品済みの改修で以前残した例を変更または削除する利用者の明示的な希望があるときだけ retainedRevision=revise とし、retainInTest=true の行を最終的に残す全例として指定します。それ以外は retainedRevision=preserve とし、以前残した例はすべて retainInTest=true のまま維持します。`;
  const leaseOk=()=>environment?.lease?.isolated===true&&environment.lease.noAdditionalSpend===true&&typeof environment.lease.settle==='function';
  // Only the Codex transport exists; a role registered for another provider is never sent through it.
  const codexRole=role=>providerFor(environment,role)==='openai-codex';
  const qualified=(role,contract)=>leaseOk()&&codexRole(role)&&!reported(environment,role)&&(!contract?.localInstructions||environment.lease.localInstructions===true)&&
    environment.qualified?.({role,contract})===true;
  const consultationReady=()=>qualified('consultation');
  const fundingMode=()=>environment?.lease?.fundingMode??includedOnly;
  const workspaceReady=contract=>!!((contract.fundingMode??includedOnly)===fundingMode()&&(registered(contract.mode)||(automaticNew&&['new','delivered'].includes(contract.mode)&&targetRuntimeReady()))&&qualified('workspace',contract));
  const targetsReady=()=>automaticNew||registered('new')||registered('existing');
  const probe=role=>{try{return qualified(role);}catch{return false;}};
  // Display-only status; send/approve paths keep their own checks above.
  const connections=()=>({consultation:connectionStatus(registration,{role:'consultation',leaseOk:leaseOk(),qualified:probe('consultation')}),
    workspace:connectionStatus(registration,{role:'workspace',leaseOk:leaseOk(),qualified:probe('workspace'),targetReady:targetsReady()})});
  const unconfigured=()=>assert.fail('normal operation is not qualified');
  const codexTransport=normalCodexTransport({isolation:async request=>{
    assert.ok(qualified(request.role==='consultation'?'consultation':'workspace',request.contract),'normal Codex environment not qualified');
    assert.ok(path.dirname(fs.realpathSync(request.workspace))===c.root,'Workspace outside the normal operation root');
    assert.ok(request.localInstructions!==true||environment.lease?.localInstructions===true,'local instructions not qualified');
    const lease=environment.lease;
    return {isolated:lease.isolated,noAdditionalSpend:lease.noAdditionalSpend,fundingMode:fundingMode(),exe:lease.exe,home:lease.home,proofRoot:lease.proofRoot,powershell:lease.powershell,
      env:lease.env,useExistingAuth:lease.useExistingAuth,disableMcpNames:lease.disableMcpNames,approvedAgentsSha256:lease.approvedAgentsSha256,
      confirmLocalInstructions:lease.confirmLocalInstructions,settle:lease.settle.bind(lease),workspace:request.workspace,localInstructions:request.localInstructions===true};
  }});
  // A failed provider preparation (e.g. signed out meanwhile) is reported to the setup so the
  // screen asks to reconnect; the failed send itself is never retried.
  const transport=async request=>{try{return await codexTransport(request);}catch(e){try{environment?.transportFailed?.(request.role==='consultation'?'consultation':'workspace',e);}catch{/* display only */}throw e;}};
  c.db.exec('create table if not exists events(seq integer primary key,kind text,data text,project text not null)');
  const dialog=b3Dialog(c,unconfigured,()=>assert.ok(consultationReady(),'consultation qualification missing'),{
    workspaceMode:true,qualifyCreate:()=>{},...(automaticNew?{schema:autoSchema,workTargetInstruction:`${autoInstruction}${autoRevisionInstruction}`,workTargetIssue:newWorkTargetIssue}:{}),async turnOnce({id,a,packet,schema,expires,projectTurn}){
      if(projectTurn&&projectConsultationTurnOnce)return projectConsultationTurnOnce({id,a,packet,schema,expires});
      return supervisedConsultationTurn(a,executionBoundary(c,id,a,{consultation:true}),async boundary=>{
        const workspace=fs.mkdtempSync(path.join(c.root,'ws-consult-'));
        const r=await transport({id,a,workspace,role:'consultation',model:editModel,deadline:expires,packet,schema,boundary});
        assert.ok(r.areaSettled===true,'consultation area not settled');
        return {...r,reply:r.output,usage:null};
      });
    }
  });
  migrateM2(c.db);migrateM3(c.db);migrateRequestManagement(c.db);
  const requestForDialog=id=>c.q("select m.request_id id from request_members m join requests r on r.id=m.request_id where m.kind='dialog' and m.record_id=?",id)?.id??null;
  // A request may have more than one carried conversation.  Its workspace plan is
  // keyed by that request, so every member observes the same immutable plan state.
  const planForDialog=id=>{const request=requestForDialog(id);return request?
    c.q('select j.state from normal_workspace_requests w join jobs j on j.id=w.job where w.request=?',request):
    c.q('select j.state from normal_workspace_requests w join jobs j on j.id=w.job where w.dialog=?',id);};
  const planState=id=>planForDialog(id)?.state;
  const workspaceLinked=id=>!!(c.q("select 1 from sqlite_schema where name='project_workspace_requests' and type='table'")&&
    c.q('select 1 from project_workspace_requests where request_id=?',requestForDialog(id)));
  const hasPlan=id=>!!planForDialog(id);
  // A manual release authorizes the slot for other requests only, including when
  // the interrupted request has more than one conversation.
  const releasedDialogs=()=>new Set(c.db.prepare(`
    with released as (
      select w.request,w.dialog from normal_workspace_requests w
      where exists (select 1 from events e where e.project=w.job
        and e.kind='workspace-local-slot-release' and json_extract(e.data,'$.mode')='manual')
    )
    select dialog as id from released union
    select m.record_id as id from request_members m join released r on r.request=m.request_id where m.kind='dialog'
  `).all().map(row=>row.id));
  function verifyConsultation(id,confirmed) {
    assert.ok(planState(id)!=='draft','この会話の仕様には承認待ちの計画があります。');
    assert.ok(!releasedDialogs().has(id),'この依頼は保留中です。別の依頼から相談してください。');
    assert.equal(confirmed,fundingMode(),'confirmed funding mode changed');
  }
  const projectQualified=()=>projectConsultationTurnOnce!==null||consultationReady();
  const projectConsultation={
    create:onCreated=>dialog.create(onCreated),
    list(id){
      return dialog.list(id).map(view=>({...view,canSend:!!view.canSend&&projectQualified()&&
        planState(view.id)!=='draft'&&!releasedDialogs().has(view.id)}));
    },
    availability:()=>({canSend:projectQualified(),fundingMode:fundingMode(),
      ...(projectQualified()?{}:{reason:'AI との接続状態を確認してください。'})}),
    turn(id,{fundingMode:confirmed,...body},{context,checkContext}){
      return dialog.turn(id,body,undefined,{context,checkContext,qualify:()=>{
        verifyConsultation(id,confirmed);
        assert.ok(projectQualified(),'consultation qualification missing');
      }});
    },
  };
  const core={normalDialog:true,projectConsultation,...(setup&&!given.environment?{connectionSetup:{...setup,selectFunding(body){
    assert.ok(!c.q('select a from slot')&&!c.q("select id from jobs where state in ('approved','running')"),'cannot change funding during execution');
    return setup.selectFunding(body);
  }}}:{}),
    readModel:createReadModel(c.db,{b3:true,normalConsultationReady:consultationReady,validateDraft:(draft,source)=>source==='b3Draft'&&workspaceSpecification(draft)}),
    uiCapabilities:()=>({normalDialog:true,publicTrial:true,dialogLifecycle:true,selectedPlanDialog:true,dialogCanCreate:!c.q('select a from slot'),consultationUnqualified:!consultationReady(),connections:connections(),workTargets:{new:automaticNew||registered('new'),existing:registered('existing'),automaticNew},
      ...(setup&&!given.environment?{connectionSetup:setup.view()}:{})}),
    dialogs:{create:dialog.create,turn(id,{fundingMode:confirmed=includedOnly,deliverySource,...body}){
    const context=consultationTurn(()=>{
      verifyConsultation(id,confirmed);
      assert.ok(!workspaceLinked(id),'プロジェクトの相談はプロジェクト画面から送信してください。');
      if(deliverySource!==undefined){
        assert.ok(deliverySource&&['digest,request','dialogId,digest,request'].includes(Object.keys(deliverySource).sort().join(','))&&/^req-[a-f0-9-]{36}$/.test(deliverySource.request));
        const context=core.workspaceRequest.savedSpecification(deliverySource.request,{dialogId:deliverySource.dialogId});
        assert.equal(deliverySource.digest,context.digest,'confirmed delivery changed');
        return context;
      }
    });
    return dialog.turn(id,body,context);
  },edit(id,body){
    assert.ok(planState(id)!=='draft','承認待ちの計画に使用した仕様は変更できません。');
    assert.ok(!releasedDialogs().has(id),'元の依頼は保留の記録として保存されています。');
    return dialog.save(id,body);
  },carry(id,body={}){
    assert.ok(dialog.present(id)||dialog.draft(id),'source dialog missing');
    assert.ok(body&&typeof body==='object'&&!Array.isArray(body));
    assert.deepEqual(body,body.sameRequest===true?{sameRequest:true}:{});
    assert.ok(!c.q('select a from slot'),'consultation slot held');
    if(body.sameRequest!==true)return dialog.create();
    assert.ok(requestForDialog(id),'source dialog has no explicit request');
    assert.ok(!releasedDialogs().has(id),'元の依頼は保留の記録として保存されています。');
    assert.ok(!workspaceLinked(id),'プロジェクトの相談はプロジェクト画面から引き継いでください。');
    assert.ok(!hasPlan(id),'この依頼にはすでに作業計画があります。');
    return dialog.carry(id,body);
  },list:()=>{const ready=consultationReady(),released=releasedDialogs();return dialog.list().map(x=>{
    const state=planState(x.id);
    const canCarrySameRequest=!!requestForDialog(x.id)&&!c.q('select a from slot')&&!released.has(x.id)&&!hasPlan(x.id);
    if(workspaceLinked(x.id))return {...x,canCarrySameRequest:false,canSend:false,sendBlocked:'project-workspace',selectTestExamples:false};
    if(released.has(x.id))return {...x,canCarrySameRequest,canSend:false,sendBlocked:'released-for-other-requests',selectTestExamples:false};
    return {...x,workspaceDraftLocked:state==='draft',selectTestExamples:!state&&automaticNew&&x.revisions.at(-1)?.proposal?.target==='new-node-function',
      canCarrySameRequest,canSend:!!x.canSend&&ready&&state!=='draft',...(state!=='draft'&&x.canSend&&!ready?{sendBlocked:'connection'}:{})};
  });}},
    state:()=>({mode:'NORMAL WORKSPACE',normalDialog:true,dialogAvailable:consultationReady()&&dialog.available(),projects:[],inbox:[],resources:{slot:c.q('select a from slot')?.a??null}})
  };
  // Release after a restart needs the operator's own area confirmation, as on the normal path.
  const interrupted=interruptedWork(c,{settle:x=>typeof environment?.lease?.settle==='function'&&environment.lease.settle(x)===true});
  core.interruptedWork=interrupted;
  return attachNormalWorkspace(c,core,{interruption:interrupted.describe,
    catalog(mode,context){
      // Only the owner-registered repo policy can choose paths or run test commands.
      const target=automaticNew&&['new','delivered'].includes(mode)?newWorkTarget(context.spec.proposal,mode==='delivered'?context.deliveredBaseline(context.deliverySource):undefined):registered(mode)?repositories[mode](context):unconfigured();
      return {...target,goal:context.spec.draft.goal,classification:'PUBLIC',model:editModel,maxJPY:0};
    },
    transport,qualified:workspaceReady,fundingMode,
    test:(files,config,deadline,contract)=>automaticNew&&['new','delivered'].includes(contract.mode)?testNewWork(files,config,deadline,contract):(test??unconfigured)(files,config,deadline),
    verify:(files,cases,verifier,deadline,contract)=>automaticNew&&['new','delivered'].includes(contract.mode)?verifyNewWork(files,cases,verifier):(verify??unconfigured)(files,cases,verifier,deadline)
  });
}
