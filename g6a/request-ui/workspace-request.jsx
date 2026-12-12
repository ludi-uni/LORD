import React,{useEffect,useRef,useState} from 'react';
import {fundingLabels} from '../../g4b/codex-funding.mjs';
import {api} from './client.mjs';
import {planStep} from './workspace-steps.mjs';
import {ExpiryCountdown} from './expiry-countdown.jsx';

const stages={'workspace-interrupted':'LORD の終了により中断（再送なし）','workspace-local-stop':'この PC 上の処理の停止を確認','workspace-writer':'実装','workspace-planner':'計画の具体化','workspace-test':'テスト','workspace-review':'実装後の独立レビュー','workspace-repair':'指摘に基づく修正','workspace-verification':'独立検収','workspace-verification-result':'独立検収に合格','workspace-held':'保留','workspace-local-slot-release':'ローカル終了を確認。元試行は再送しません。'};
// Four user-facing situations: needs you / working / stopped-unknown / delivered.
const status={draft:'あなたの承認待ち',approved:'作業中（開始の準備）',running:'作業中',held:'停止・結果未確認（自動で再送しません）',delivered:'納品済み'};
const away={
  draft:'あなたの確認が必要です。承認するまで作業は始まりません。',
  approved:'ブラウザーを閉じて離席しても作業は続きます。ただし、LORDのウィンドウを閉じる・PCを再起動/スリープすると作業は止まり、この表示が更新されなくなることがあります。',
  running:'ブラウザーを閉じて離席しても作業は続きます。ただし、LORDのウィンドウを閉じる・PCを再起動/スリープすると作業は止まり、この表示が更新されなくなることがあります。',
  held:'作業は止まっています。結果を確認できないため、同じ依頼を自動で送り直すことはしません。前回の仕様を残したまま、相談に戻れます。',
  delivered:'作業は完了しました。成果物を確認してください。'};
const opLabel={add:'追加',edit:'変更',delete:'削除'};
// Restart after LORD ended during work: the local stop and the external result are separate facts.
const localStopText={'job-object':'停止を確認しました（Windows の Job Object の記録で、関係する全プロセスの終了を確認）。','os-restart':'停止を確認しました（作業の開始後に PC が再起動しています）。','no-attempt':'作業はまだ始まっていませんでした。',unconfirmed:'まだ確認できていません。古いプロセスが残っている可能性を否定できないため、安全とはみなしません。'};
const externalText={unknown:'AI 側で処理が進んだかどうかは分かりません（LORD からは確認できません）。同じ依頼を自動で送り直すことはしません。','not-sent':'AI への作業依頼は送信されていません。'};
function Interruption({value:v,id,busy,act,reload}){
  const [releaseConfirm,setReleaseConfirm]=useState(null),[releaseNotice,setReleaseNotice]=useState(''),[recheckNotice,setRecheckNotice]=useState('');
  const releaseHeading=useRef(null),releaseOpener=useRef(null),releaseStatus=useRef(null),returnToRelease=useRef(false),recheckResult=useRef(null);
  const releaseDigest=v?.manualRelease?.digest;
  const canManuallyRelease=v?.slot==='held'&&v?.localStop==='job-object'&&digest(releaseDigest);
  useEffect(()=>{
    if(!releaseConfirm)return;
    if(canManuallyRelease&&releaseConfirm.request===id&&releaseConfirm.digest===releaseDigest)return;
    returnToRelease.current=true;
    setReleaseConfirm(null);
    setReleaseNotice('実行枠の解放対象または確認条件が更新されたため、確認を解除しました。最新の状態を確認してください。');
  },[id,releaseDigest,canManuallyRelease,releaseConfirm]);
  const releaseOpen=!!releaseConfirm;
  useEffect(()=>{if(releaseOpen){releaseHeading.current?.focus();return;}if(returnToRelease.current){returnToRelease.current=false;const active=document.activeElement,withinPanel=!!active&&releaseStatus.current?.contains(active),focusLost=active===document.body||!active?.isConnected;if(withinPanel||focusLost)(releaseOpener.current?.isConnected?releaseOpener.current:releaseStatus.current)?.focus();}},[releaseOpen]);
  const canRecheck=v?.slot==='held'&&v?.localStop==='unconfirmed';
  useEffect(()=>{
    if(recheckNotice&&!canRecheck&&document.activeElement===document.body)recheckResult.current?.focus();
  },[recheckNotice,canRecheck]);
  if(!v)return null;
  // The server only exposes this capability for the currently held attempt after its Job Object
  // proof was checked. The read model can be stale, so retain the same checks in the UI.
  const releaseConfirmationMatches=releaseConfirm?.request===id&&releaseConfirm.digest===releaseDigest;
  return <div className="notice" role="status" ref={releaseStatus} tabIndex={-1}>
    {v.interrupted&&<p><strong>LORD が作業の途中で終了しました</strong>（{v.previous==='approved'?'開始の準備中':'作業中'}）。再起動時に、この依頼を保留にしました。</p>}
    <dl className="consent"><div><dt>この PC 上の処理</dt><dd>{localStopText[v.localStop]??localStopText.unconfirmed}</dd></div>
      <div><dt>AI 側の結果</dt><dd>{externalText[v.external]??externalText.unknown}</dd></div>
      <div><dt>次の作業の実行枠</dt><dd>{v.slot==='held'?'この依頼が保持しています。枠が解放されるまで別の依頼は開始できません。':v.slot==='released'?v.releaseMode==='manual'?'手動で、ほかの依頼に使えるようにしました（この依頼の結果は未確定のままです）。':'承認時の条件に基づき自動で、ほかの依頼に使えるようにしました（この依頼の結果は未確定のままです）。':'この依頼は実行枠を保持していません。'}</dd></div></dl>
    <p>今できること：{v.slot==='held'?'ホームに下書きを保存できます。実行枠が保留の間は、新しい相談の作成・送信・実行はできません。':'ホームで新しい相談の受付状況を確認できます。'} <a href="#home">ホームを開く</a>。この依頼の記録・承認内容・証拠はそのまま残ります。</p>
    {canRecheck&&<p><button disabled={busy} onClick={()=>act(async()=>{setRecheckNotice('');await api('workspace/recheck-stop',{body:{}});setRecheckNotice('停止を再確認しました。最新の状態表示を確認してください。');reload();},'停止の再確認の結果を取得できませんでした。')}>停止を再確認</button> <span className="muted">終了の記録は、最大5分ほど後に届くことがあります。以前に承認された自動解放条件がそろう対象は、実行枠を解放することがあります。対象はこの依頼に限りません。再送はしません。</span></p>}
    {recheckNotice&&<p role="status" ref={recheckResult} tabIndex={-1}>{recheckNotice}</p>}
    {releaseNotice&&<p role="status">{releaseNotice}</p>}{canManuallyRelease&&(releaseConfirm?<div className="notice"><p ref={releaseHeading} tabIndex={-1}><strong>この依頼の実行枠だけを手動で解放しますか？</strong></p><p>元の依頼は保留の記録として残ります。同じ依頼を再送・再実行しません。{v.external==='unknown'&&'AI 側で処理が進んだかどうかも未確認のままです。'}</p><button className="primary" disabled={busy||!releaseConfirmationMatches} onClick={()=>act(async()=>{if(!releaseConfirmationMatches)return;try{await api(`workspace-requests/${id}/release-local-slot`,{body:{digest:releaseConfirm.digest}});}finally{setReleaseConfirm(null);reload();}},'実行枠を解放できたか確認できません。再送せず、表示を再取得して結果を確認してください。')}>実行枠を手動で解放する</button> <button disabled={busy} onClick={()=>{returnToRelease.current=true;setReleaseConfirm(null);}}>解放せずに戻る</button></div>:<p><button ref={releaseOpener} disabled={busy} onClick={()=>{setReleaseNotice('');setReleaseConfirm({request:id,digest:releaseDigest});}}>実行枠の手動解放に進む</button> <span className="muted">この操作ではまだ解放しません。</span></p>)}
  </div>;
}
const active=s=>s==='approved'||s==='running';
const testText=t=>!t?'記録なし':t.pass===true?`合格${t.counts?.tests?`（${t.counts.pass}/${t.counts.tests}件）`:''}`:'合格の記録なし';
const plainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/i.test(value);
const validExpectation=value=>plainObject(value)&&(Object.keys(value).length===1&&Object.hasOwn(value,'out')||value.rejected===true&&Object.keys(value).every(key=>key==='rejected'||key==='messageIncludes')&&(!Object.hasOwn(value,'messageIncludes')||typeof value.messageIncludes==='string'));
const validRetainedChange=value=>plainObject(value)&&typeof value.input==='string'&&validExpectation(value.before)&&(value.after===null||validExpectation(value.after));
function Expectation({value}){
  if(value.rejected===true)return <>{value.messageIncludes?`例外のメッセージに「${value.messageIncludes}」が含まれること`:'例外になること'}</>;
  return <code>{JSON.stringify(value.out)}</code>;
}
function RetainedExampleChanges({changes}){
  return <div><p><strong>前回の納品テスト例から、次の変更を行います。</strong>実装開始前に、変更前と変更後を確認してください。</p><ol>{changes.map((change,index)=><li key={`${change.input}:${index}`}><p>入力：<code>{JSON.stringify(change.input)}</code></p><p>変更前：<Expectation value={change.before}/></p><p>変更後：{change.after===null?'納品テストの必須例から外します。':<Expectation value={change.after}/>}</p></li>)}</ol></div>;
}
function PlanSource({dialogId,revision,resumeFrom,specificationOrigin}){
  const origin=specificationOrigin??{dialogId,revision};
  if(typeof origin.dialogId==='string'&&Number.isSafeInteger(origin.revision))return <p className="muted">この計画の元：{typeof origin.request==='string'&&`依頼 ${origin.request.slice(-10)} ・ `}会話 {origin.dialogId.slice(-8)} ・ 仕様第{origin.revision}版</p>;
  if(resumeFrom)return <p className="muted">保留中の依頼 {typeof resumeFrom.request==='string'?resumeFrom.request.slice(-10):'（記録未確認）'} の保存済み仕様{Number.isSafeInteger(resumeFrom.revision)?`（第${resumeFrom.revision}版）`:''}を引き継いだ計画です。新しい会話の仕様版は作っていません。</p>;
  return null;
}
const validDeadline=due=>Number.isSafeInteger(due)&&due>0&&Number.isFinite(new Date(due).getTime());
function NextStep({step,go}){
  if(!step)return <p role="status">次の操作を確認できません。記録を再取得してください。</p>;
  return <div className="workspace-next">
    <span>{step.message}</span>
    <button className="primary" type="button" onClick={()=>go(step.tab)}>{step.label}</button>
  </div>;
}
export function WorkspaceRequest({id,dialogId,selectedPlanDialog,tab,revision,editingSpecification,busy,act,navigate,reload,refresh,preview,existingOnly,connection,workTargets,workTargetReady,workTargetIssue,workTargetKind,deliverySource,consult,canCreate}){
  const [mode,M]=useState('new'),[generation,G]=useState(0),[view,V]=useState(null),[confirm,C]=useState(null),[clock,N]=useState(()=>Date.now()),[confirmResetReason,R]=useState('');
  const route=`workspace-requests/${id}`,plan=view?.plan,state=plan?.state,last=useRef(null);
  const confirmHeading=useRef(null),approvalOpener=useRef(null),returnToApproval=useRef(false),deadlineLabel=useRef(null);
  useEffect(()=>{
    const ctrl=new AbortController();
    let pending=false,shouldPoll=false;
    async function load(){
      if(pending)return;
      pending=true;
      try{
        const value=await api(route,{signal:ctrl.signal});
        if(ctrl.signal.aborted)return;
        shouldPoll=active(value?.plan?.state);
        V(value);
      }catch(error){
        if(ctrl.signal.aborted)return;
        const transient=error instanceof TypeError||error.status>=500;
        shouldPoll=transient;
        // A previous read can still be inspected. Never show approval controls on stale data.
        V(previous=>transient&&(tab===3||tab===4)&&previous?.plan?{...previous,stale:true}:{failed:true,status:error.status,auth:error.auth});
      }finally{pending=false;}
    }
    void load();
    const timer=setInterval(()=>{if(shouldPoll&&!document.hidden)void load();},1500);
    const onVisible=()=>{if(!document.hidden)void load();};
    document.addEventListener('visibilitychange',onVisible);
    return()=>{ctrl.abort();clearInterval(timer);document.removeEventListener('visibilitychange',onVisible);};
  },[route,generation,refresh,tab]);
  useEffect(()=>{const previous=last.current;last.current=state;if(previous!==state&&state)reload();},[state]);
  useEffect(()=>{
    const due=plan?.due;
    if(state!=='draft'||!validDeadline(due)||clock>=due)return;
    const delay=Math.max(0,Math.min(due-Date.now(),2147483647));
    const timer=setTimeout(()=>N(Date.now()),delay);
    return ()=>clearTimeout(timer);
  },[plan?.due,state,clock]);
  const heading={1:'作業対象',2:'計画と承認',3:'進捗',4:'成果物'}[tab];
  if(!heading)return null;
  // Guidance only: this status is probed without the plan's contract, so it never disables approval;
  // the server re-checks qualification with the contract when approving.
  const notConnected=!preview&&connection&&connection.state!=='ready';
  const targetMissing=!preview&&connection?.reason==='target-not-registered';
  const destination=preview?'外部送信なし（独立Preview）':`${connection?.label??'OpenAI Codex'}`;
  const fromDelivery=workTargets?.automaticNew===true&&['existing','delivered'].includes(workTargetKind)&&(!workTargets.existing||deliverySource);
  const requestedMode=fromDelivery?'delivered':existingOnly||workTargets?.new===false?'existing':mode;
  const missingPlanDetails=fromDelivery?!deliverySource:workTargets?.automaticNew===true&&requestedMode==='new'&&!workTargetReady;
  const now=Math.max(clock,Date.now()),dueValid=validDeadline(plan?.due),expired=!!plan&&(!dueValid||now>=plan.due);
  const step=planStep(plan,revision,expired);
  const go=t=>navigate(id,t);
  const recordedStages=plan?.stages?.filter(key=>Object.hasOwn(stages,key))??[];
  const retainedChangePlan=!!plan&&(Object.hasOwn(plan,'retainedExampleChanges')||Object.hasOwn(plan,'retainedChangesDigest'));
  const validRetainedChangePlan=!retainedChangePlan||(digest(plan.digest)&&Array.isArray(plan.retainedExampleChanges)&&plan.retainedExampleChanges.length>0&&plan.retainedExampleChanges.every(validRetainedChange)&&digest(plan.retainedChangesDigest));
  const confirmationMatches=confirm&&confirm.digest===plan?.digest&&confirm.dialogId===plan?.dialogId&&confirm.revision===plan?.revision&&(!retainedChangePlan||confirm.retainedChangesDigest===plan?.retainedChangesDigest);
  const useSelectedPlanDialog=!preview&&selectedPlanDialog===true&&typeof dialogId==='string';
  useEffect(()=>{
    if(!confirm)return;
    if(state==='draft'&&confirm.digest===plan.digest&&confirm.dialogId===plan.dialogId&&confirm.revision===plan.revision&&(confirm.retainedChangesDigest??null)===(plan.retainedChangesDigest??null))return;
    if(!plan)R('計画を読み直せなかったため、最終確認を解除しました。内容を再取得して確認してください。');
    else R('計画内容または版が更新されたため、最終確認を解除しました。もう一度内容を確認してください。');
    returnToApproval.current=!!confirmHeading.current?.parentElement?.contains(document.activeElement);
    C(null);
  },[confirm,plan,state]);
  const confirmOpen=!!confirm;
  useEffect(()=>{if(confirmOpen)confirmHeading.current?.focus();else if(returnToApproval.current){returnToApproval.current=false;(approvalOpener.current?.disabled?deadlineLabel.current:approvalOpener.current)?.focus();}},[confirmOpen]);
  return <><h2>{heading}</h2>{view?.stale&&<p className="notice" role="status">{heading}を更新できませんでした。前回取得した記録を表示しています。 <button onClick={()=>G(n=>n+1)}>{heading}を再取得</button></p>}
    {!view?<p role="status">読み込み中…</p>:view.failed&&[401,403].includes(view.status)?<div role="status" className="notice"><p>{view.status===401?'LORDへの接続を確認できません。接続画面を開き、必要に応じて起動時のコードで接続してください。':view.auth==='access-required'?'Cloudflare Access の認証を確認できません。公開URLを開き直してログインしてください。':'この記録を閲覧する権限を確認できません。公開URLで所有者のログイン状態を確認してください。'}</p><a href="/request-ui/" target="_blank" rel="noopener noreferrer">{view.status===401?'別のタブでLORDに接続':'別のタブでログインを確認'}</a> <button onClick={()=>G(n=>n+1)}>接続後に記録を再取得</button></div>:view.failed?<p>記録を取得できません。自動で作業を再送しません。 <button onClick={()=>G(n=>n+1)}>再取得</button></p>:
    tab===1?(plan?<><PlanSource dialogId={plan.dialogId} revision={plan.revision} resumeFrom={plan.resumeFrom} specificationOrigin={plan.specificationOrigin}/><NextStep step={step} go={go}/></>:<><p>{preview?'独立Previewの合成仕様を使用します。外部のAIや実リポジトリは使いません。':'承認された作業範囲を専用コピーで扱います。元のリポジトリには反映しません。'}</p>{useSelectedPlanDialog&&revision&&<p className="notice">この計画の元：会話 {dialogId.slice(-8)} ・ 仕様第{revision}版</p>}{targetMissing?<div className="notice" role="status"><p><strong>作業対象の登録が必要です</strong></p><p>仕様案は保存済みです。新規プロジェクトでも、テストと独立検収の方法を登録してから計画を作ります。この画面ではまだ登録できません。</p><p>実装はまだ始まっていません。<a href={`#request=${id}&tab=0`}>会話に戻って相談を続ける</a>こともできます。</p></div>:<>{fromDelivery?<p>作業対象：{deliverySource?`納品物の専用コピー（依頼 ${deliverySource.request.slice(-10)}・仕様第${deliverySource.revision}版）`:'元の納品物（会話タブで納品時の仕様を添付してください）'}</p>:existingOnly?<p>作業対象：承認済みの合成リポジトリの専用コピー</p>:<label>作業対象<select value={requestedMode} onChange={e=>M(e.target.value)}>{workTargets?.new!==false&&<option value="new">新規プロジェクト</option>}{workTargets?.existing!==false&&<option value="existing">既存リポジトリの専用コピー</option>}</select></label>}{editingSpecification?<p role="status">仕様を編集中です。変更を保存するか、編集を閉じてから計画を作成してください。</p>:<p className="muted">計画を作成しても作業は始まりません。作成後、この依頼の仕様は編集できなくなります。</p>}<button className="primary" disabled={!revision||busy||missingPlanDetails} onClick={()=>act(async()=>{const from=location.hash;V(await api(route+'/plan',{body:{mode:requestedMode,revision,...(useSelectedPlanDialog?{dialogId}:{}),...(fromDelivery?{deliverySource:{request:deliverySource.request,digest:deliverySource.digest}}:{})}}));if(location.hash===from)navigate(id,2);},'計画の作成結果を確認できません。「計画と承認」で作成済みか確認してください。この操作で実装は開始されません。')}>作業領域の計画を作る</button>{missingPlanDetails?<p>{workTargetIssue??'計画に必要な作業範囲・検収例がまだ揃っていません。'} <a href={`#request=${id}&tab=0`}>同じ会話で相談</a>できます。「計画に進むために足りない点を確認して」と伝えるだけで大丈夫です。</p>:!revision&&<p className="muted">計画にできる仕様がまだありません。相談で目的・成果物・完了条件を具体化してください。</p>}</>}</>):
    tab===2?(!plan?<NextStep step={step} go={go}/>:<>
      <p role="status"><strong>{state==='draft'&&expired?(dueValid?'承認期限が切れています':'承認期限を確認できません'):status[state]}</strong></p><PlanSource dialogId={plan.dialogId} revision={plan.revision} resumeFrom={plan.resumeFrom} specificationOrigin={plan.specificationOrigin}/>
      {plan.resumeFrom&&<p>保留中の依頼 {plan.resumeFrom.request.slice(-10)} の仕様を引き継いだ新しい計画です。前回の試行や未確認の成果は引き継ぎません。</p>}
      <dl className="consent approval-summary">
        <div><dt>何を作るか</dt><dd><p>{plan.goal}</p>{plan.specification&&<><p>要求：{plan.specification.requirements||'未記載'}</p><p>成果物：{plan.specification.outputs||'未記載'}</p></>}</dd></div>
        <div><dt>どこを変更するか</dt><dd><p>{plan.baseline.deliverySource?`納品物の専用コピー（依頼 ${plan.baseline.deliverySource.request.slice(-10)}）`:plan.baseline.commit?'固定した版の専用コピー（元のリポジトリには反映しません）':'空の専用作業領域（新規）'}</p><ul>{plan.scope.map(p=><li key={p.path}><code>{p.path}</code>：{p.ops.map(o=>opLabel[o]).join('、')}</li>)}</ul>{plan.baseline.commit&&<details><summary>基準コミット</summary><code>{plan.baseline.commit}</code></details>}</dd></div>
        <div><dt>何をもって完了か</dt><dd><ul><li>{plan.test.files.join('、')} のテストに合格</li><li>実装とは別の担当による実装後レビュー</li><li>独立した動作検収に合格</li></ul>{plan.retainedExamples&&<details><summary>納品物の test/main.test.mjs に含める例</summary><ul>{plan.retainedExamples.map(([input,expect],i)=><li key={i}><code>{JSON.stringify(input)}</code> → {expect.rejected?(expect.messageIncludes?`例外のメッセージに「${expect.messageIncludes}」が含まれること`:'例外になること'):<code>{JSON.stringify(expect.out)}</code>}</li>)}</ul></details>}{plan.acceptance&&<details><summary>独立検収の入力と期待結果</summary><ul>{plan.acceptance.map(([input,expect],i)=><li key={i}><code>{JSON.stringify(input)}</code> → {expect.rejected?(expect.messageIncludes?`例外のメッセージに「${expect.messageIncludes}」が含まれること`:'例外になること'):<code>{JSON.stringify(expect.out)}</code>}</li>)}</ul></details>}<p className="muted">指摘があれば最大{plan.repairLimit}回まで自動で修正します。</p></dd></div>
        {retainedChangePlan&&<div><dt>前回の納品テスト例の変更</dt><dd>{validRetainedChangePlan?<RetainedExampleChanges changes={plan.retainedExampleChanges}/>:<p className="notice" role="status">納品テスト例の変更内容または確認用ダイジェストが不正です。安全のため承認できません。計画を作り直してください。</p>}</dd></div>}
        <div><dt>どのAIに何を送るか</dt><dd>{preview?<p>外部には送信しません（独立Preview）。</p>:<p>送信先：{destination}。目的・許可したソース、差分、テスト結果を送信します。</p>}{plan.localInstructions&&<p>承認済みのローカルSkills・指示を使用します。</p>}<p className="muted">承認した送信先を無断で変えたり、別のAIへ切り替えたりはしません。自動公開・push・元リポジトリへの反映はしません。</p></dd></div>
        <div><dt>追加費用</dt><dd><p>{fundingLabels[plan.fundingMode]??'利用枠のみ'}・追加購入なし（最大{plan.maxStarts}回の起動まで）</p>{plan.continueAfterUnknown&&<p className="muted">結果不明時は、ローカル終了と領域確認後に別依頼のみ許可します（元試行は保留・再送なし）。</p>}</dd></div>
      </dl>
      {state==='draft'&&<p ref={deadlineLabel} tabIndex={-1} className="muted">承認の受付期限：{dueValid?new Date(plan.due).toLocaleString('ja-JP'):'期限を確認できません'}{dueValid&&<ExpiryCountdown due={plan.due}/>}</p>}
      {state==='draft'?<>
        {notConnected&&<p className="notice" role="status">実装用AIとの接続をこの画面では確認できていません。承認しても開始できない場合があります（その場合は何も送信されません）。<a href="#home">接続の状態を見る</a></p>}
        {expired&&(!consult||preview||canCreate!==true)&&<p className="notice">現在の計画は承認できません。<a href={`#request=${id}&tab=1`}>元の仕様を確認</a>し、新しい相談を作成できるときに計画を作り直してください。</p>}
        {confirm?<div className="notice"><p ref={confirmHeading} tabIndex={-1}>{expired?(dueValid?'承認の受付期限を過ぎました。':'承認の受付期限を確認できません。'):<><strong>「{plan.goal}」の実行を承認しますか？</strong>承認すると、この計画の範囲で作業が始まります。</>}</p><PlanSource dialogId={plan.dialogId} revision={plan.revision} resumeFrom={plan.resumeFrom} specificationOrigin={plan.specificationOrigin}/>{retainedChangePlan&&<><label className="check"><input type="checkbox" checked={!!confirmationMatches&&confirm.acknowledged} onChange={e=>C({...confirm,acknowledged:e.target.checked})} disabled={busy||!confirmationMatches||!validRetainedChangePlan}/>上に表示されたテスト例の変更・削除を、この版に適用することに同意します。</label></>}<div className="review-actions"><button className="primary" disabled={busy||!confirmationMatches||expired||retainedChangePlan&&(!validRetainedChangePlan||!confirm.acknowledged)} onClick={()=>{if(!dueValid||Date.now()>=plan.due){N(Date.now());return;}act(async()=>{if(!confirmationMatches||retainedChangePlan&&(!validRetainedChangePlan||!confirm.acknowledged))return;const from=location.hash;try{await api(route+'/approve',{body:retainedChangePlan?{digest:confirm.digest,retainedChangesDigest:confirm.retainedChangesDigest}:{digest:confirm.digest}});if(location.hash===from)navigate(id,3);}finally{C(null);G(n=>n+1);}},'承認が受け付けられたか確認できません。自動で再送しません。「進捗」で記録を確認してください。');}}>この内容で実行を承認</button> <button disabled={busy} onClick={()=>{returnToApproval.current=true;C(null);}}>承認せずに戻る</button></div></div>
        :<><button ref={approvalOpener} className="primary" disabled={busy||expired||!validRetainedChangePlan} onClick={()=>{if(!dueValid||Date.now()>=plan.due){N(Date.now());return;}R('');C({digest:plan.digest,dialogId:plan.dialogId,revision:plan.revision,...(retainedChangePlan?{retainedChangesDigest:plan.retainedChangesDigest,acknowledged:false}:{})});}}>承認に進む</button> <span className="muted">この操作ではまだ開始しません。</span>{confirmResetReason&&<p className="notice" role="status">{confirmResetReason}</p>}</>}
        {!preview&&consult&&canCreate===true?<p>{expired?'受付期限が切れました。元の仕様を引き継ぎ、新しい相談で計画を作り直せます。':'この計画を変更する場合は、元の仕様を添付して別の相談を始められます。'} <button type="button" disabled={busy} onClick={()=>consult('この仕様をもとに、次の点を変更したいです：\n',id)}>仕様を引き継いで相談（まだ送信しません）</button></p>:<p><a href={`#request=${id}&tab=0`}>相談の内容を見る</a></p>}</>
      :<><p>承認済みの計画（閲覧のみ）</p><NextStep step={step} go={go}/></>}
    </>):tab===3?(!plan||state==='draft'?<NextStep step={step} go={go}/>:<>
      <p role="status"><strong>{status[state]}</strong></p><PlanSource dialogId={plan.dialogId} revision={plan.revision} resumeFrom={plan.resumeFrom} specificationOrigin={plan.specificationOrigin}/>{state==='held'&&plan.interruption&&!view.stale?<Interruption value={plan.interruption} id={id} busy={busy} act={act} reload={()=>G(n=>n+1)}/>:<p className={state==='held'?'notice':'muted'}>{away[state]}</p>}
      {active(state)&&<p role="status">{recordedStages.length>0&&<>最後の記録：<strong>{stages[recordedStages.at(-1)]}</strong> · </>}進捗は自動で更新されます。</p>}
      <ol aria-label="進捗">{recordedStages.map((k,i)=><li key={i}>{stages[k]}</li>)}</ol>
      {state==='delivered'&&plan.delivery&&<button className="primary" onClick={()=>go(4)}>成果物を見る</button>}
      {state==='held'&&plan.hold&&<div className="notice"><p><strong>保留の記録</strong>：{plan.hold.reason}</p>{plan.hold.stage&&<p>最後の工程：{plan.hold.stage}。</p>}{plan.hold.testFailure&&<p>{plan.hold.testFailure}</p>}</div>}
      {state==='held'&&<p><a className="button primary" href={`#request=${id}&tab=0`}>相談に戻る</a> <span className="muted">同じ依頼を開きます。この操作では送信しません。</span></p>}
      {state==='held'&&consult&&canCreate!==true&&plan.interruption?.slot!=='held'&&<p>新しい相談の受付は現在確認できません。<a href="#home">ホームで下書きを保存</a>できます。</p>}
      {state==='held'&&!view.stale&&consult&&canCreate===true&&plan.interruption?.slot!=='held'&&<details><summary>新しい依頼として進める場合</summary><button onClick={()=>consult(`前回の依頼（${id.slice(-10)}）を踏まえ、次の進め方を相談したいです：\n`,preview?null:id)}>仕様を引き継いで新しい依頼を作る（まだ送信しません）</button></details>}</>):
    plan?.delivery?<><PlanSource dialogId={plan.dialogId} revision={plan.revision} resumeFrom={plan.resumeFrom} specificationOrigin={plan.specificationOrigin}/><Delivery id={id} delivery={plan.delivery} consult={view.stale?null:consult} preview={preview}/></>:<NextStep step={step} go={go}/>}
  </>;
}
function Delivery({id,delivery:d,consult,preview}){
  const changes=Array.isArray(d.changes)?d.changes:[],checks=d.evidence?.[0]?.checks,findings=Array.isArray(d.review?.findings)?d.review.findings:[];
  const changeLinks=useRef([]),diffSummaries=useRef([]);
  const openDiff=index=>{
    const summary=diffSummaries.current[index];
    if(!summary)return;
    summary.parentElement.open=true;
    summary.focus({preventScroll:true});
    summary.scrollIntoView({block:'start'});
  };
  const returnToChange=index=>{
    const link=changeLinks.current[index];
    if(!link)return;
    link.focus({preventScroll:true});
    link.scrollIntoView({block:'nearest'});
  };
  return <>
    <p className="notice"><strong>独立検収に合格し、納品されました。元のリポジトリには反映していません。</strong>取り込むかどうかは、内容を確認してあなたが決めます。</p>
    {d.test?.retainedExampleCount>0&&<p>指定した {d.test.retainedExampleCount} 件の例を <code>test/main.test.mjs</code> に収録し、実行して確認しました。</p>}
    <dl className="consent delivery-summary">
      <div><dt>変更したこと</dt><dd>{changes.length?<ul className="delivery-change-links">{changes.map((x,index)=><li key={x.path}><button ref={element=>{changeLinks.current[index]=element;}} type="button" onClick={()=>openDiff(index)}><code>{x.path}</code><span>{opLabel[x.op]??x.op}の差分を開く</span></button></li>)}</ul>:'変更なし'}</dd></div>
      <div><dt>確認できたこと</dt><dd><ul><li>テスト：{testText(d.test)}</li><li>実装後レビュー：{d.review?.verdict==='accept'?'承認（別担当）':'承認の記録なし'}{findings.length>0&&`・指摘 ${findings.length}件`}</li><li>独立検収：{d.evidence?.[0]?.verdict==='pass'?`合格${Number.isSafeInteger(checks)?`（${checks}件の確認）`:''}`:'合格の記録なし'}</li></ul>{findings.length>0&&<details><summary>レビューの指摘</summary><ul>{findings.map((f,i)=><li key={i}>{f}</li>)}</ul></details>}</dd></div>
      <div><dt>確認できなかったこと</dt><dd><ul><li>検収例・テストに含まれない入力や使い方での動作</li><li>あなたの実際の環境や元のリポジトリに取り込んだ後の動作</li></ul></dd></div>
    </dl>
    <h3>ファイルごとの差分</h3>
    {changes.map((x,index)=><details key={x.path} className="delivery-diff"><summary ref={element=>{diffSummaries.current[index]=element;}}><code>{x.path}</code>（{opLabel[x.op]??x.op}）</summary>{x.previous!==null&&<><h4>変更前</h4><pre>{x.previous}</pre></>}{x.content!==null&&<><h4>納品内容</h4><pre>{x.content}</pre></>}<button type="button" className="delivery-return" onClick={()=>returnToChange(index)}>「変更したこと」のこのファイルへ戻る</button></details>)}
    {consult&&<p><button onClick={()=>consult(`納品された成果（依頼 ${id.slice(-10)}）をもとに、次の点を修正したいです：\n`,preview?null:id)}>納品時の仕様を引き継いで修正を相談（まだ送信しません）</button></p>}
  </>;
}
