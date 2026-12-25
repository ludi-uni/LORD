import {approvalAttempts,approvalAttemptKey,approvalRecordMatches} from './approval-attempts.mjs';
import {createProjectSession} from './project-session.mjs';
import {projectQuarantined} from './orchestration-status.mjs';
import React,{useCallback,useEffect,useRef,useState,useId,useSyncExternalStore} from 'react';
import {createDraftStore} from './drafts.mjs';
import {localDraftRows,resolveLocalDraft,matchesDraftRequest} from './local-drafts.mjs';
import {createRoot} from 'react-dom/client';
import {Boundary} from '../boundary';
import {api,query,checked,requestId,recordId,approvalDiff,frozenPayload,readyBinding,types,isTransientReadFailure,watchTransientReadRecovery,sourceRequestReference,matchesSourceRequest,validSavedSpecificationChoice} from './client.mjs';
import {fundingLabels,includedOnly} from '../../g4b/codex-funding.mjs';
import {WorkspaceRequest} from './workspace-request.jsx';
import {ConversationHistory} from './conversation-history.jsx';
import {requestStep,retainedSelectionChange} from './workspace-steps.mjs';
import {RetainedCaseEditor,RetainedExamplesSummary,retainedExamples} from './retained-case-editor.jsx';
import {ProjectRunList} from './project-run-list.jsx';
import {detailComposer,openSystemFromSpec,systemSpecOrigin} from './detail-route.mjs';
import {readProjectRunRoute,projectRunListOrigin,openProjectRunFromList} from './project-run-route.mjs';
import {ProjectHome} from './project-home.jsx';
import {ProjectOrchestration,ParallelSettings,ProjectControls} from './project-orchestration.jsx';
import {DeliveryTotal,StatusBadge} from './delivery-status.jsx';
import {WindowsSettings} from './windows-settings.jsx';
import './style.css';

const tabs=['会話','仕様','計画と承認','進捗','成果物'];
const status={consult:'仕様未確定','plan-ready':'仕様を確認できます',approve:'承認待ち',blocked:'承認できません',expired:'承認受付終了','awaiting-start':'開始の記録待ち',working:'作業開始を観測',verifying:'検収手続の開始を観測','external-unknown':'外部結果が未確定','verification-failed':'検収不合格','verification-unavailable':'検収環境の問題・判定不能','delivery-failed':'検収合格・納品処理に失敗',delivered:'納品済み',held:'保留','held-deadline':'期限により保留',overdue:'計画の期限を超過','freshness-unknown':'継続・鮮度は不明','work-time-unknown':'作業時刻は不明','stopped-before-request':'モデル実行要求の送信前に停止','request-unconfirmed':'送信・受付を確認できない',preparing:'実行準備を観測','stage-limit-exceeded':'工程上限を超過',undetermined:'状態未確定',failed:'実行が正常終了しませんでした'};

function RequestStatus({stateKey,fallback='状態未確定'}){
  if(stateKey==='held'||stateKey==='held-deadline')return <StatusBadge state="held">{status[stateKey]}</StatusBadge>;
  if(stateKey==='delivered')return <StatusBadge state="delivered"/>;
  return status[stateKey]??fallback;
}
const labels={target:'対象',goal:'目的',version:'承認対象の版',outputs:'成果物',requirements:'要求（全件）',constraints:'制約（全件）',scope:'許可されたファイル・ディレクトリ',ops:'パスごとの許可操作',acceptance:'独立検収の条件',notVerified:'独立検収で保証されないこと',routes:'使用するAIと役割',budget:'起動回数上限',maxJPY:'費用上限',workDue:'作業期限',acceptUntil:'承認受付期限',destination:'外部送信先',content:'外部送信する内容',classification:'情報区分',effects:'外部作用と対象',irreversible:'取り消せない操作',tools:'使用ツール',conditions:'承認条件・状態'};
const reason={
  'native-resource-review-not-recomputed':'試験の資源確認はこの画面では再評価していません。','native-preflight-not-run':'実行前の環境確認は未評価です。','source-binding-not-revalidated':'元の仕様との束縛は読み取り時には再検証していません。',
  'consent-incomplete':'必要な同意情報が揃っていません。','consent-version-unsupported':'現在の承認方式に対応しない契約版です。','consent-execution-mismatch':'同意内容と実行条件が一致しません。',
  'external-unsettled':'未確定の処理が残っているため、後継計画は承認できません。','slot-occupied':'ローカル実行枠が使用中です。','external-quarantine':'過去の外部処理に伴う隔離が有効です。','qualification-unconfirmed':'実行先の資格を確認できません。',
  'approval-expired':'承認の受付期限を過ぎました。','not-draft':'現在、新規承認を受け付ける状態ではありません。','not-current-project':'この計画は現在の承認対象ではありません。','already-approved':'承認記録があります。'};
const identity={explicit:'保存された依頼',derived:'記録から導出',single:'単独の記録'};
const relation={improvement:'改善元',derivation:'派生元',branch:'分岐元'};
const stage={'plan-created':'計画を作成','launch-requested':'起動要求を記録','slot-reserved':'実行枠を予約','slot-acquired-by-transfer':'実行枠を移譲','slot-released':'ローカル枠を解放','slot-released-by-transfer':'ローカル枠を移譲','planning:accepted':'計画処理の受付','planning:started':'計画の開始を観測','detailing:accepted':'詳細化の受付','detailing:started':'詳細化の開始を観測','implementation:accepted':'実装の受付','implementation:started':'実装開始を観測','implementation-ended':'実装終了を観測','role-ended':'役割の出力を確認','static:started':'静的検査の開始','static-result':'静的検査の結果を記録','candidate-collected':'候補を回収','verification:started':'独立検収手続の開始','verification-result':'独立検収結果','delivered':'納品','held':'保留','external-unknown':'外部結果未確定','settlement-evidence-recorded':'精算証拠を記録','spec-created':'仕様の新版','approved':'承認','approval-expired':'承認受付期限に到達'};
const format=t=>Number.isSafeInteger(t)&&t>0?new Date(t).toLocaleString('ja-JP'):'時刻未記録';
const viewHref=(id,tab=0,planId)=>`#request=${id}&tab=${tab}${recordId(planId)?'&plan='+encodeURIComponent(planId):''}`;
const attentionViews={decisions:'判断待ち',deliveries:'成果物一覧',errors:'エラー一覧',held:'保留一覧',other:'その他'};
const attentionViewKeys=Object.keys(attentionViews);
const attentionViewGlyph={decisions:'◇',deliveries:'✓',errors:'!',held:'Ⅱ',other:'…'};
const attentionTab=x=>x.category==='arrived'?4:x.stateKey==='plan-ready'||x.action==='仕様を確認する'?1:x.category==='decide'||x.category==='waiting'?2:3;
const attentionStatus=x=>x.category==='arrived'?({viewed:'閲覧済み・内容未確認',confirmed:'確認済み'}[x.deliveryStatus]??'届いた成果物'):(
  {decide:'判断が必要',working:'作業を観測中',unknown:'状態の確認が必要',degraded:'問題を確認',maintenance:'保守の確認が必要',waiting:'実行条件待ち'}[x.category]??'状態を確認');
const preview=()=>!!document.querySelector('meta[name="lord-preview"]');
// One-time pairing code handed over by the launcher in the URL fragment; removed from the address bar immediately.
const takePairCode=()=>{const m=/^#pair=([a-f0-9]{32})$/.exec(location.hash);if(!m)return null;history.replaceState(null,'',location.pathname+location.search+'#home');return m[1];};
const initialPairCode=takePairCode();
const connectionStates=['ready','setup-required','reconnect-required'];
const validConnection=x=>x&&typeof x==='object'&&connectionStates.includes(x.state)&&typeof x.label==='string'&&(x.reason===null||typeof x.reason==='string');
const connectionReason={
  'environment-not-registered':['AIを動かす実行環境がまだ準備されていません。','初回の準備は、まだこの画面からは実行できません。下の「準備の手順」を設定担当者と確認してください。'],
  'environment-incomplete':['実行環境の準備が完了していません。','準備の手順を最後まで進めてください。'],
  'provider-unsupported':['設定された接続先には、まだ対応していません。','別のAIへ自動で切り替えることはしません。設定で対応済みの接続先を選んでください。'],
  'sign-in-required':['AIサービスへのログインが必要です。','公式のログイン手順でログインしてください。LORDはパスワードや認証情報を保存しません。'],
  'sign-in-expired':['ログインの有効期限が切れました。','もう一度ログインしてから、接続確認をやり直してください。'],
  'configuration-changed':['AIの設定やバージョンが変わったため、再確認が必要です。','接続確認をやり直してください。確認できるまで送信しません。'],
  'not-confirmed':['接続をまだ確認できていません。','接続確認を完了してください。'],
  'target-not-registered':['作業対象（リポジトリ・テスト・検収方法）が未登録です。','相談はできます。作業対象の登録はまだ画面からはできません（設定担当者が登録します）。'],
  'account-not-eligible':['このログインでは利用できません。','ChatGPTのサブスクリプションでログインしてください。APIキーは従量課金になるため使いません。'],
  'quota-unavailable':['利用枠を確認できないか、上限に達しています。','枠が戻ってから、もう一度「接続を確認」を押してください。'],
  'spend-unconfirmed':['追加の支出が起きないことを、まだ確認していません。','LORDからは確認できないため、契約画面であなたが確認してください。'],
  'unsafe-settings':['Codexの設定が、LORDの安全条件と一致しません。','LORDはあなたの設定を自動では変更しません。下の説明を確認してください。']};
// Detailed setup reasons (from the server's connection check). Each says why LORD cannot do it for you.
const setupReason={
  'not-prepared':'「AIに接続」を押すと、LORD 専用の環境を準備し、Codex を起動して設定・ログイン状態・利用枠を確認します。相談の本文は送信されません。',
  'unsupported-platform':'この環境（Windows以外）では準備できません。',
  'codex-not-installed':'Codex が見つかりません。LORD は自動でインストールしません。OpenAI の公式配布元から、あなたがインストールしてください。',
  'codex-version-mismatch':'インストールされている Codex が、承認済みの版と異なります。LORD は自動で更新・差し替えをしません。この版で使うには所有者による版の再承認が必要です。',
  'job-supervisor-missing':'作業の停止を確かめる仕組み（Windows Job Object の監督スクリプト）が見つかりません。LORD のファイル一式を確認してください。',
  'home-conflict':'LORD 専用の Codex 設定フォルダーを、安全な場所（LORD の保存先の中、普段の Codex の設定とは別）に用意できませんでした。普段の設定は使わず、変更もしません。',
  'sign-in-required':'Codex にログインしていません。「Codexの公式ログインを開く」から、あなた自身でログインしてください。',
  'sign-in-expired':'Codex のログインが切れました。もう一度ログインしてから「接続を確認」を押してください。入力中の下書きは残っています。',
  'account-not-subscription':'ChatGPT のサブスクリプション以外（APIキーなど）でログインしています。従量課金を避けるため使いません。',
  'quota-exhausted':'利用枠の上限に達しています。枠が戻るまで送信できません。',
  'quota-unknown':'利用枠を読み取れませんでした。確認できるまで送信しません。',
  'credits-present':'「利用枠のみ」では、残高があると枠を超えたときにクレジットを消費する可能性があるため停止します。消費を許可する場合は「既存クレジットだけ」を選んでください。',
  'credits-unconfirmed':'上限のあるクレジット残高か確認できないため接続できません。',
  'funding-changed':'利用費用の設定を変更しました。「接続を確認」を押してください。',
  'paid-limit-unavailable':'現在のCodex接続では追加課金の上限を保証できません。別の設定を選んでください。',
  'personal-instructions':'LORD 専用の Codex 設定フォルダーに指示ファイル（AGENTS.md）があります。相談と一緒に送られるおそれがあるため使いません。LORD はこのファイルを変更しません。',
  'personal-skills':'Codex で個人のスキルが有効です。LORD からは安全に無効化できないため使いません。',
  'unsafe-config':'Codex の実効設定が、LORD の条件（サンドボックス・通信無効など）と一致しません。LORD は設定を変更しません。',
  'check-not-settled':'確認用に起動した Codex の終了を確認できませんでした。もう一度確認してください。',
  'check-failed':'接続確認を完了できませんでした。もう一度確認してください。',
  'check-stale':'前回の確認から24時間以上たちました。もう一度「接続を確認」を押してください。',
  'configuration-changed':'Codex の版や設定が前回の確認から変わりました。もう一度確認してください。',
  'not-checked':'ログインが済んだら「接続を確認」を押してください。',
  'spend-unconfirmed':'追加の支出が起きないことは、LORD からは確認できません。下の内容を契約画面で確認し、記録してください。'};
const returnKey='lord.request-ui.connect-return';
const rememberReturn=()=>{try{sessionStorage.setItem(returnKey,location.hash);}catch{/* optional */}};
const takeReturn=()=>{try{const h=sessionStorage.getItem(returnKey);return h&&/^#request=/.test(h)?h:null;}catch{return null;}};
const readRoute=()=>{const h=location.hash.slice(1);if(!h||h==='home'||h==='list'||h==='projects'||h==='system'||attentionViewKeys.includes(h))return {page:h||'home'};if(h.startsWith('pair='))return {page:'home'};const oldTabs={'チャット':'home','仕様':'home','案件':'list','受け取り':'deliveries','リソース':'system','接続先':'system','設定':'system'};
  const prior=Object.keys(oldTabs).find(name=>encodeURIComponent(name)===h||name===h);
  if(prior)return {page:oldTabs[prior]};
  const p=new URLSearchParams(h),projectRun=readProjectRunRoute(p);if(projectRun)return projectRun;
  return requestId(p.get('request'))&&/^[0-4]$/.test(p.get('tab')??'0')?{page:'detail',id:p.get('request'),tab:Number(p.get('tab')??0),planId:recordId(p.get('plan'))?p.get('plan'):null}:{page:'invalid'};};
function useResource(path,kind,refresh,readBody=null) {
  const [value,S]=useState(null),gen=useRef(0);
  // Only the read-only request search uses a POST; keep terms out of URLs.
  const bodyKey=readBody?JSON.stringify(readBody):null;
  useEffect(()=>{if(!path)return;const controller=new AbortController(),n=++gen.current;
    const response=bodyKey===null?query(path,kind,controller.signal):api(path,{body:JSON.parse(bodyKey),signal:controller.signal}).then(x=>{
      if(x.searchApplied!==true)throw Error('search response required');return checked(x,kind);
    });
    response.then(data=>{if(n===gen.current&&!controller.signal.aborted)S({path,kind,bodyKey,refresh,data});},error=>{if(n===gen.current&&!controller.signal.aborted)S({path,kind,bodyKey,refresh,error});});
    return()=>{controller.abort();gen.current++;};
  },[path,kind,bodyKey,refresh]);
  return value?.path===path&&value?.kind===kind&&value?.bodyKey===bodyKey?value:{};
}
function useReturnFocus(href,data) {
  const restored=useRef(false);
  useEffect(()=>{
    if(!href||!data||restored.current)return;
    restored.current=true;
    const link=[...document.querySelectorAll('main a[href]')].find(a=>a.getAttribute('href')===href)
      ??[...document.querySelectorAll('main .request-title')].find(a=>a.dataset.request===new URLSearchParams(href.slice(1)).get('request'));
    if(link){link.focus({preventScroll:true});link.scrollIntoView({block:'nearest'});}
  },[href,data]);
}
function ReopenPage({keepTab,retry}) {
  return keepTab?<><p>このタブに未保存の本文があります。タブを開いたまま別のタブで接続を確認し、ここに戻ってください。</p>
    <a href="/request-ui/" target="_blank" rel="noopener noreferrer">別のタブで開く</a> <button onClick={retry}>このタブで再確認</button></>
    :<button onClick={()=>location.reload()}>このページを開き直す</button>;
}
function Load({result,retry,children,entry=false,keepTab=false,sheet=false}) {
  if(!result.error)return result.data?children(result.data):<p role="status">読み込み中…</p>;
  const access=result.error.auth==='access-required',transient=isTransientReadFailure(result.error);
  return <div role="status" className="notice"><p>{result.error.auth==='pairing-required'?'この情報を表示するにはLORDへの接続が必要です。':access?'Cloudflare Access による所有者の認証を確認できませんでした。':entry&&transient?'一時的に情報を取得できませんでした。接続が戻ったとき、画面に戻ったとき、または45秒ごとに読み取りを再試行します。送信や承認は再試行しません。':result.error.status===404?'記録がないか、現在の公開範囲では閲覧できません。':'情報を取得できませんでした。送信や承認は再試行していません。'}</p>
    {(!entry||!keepTab)&&<button onClick={retry}>{transient?'今すぐ再取得':'再取得'}</button>} {sheet?([401,403].includes(result.error.status)?<a href="/request-ui/" target="_blank" rel="noopener noreferrer">別のタブで接続を確認</a>:null):entry?<ReopenPage keepTab={keepTab} retry={retry}/>:access?<a href="/request-ui/" target="_blank" rel="noopener noreferrer">別のタブで接続を確認</a>:<a href="#list">依頼一覧へ</a>}</div>;
}
function Facts({value}) {
  if(value===null||value===undefined)return '未確定';
  if(Array.isArray(value)&&value.every(x=>typeof x==='string'))return <ul>{value.map((s,i)=><li key={i}>{s}</li>)}</ul>;
  if(typeof value==='object')return <pre>{JSON.stringify(value,null,2)}</pre>;
  return String(value);
}
function ConsentValue({item:i}) {
  const v=i.value;
  if(i.status!=='present')return ({none:'なし（明示）',unknown:i.required?'未確定':'省略（条件を満たす場合）',withheld:'値はありますが提供できません',na:'適用対象外'}[i.status]);
  if(i.key==='version'&&v&&typeof v==='object')return <>第{v.revision}版 · 同意形式 {v.consentVersion??'未確定'}<details><summary>内容の識別情報</summary><Facts value={v}/></details></>;
  if(i.key==='routes'&&v&&typeof v==='object')return <ul>{Object.entries(v).map(([k,x])=><li key={k}>{({planner:'計画','technical-review':'詳細化',worker:'実装'})[k]??k}：{typeof x==='string'?x:`${x?.model??'未確定'}（${x?.provider??'未確定'}）`}</li>)}</ul>;
  if(i.key==='ops'&&Array.isArray(v))return <ul>{v.map((x,n)=><li key={n}><code>{x.path}</code>：{x.ops?.map(o=>({read:'読み取り',add:'追加',edit:'編集',delete:'削除'})[o]??o).join('、')}</li>)}</ul>;
  if(i.key==='acceptance'&&Array.isArray(v))return <ol>{v.map((c,n)=><li key={n}>{c.required?'必須':'任意'} · {c.id} {c.cases?.map((t,j)=><details key={j}><summary>検収例 {j+1}</summary><p>入力</p><pre>{typeof t.input==='string'?t.input||'（空文字）':JSON.stringify(t.input)}</pre><p>期待結果</p><pre>{t.expect?.rejected?'例外（拒否）':JSON.stringify(t.expect?.out,null,2)}</pre></details>)}</li>)}</ol>;
  if(i.key==='workDue'||i.key==='acceptUntil')return format(v);
  if(i.key==='maxJPY'||i.key==='budget')return `${v} ${i.key==='maxJPY'?'円':'回'}`;
  return <Facts value={v}/>;
}
function Sheet({target,close,refresh,updated,attempts}) {
  const [refusal,setRefusal]=useState(null),[retryGeneration,recheck]=useState(0);
  const snapshotVersion=refresh+':'+retryGeneration;
  const path=`approvals/${target.kind}/${target.id}`, live=useResource(path,'approval',snapshotVersion), current=live.data?.approval;
  const [frozen,F]=useState(null),[previous,P]=useState(null),[note,N]=useState(''),[busy,B]=useState(false);
  const dialog=useRef(null), lock=useRef(false), alive=useRef(true);
  useEffect(()=>{alive.current=true;const prior=document.activeElement;dialog.current?.showModal();return()=>{alive.current=false;if(prior instanceof HTMLElement)queueMicrotask(()=>prior.focus());};},[]);
  useEffect(()=>{if(current&&current.id===target.id&&current.kind===target.kind&&!frozen)F(structuredClone(current));},[current,frozen,target]);
  const confirmed=approvalRecordMatches(frozen,current);
  const send=frozenPayload(frozen,{precheck:true}), [prepared,Q]=useState(null);
  const attemptKey=approvalAttemptKey(frozen);
  const priorAttempt=useSyncExternalStore(attempts.subscribe,()=>attempts.read(attemptKey));
  const uncertain=!!priorAttempt;
  const waitingForRead=refusal&&live.refresh!==snapshotVersion;
  const differences=frozen&&current&&!uncertain?approvalDiff(frozen,current):[], compared=previous&&frozen?approvalDiff(previous,frozen):[];
  const unknownApproval=target.kind===types[1]?'承認結果は未確認です。「状態を再取得」でこの試験の承認日時を確認してください。システム管理では試験の記録と実行枠の状態を確認できます。再送はしません。':'承認結果は未確認です。「状態を再取得」でこの計画の承認日時を確認してください。進捗タブでは対象計画の実行記録を確認できます。再送はしません。';
  const storageNotice='タブ間で承認の送信記録を確認できません。ブラウザーのサイトデータと接続状態を確認してから画面を開き直してください。';
  const attemptNotice=priorAttempt==='unavailable'?storageNotice:priorAttempt==='accepted'?'承認を受け付けました。進捗の記録を確認してください。':priorAttempt?unknownApproval:'';
  const readinessPath=target.kind===types[1]?'workspace/readiness':`projects/${target.id}/readiness`;
  useEffect(()=>{if(live.error||differences.length)Q(null);},[live.error,differences.length]);
  const canSubmit=!!send&&prepared?.frozen===frozen&&current&&!waitingForRead&&!differences.length;
  const checkReason=r=>({target:'対象を確認できません。',consent:'同意内容を満たしません。',binding:'固定した版・内容と一致しません。',state:'現在は承認待ちではありません。',deadline:'受付期限が過ぎています。',isolation:'隔離条件を満たしません。',resource:'利用可能な実行枠を確認できません。',qualification:'資格の記録を確認できません。',source:'契約と元の仕様の束縛を確認できません。',native:'ローカルの実行環境を確認できません。','workspace-review':'試験の資源確認を再現できません。'})[r]??'確認結果を取得できません。';
  async function prepare(){
    if(!send||!current||differences.length||lock.current||uncertain||waitingForRead||confirmed)return;
    lock.current=true;B(true);Q(null);setRefusal(null);N('承認前の条件を確認しています…');
    try{const r=await api(readinessPath,{body:send.body});if(!alive.current)return;
      if(readyBinding(r,frozen,send)){Q({frozen});N('ローカル条件を確認しました。まだ承認も実行もしていません。');}
      else N(checkReason(r.reason));
    }catch(error){if(alive.current){N('承認前の確認に失敗しました。承認は送信していません。');if([401,403].includes(error.status)){setRefusal(error);recheck(n=>n+1);}}}
    finally{lock.current=false;if(alive.current)B(false);}
  }
  async function approve(){
    if(!canSubmit||lock.current||uncertain||confirmed)return;
    lock.current=true;B(true);Q(null);N('');
    try{
      const scope=location.hash,newest=(await query(path,'approval')).approval;
      if(!alive.current||!dialog.current?.isConnected||location.hash!==scope)return;
      if(approvalRecordMatches(frozen,newest)||approvalDiff(frozen,newest).length){Q(null);N('内容または条件が変わりました。再取得し、差分を確認してください。');updated();return;}
      let outcome;
      try{
        outcome=await attempts.submit(attemptKey,()=>{
          N('承認を送信しています…');
          return api(send.route,{body:send.body});
        },()=>alive.current&&dialog.current?.isConnected&&location.hash===scope);
      }catch(error){
        if(alive.current){setRefusal(error);recheck(n=>n+1);N('承認要求は拒否されました。最新の条件と理由を確認してください。');}
      }
      if(alive.current&&outcome)N(outcome==='accepted'?'承認を受け付けました。進捗の記録を確認してください。':outcome==='unavailable'?storageNotice:outcome==='existing'?'':outcome==='cancelled'?'承認は送信していません。':unknownApproval);
      updated();
    }catch(error){if(alive.current){N('最新の承認条件を確認できないため、送信していません。');if([401,403].includes(error.status)){setRefusal(error);recheck(n=>n+1);}}}
    finally{lock.current=false;if(alive.current)B(false);}
  }
  const name=target.kind===types[1]?'資格化試験の確認':'計画・承認内容の確認';
  return <dialog ref={dialog} className="sheet" aria-labelledby="sheet-title" onCancel={e=>{e.preventDefault();if(!lock.current)close();}}>
    <header><h2 id="sheet-title">{confirmed?(target.kind===types[1]?'資格化試験の承認記録':'計画の承認記録'):name}</h2><button autoFocus disabled={busy} onClick={close}>閉じる</button></header>
    {live.error&&(refusal||uncertain)&&<p className="notice" role="status">{note||attemptNotice}</p>}
    {refusal&&[401,403].includes(refusal.status)&&<p>接続・認証の状態を確認してください。<a href="/request-ui/" target="_blank" rel="noopener noreferrer">別のタブで接続を確認</a></p>}
    <Boundary label="承認シート"><Load result={live} retry={updated} sheet>{()=>frozen?<>
      {target.kind===types[1]&&<p>この承認は試験1回だけを対象とし、通常依頼の実行や資格の付与ではありません。</p>}
      <dl className="consent">{frozen.items.map(i=><div key={i.key}><dt>{labels[i.key]}</dt><dd><ConsentValue item={i}/>{i.key==='ops'&&JSON.stringify(i.value)?.includes('"delete"')&&<strong>削除操作を含みます。</strong>}</dd></div>)}</dl>
      <p>{frozen.afterApproval.description} <small>{confirmed?'（承認内容に含まれる処理の説明）':'（LORDの処理説明）'}</small></p>
      {refusal&&!waitingForRead&&current?.blockers.length>0&&<ul aria-label="現在の阻止理由">{current.blockers.map(r=><li key={r}>{reason[r]??r}</li>)}</ul>}
      {!uncertain&&!confirmed&&frozen.blockers.length>0&&<details><summary>技術詳細：サーバーの判定根拠</summary><Facts value={frozen.blockers}/></details>}
      {!!(differences.length||compared.length)&&<section className="notice" role="status"><strong>{differences.length?'確認後に内容が変わりました。':'前回確認した内容との差分'}</strong><p>{(differences.length?differences:compared).map(k=>labels[k]??k).join('、')}</p>{(differences.length?differences:compared).filter(k=>k!=='conditions').map(k=><details key={k}><summary>{labels[k]??k} の前後</summary><Facts value={(differences.length?frozen:previous)?.items.find(i=>i.key===k)}/><Facts value={(differences.length?current:frozen)?.items.find(i=>i.key===k)}/></details>)}</section>}
      {!uncertain&&!confirmed&&(!send?<p>内容の閲覧のみ可能です。阻止条件を満たすまで承認できません。</p>:!canSubmit&&<p>最終承認の前に、この版の実行条件を確認してください。確認だけでは実行されません。</p>)}
      <footer><div className="approval-result" role="status">{confirmed?<strong>承認記録を確認しました：{format(current.approvedAt)}</strong>:(busy?note:'')||attemptNotice||note|| (differences.length?'内容または条件が変わりました。':(current?.blockers??[]).map(r=>reason[r]??'現在の条件では承認できません。').slice(0,2).join(' '))}</div><button disabled={busy} onClick={()=>{Q(null);if(differences.length&&current){P(frozen);F(structuredClone(current));N('');}updated();}}>{differences.length?'変更後の内容を確認':'状態を再取得'}</button>{send&&!confirmed&&<button disabled={busy||uncertain||!!waitingForRead||!!differences.length} onClick={prepare}>実行条件を確認</button>}{!confirmed&&<button className="primary" disabled={!canSubmit||busy||uncertain} onClick={approve}>この内容で{target.kind===types[1]?'試験を承認':'実行を承認'}</button>}</footer>
    </>:<p>確認内容を固定しています…</p>}</Load></Boundary>
  </dialog>;
}

const stepLabel={done:'完了',todo:'要対応',wait:'前の手順のあと',unknown:'未確認'};
function ConnectionCard({connections:x,setup,reload}) {
  const [busy,B]=useState(false),[note,N]=useState(''),[agree,G]=useState(false),[funding,chooseFunding]=useState(null);
  const currentMode=setup?.fundingMode??includedOnly;
  const fundingChanged=funding&&funding.previous!==currentMode;
  const selectedMode=fundingChanged?currentMode:funding?.mode??currentMode;
  const pendingFunding=selectedMode!==currentMode;
  const fundingInput=useRef(null);
  if(!x||!validConnection(x.consultation))return null;
  const c=x.consultation,w=validConnection(x.workspace)?x.workspace:null,ready=c.state==='ready',[what,next]=connectionReason[c.reason]??['接続の状態を確認できません。','接続確認を行ってください。'];
  const role=setup?.roles?.consultation,step=role?.step,detail=role?.reason?setupReason[role.reason]:null,back=ready?takeReturn():null;
  const checking='Codex の設定・アカウントの種類・利用枠を確認しています…（モデルへの送信はしません）';
  async function run(op,body={},message){
    if(busy)return;B(true);N(message);
    try{const r=await api('connection/'+op,{body});
      if(op==='funding'){G(false);chooseFunding(null);N('費用設定を「'+fundingLabels[r.mode]+'」に変更しました。');return;}
      if(op==='prepare'&&r?.ok===true){N('実行環境を準備しました。'+checking);await api('connection/check',{body:{}});}
      N('');
    }catch(error){N(op==='funding'&&error.status===409?'費用設定を適用できませんでした。現在の設定を確認して選び直してください。':'操作の結果を確認できませんでした。状態を再取得してください。');}
    finally{B(false);reload();}
  }
  const prep=['environment-not-registered','environment-incomplete','provider-unsupported'].includes(c.reason),login=['sign-in-required','sign-in-expired','account-not-eligible'].includes(c.reason);
  const steps=setup?[['LORDに接続','done'],['実行環境の準備（自動）',setup.prepared?'done':'todo'],['Codexの公式ログイン（あなた）',ready||['check','spend'].includes(step)?'done':step==='login'?'todo':'wait'],
    ['実効権限と利用枠の確認',ready||step==='spend'?'done':step==='check'?'todo':'wait'],['追加支出なしの確認（あなた）',ready?'done':step==='spend'?'todo':setup.spendConfirmedAt?'done':'wait']]
    :[['LORDに接続','done'],['実行環境の準備',prep?'todo':'done'],['公式ログイン',ready?'done':login?'todo':prep?'wait':'unknown'],['接続確認',ready?'done':prep||login?'wait':'todo']];
  return <section className="panel connection" aria-labelledby="connection-title"><h2 id="connection-title">AIとの接続</h2>
    {setup&&<>
      <label>利用費用 <select ref={fundingInput} aria-label="利用費用" aria-describedby="funding-description" disabled={busy} value={selectedMode} onChange={e=>{chooseFunding(e.target.value===currentMode?null:{mode:e.target.value,previous:currentMode});N('');}}>
        {Object.entries(fundingLabels).map(([mode,label])=><option key={mode} value={mode}>{label}{mode==='paid'?'（現在は接続不可）':''}</option>)}
      </select></label>
      <div id="funding-description" role="status">
        <p>適用中：{fundingLabels[currentMode]??'未確認'}{pendingFunding&&<> ／ 未適用：{fundingLabels[selectedMode]}</>}</p>
        {selectedMode==='paid'?<p className="notice">この設定では追加課金の上限を保証できないため、Codex の接続確認が通りません。</p>:
          selectedMode==='existing-credits'&&<p>利用枠に加え、既存のクレジットを消費できます。追加購入は許可しません。</p>}
        {pendingFunding&&<p>適用後は接続と費用の確認をやり直す必要があります。</p>}
        {fundingChanged&&<p>他の操作で費用設定が変わりました。現在の設定を確認して選び直してください。</p>}
      </div>
      <div className="review-actions">
        <button disabled={busy||!pendingFunding} onClick={()=>run('funding',funding,'費用設定を変更しています…')}>費用設定を適用</button>
        {pendingFunding&&<button disabled={busy} onClick={()=>{chooseFunding(null);N('');fundingInput.current?.focus();}}>適用中の設定に戻す</button>}
      </div>
    </>}
    {note&&<p role="status">{note}</p>}{ready?<><p><strong>相談の送信先：{c.label}</strong>（接続を確認済み{setup?.checkedAt?`・${format(setup.checkedAt)}`:''}）</p>{back&&<p><a className="button primary" href={back} onClick={()=>{try{sessionStorage.removeItem(returnKey);}catch{/* optional */}}}>相談に戻る</a></p>}<p className="muted">接続の確認は、送信や作業の承認ではありません。送信と承認は毎回あなたが行います。</p></>:<>
      <p role="status"><strong>{what}</strong></p><p>次にすること：{detail??next}</p>
      <ol className="steps">{steps.map(([label,st])=><li key={label} data-state={st}>{label} <small>{stepLabel[st]}</small></li>)}<li data-state="available">相談を始める <small>下書きできます（送信は接続後）</small></li></ol>
      {setup?<div className="setup-actions">
        {step==='prepare'&&<button className="primary" disabled={busy} onClick={()=>run('prepare',{},'この PC の実行環境を準備しています…')}>AIに接続</button>}
        {step==='login'&&<><button className="primary" disabled={busy} onClick={()=>run('login',{},'Codex の公式ログインを開いています…')}>Codexの公式ログインを開く</button> {setup.loginOpenedAt&&<button disabled={busy} onClick={()=>run('check',{},checking)}>ログインが終わったら：接続を確認</button>}
          <p className="muted">別のウィンドウで Codex の公式ログインが開き、ブラウザーで OpenAI のログイン画面が表示されます。あなた自身でログインしてください。このログインは LORD 専用の Codex 設定フォルダーに対して一度だけ行い、以後はそれを使います。普段お使いの Codex の設定やログインは読み取り・変更・複製しません。LORD がパスワードや認証情報を見たり保存したりすることもありません（Codex が専用フォルダーに自分で保存します）。</p></>}
        {step==='check'&&<button className="primary" disabled={busy} onClick={()=>run('check',{},checking)}>接続を確認</button>}
        {step==='spend'&&<div className="notice"><p>{setup.spendStatement}</p><label className="check"><input type="checkbox" checked={agree} onChange={e=>G(e.target.checked)}/>契約画面で確認しました（LORD はこの内容を検証できないため、あなたの確認として記録します）</label><button className="primary" disabled={busy||!agree} onClick={()=>run('spend',{confirmed:true,statement:setup.spendDigest},'記録しています…')}>確認を記録</button></div>}
        <details><summary>この接続で行うこと・行わないこと</summary><ul><li>行うこと：この PC にある承認済みの版の Codex を確認し、作業の停止を確かめる仕組みを準備します。確認では Codex を一時的に起動し、実効設定・アカウントの種類・利用枠だけを読み取ります。</li><li>行わないこと：モデルへの送信、認証情報の閲覧・保存・複製、Codex の設定ファイルの変更、Codex のインストールや更新、別の AI への切り替え。</li><li>確認の有効期間は24時間です。期限切れやログイン切れのときは送信を止め、ここで再接続を案内します。下書きは残ります。</li></ul></details>
      </div>:<details><summary>準備の手順（設定担当者向け）</summary><p>この画面からは準備できない構成です。LORDの保存先にある <code>registration.mjs</code> に登録された実行環境を使います。</p><p>LORDは認証情報を保存・コピーしません。</p></details>}
      <p className="muted">入力した相談の下書きは、このブラウザーに保存されます。</p></>}
    {w&&<p className="muted">実装の実行先：{w.label} — {w.state==='ready'?'確認済み':(connectionReason[w.reason]?.[0]??'未確認')}</p>}
  </section>;
}
function DraftEditorNotice({editor,takeOver,retryEditor,recovered,dismissRecovery}) {
  const [retryFailed,showFailure]=useState(false);
  useEffect(()=>{if(editor!=='unavailable')showFailure(false);},[editor]);
  return <>
    {editor==='readonly'&&<p className="notice" role="status">このタブでは閲覧のみです。 <button type="button" onClick={()=>void takeOver()}>このタブで編集を引き継ぐ</button></p>}
    {editor==='pending'&&<p className="muted" role="status">編集できるか確認しています。</p>}
    {editor==='unavailable'&&<div className="notice" role="status"><p>{retryFailed?'まだ編集を再開できません。':'保存または編集権を確認できません。'} ブラウザーでこのサイトのデータを保存できることを確認してください。</p><button type="button" onClick={async()=>showFailure(!await retryEditor())}>保存と編集を再確認</button></div>}
    {typeof recovered==='string'&&<div className="notice" role="status"><p>このタブで保存できなかった本文です。タブを閉じる前にコピーしてください。</p><textarea aria-label="保存できなかった本文" readOnly value={recovered}/><button type="button" onClick={dismissRecovery}>コピー済みとして閉じる</button></div>}
  </>;
}
function consultationLength(text){
  const bytes=new TextEncoder().encode(text).length;
  return {bytes,over:text.length>1000||bytes>2200};
}
function ConsultationLimit({text}){
  const {bytes,over}=consultationLength(text);
  return <>
    <div id="consult-limit" className="muted">
      <span>{text.length} / 1000 文字（UTF-16）</span>
      <span>{bytes} / 2200 バイト（UTF-8）</span>
    </div>
    {over&&<p className="notice" role="alert">{text.length>1000?'文字数':'バイト数'}が上限を超えています。本文は保持しています。上限内に短くしてください。</p>}
  </>;
}
function StartConsult({draft,setDraft,start,busy,canCreate,creationPending,ready,persisted,editor,takeOver,retryEditor,recovered,dismissRecovery,legacyClosed}) {
  const editing=editor==='editing';
  const {over}=consultationLength(draft);
  return <section className="panel start">
    <h2>{legacyClosed?'依頼の下書き':'新しい相談'}</h2>
    <label htmlFor="new-consult">やりたいこと</label>
    <p id="consult-privacy" className="muted">公開できる情報だけを書いてください。{!legacyClosed&&'モデルやリポジトリはあとで選べます。'}</p>
    <textarea id="new-consult" aria-describedby="consult-privacy consult-limit consult-next" aria-invalid={over} value={draft} readOnly={!editing} placeholder="例：CSVの列を並べ替える小さなツールを作りたい" onChange={e=>setDraft(e.target.value)}/>
    <ConsultationLimit text={draft}/>
    <DraftEditorNotice {...{editor,takeOver,retryEditor,recovered,dismissRecovery}}/>
    <p id="consult-next">{legacyClosed?'ここで入力した内容はこのブラウザーの下書きです。プロジェクトに自動転記・送信されません。':ready===false?'AIとの接続前でも下書きを作成できます。接続が済むまで送信はできません。':'ここではAIに送信されません。次の画面で送信内容を確認できます。'}</p>
    <div className="start-actions">
      {legacyClosed?<a className="button primary" href="#projects">プロジェクトから依頼する</a>:<button className="primary" aria-describedby="consult-next" disabled={busy||creationPending||!canCreate||!editing||over} onClick={start}>相談を始める</button>}
      {draft&&<small role="status" className={persisted?'saved':'notice'}>{persisted?'このブラウザーに保存済み':'入力内容を保存できていません。ページを閉じる前に本文を控えてください。'}</small>}
    </div>
    {creationPending&&<small role="status">作成済みの相談を確認中です。新しい本文は混ぜず、下の案内から再開または確認してください。</small>}
    {legacyClosed?<p className="muted">旧相談の新規受付は終了しました。<a href="#system">資格の記録を確認する</a></p>:canCreate===false&&<small>現在、新しい相談は作れません（保留中の作業が実行枠を使用中か、受付を確認できません）。</small>}
  </section>;
}
function AttentionRow({item:x,open,view}) {
  const kind=view??x.view??'other',t=x.target;
  const key=t.planId??t.trialId??t.requestId;
  const heldError=x.views?.includes('held')&&x.views.includes('errors');
  const title=x.requestLabel||(!t.requestId?x.reason:(x.category==='arrived'?'納品された成果物':'名称未記録の依頼'));
  const label=kind==='held'?'保留':x.category==='arrived'?attentionStatus(x):status[x.stateKey]??attentionStatus(x);
  const content=<><span className={t.requestId?'attention-request':'attention-message'}>{title}</span><span className="attention-arrow" aria-hidden="true">›</span></>;
  return <article className="attention-row" data-view={kind}>
    <span className="attention-glyph" aria-hidden="true">{attentionViewGlyph[kind]??'·'}</span>
    <div className="attention-body">
      {requestId(t.requestId)?<a className="attention-primary" href={viewHref(t.requestId,attentionTab(x),t.planId)}>{content}</a>:
        recordId(t.trialId)?<button className="attention-primary" onClick={()=>open(types[1],t.trialId)}>{content}</button>:<a className="attention-primary" href="#system">{content}</a>}
      {t.requestId&&kind!=='deliveries'&&kind!=='decisions'&&title!==x.reason&&<p className="attention-reason">{x.reason}</p>}
      {kind==='decisions'&&x.action&&<p className="attention-reason">{x.action}</p>}
      <div className="attention-meta">{x.category==='arrived'&&x.deliveryStatus==='viewed'?<StatusBadge state="unconfirmed">{label}</StatusBadge>:<span className="attention-status">{label}</span>}{heldError&&<span className="attention-status" data-view={kind==='held'?'errors':'held'}>{kind==='held'?(status[x.stateKey]??'エラー'):'保留'}</span>}{key&&<small>#{key.slice(-10)}</small>}</div>
      {heldError&&<small>同じ依頼が保留とエラーの両方に表示されます。</small>}
      <details><summary>詳細・根拠</summary><p>{x.reason}</p>{x.impact&&x.impact!==x.reason&&<p>{x.impact}</p>}<p>{x.clearsWhen}</p>{x.stateKey==='system-block'&&Array.isArray(x.source)?<ul>{x.source.map((b,i)=><li key={i}>{reason[b.reason]??'システムで状態を確認してください。'}</li>)}</ul>:<Facts value={x.source}/>}</details>
    </div>
  </article>;
}
function focusNewConsult(){
  const input=document.getElementById('new-consult');
  input?.focus({preventScroll:true});
  input?.scrollIntoView({block:'center'});
}
// Records of the closed consultation flow stay reachable, but no longer lead the page.
// A condition reported by the system is named here even while the rest is folded.
function OlderRecords({refresh,system,shown,show,children}){
  const a=useResource('attention?limit=3&offset=0','attention',refresh),total=a.data?.total;
  const causes=[...new Set((system?.blockReasons??[]).map(item=>reason[item.reason]??'システムの状態を確認してください。'))];
  return <section className="older-records">
    {causes.length>0&&<div className="muted"><p>システムの確認事項</p><ul>{causes.map(text=><li key={text}>{text}</li>)}</ul></div>}
    {a.error&&<p className="notice" role="status">以前の方式の確認事項を取得できませんでした。「再取得」で確認してください。</p>}
    <details className="panel" open={shown} onToggle={event=>{if(event.target===event.currentTarget)show(event.currentTarget.open);}}>
      <summary>以前の方式の記録と詳細{total>0&&<strong>　{total}件</strong>}</summary>
      {shown&&children}
    </details>
  </section>;
}
function Home({refresh,reload,resume,resumeState,busy,open,startPanel,connections,setup,legacyClosed}) {
  const a=useResource('attention?limit=3&offset=0','attention',refresh);
  const initialLayout=useRef(true);
  useEffect(()=>{
    if(!initialLayout.current||(!a.data&&!a.error))return;
    initialLayout.current=false;
    // The inbox above the editor can push a resumed draft below the viewport.
    if(document.activeElement?.id==='new-consult')document.activeElement.scrollIntoView({block:'center'});
  },[a.data,a.error]);
  const changeToken=resumeState.previousToken;
  const c=useResource(changeToken?`changes?since=${changeToken}`:null,'changes',refresh),[allChanges,AC]=useState(false);
  return <>{!legacyClosed&&<div className="hero home-heading"><h1>ホーム</h1>
    <button type="button" onClick={focusNewConsult}>相談欄へ</button>
  </div>}
  <div className="home-work">
    <Load result={a} retry={reload}>{d=>{const attention=d.attention??[],counts=d.viewCounts??{},countFor=key=>Number.isSafeInteger(counts[key])?counts[key]:null;
      return <><nav className="attention-summary" aria-label="要対応の分類">{attentionViewKeys.map(key=><a key={key} href={'#'+key} data-view={key}><span>{attentionViews[key]}</span><strong>{countFor(key)===null?'—':`${countFor(key)}件`}</strong></a>)}</nav>
      <section className="panel attention-focus"><h2>優先して確認 <small>{d.total??attention.length}件中 {attention.length}件を表示</small></h2>{!attention.length?<><p>現在、優先して確認する項目はありません。</p>
        {legacyClosed&&<div className="workspace-next"><span>作業を始める前に、接続先の設定と送信許可を確認できます。</span><a className="button primary" href="#system">実行先・並列数を設定する</a></div>}</>:attention.map((x,i)=><AttentionRow item={x} open={open} key={JSON.stringify([x.stateKey,x.category,x.target,i])}/>)}</section></>;}}</Load>
    {startPanel}
  </div>
  <ConnectionCard connections={connections} setup={setup} reload={reload}/>
    <section className="panel"><h2>前回からの変化</h2><button disabled={busy||['created','comparison','saving'].includes(resumeState.kind)} onClick={resume}>{['created','comparison'].includes(resumeState.kind)?'今回の利用は記録済み':'今回の利用を記録して確認'}</button>
      {resumeState.kind==='saving'?<p role="status">基準を記録しています…</p>:resumeState.kind==='created'?<p role="status">今回の利用を基準として記録しました。次回の利用時から、記録された変化を確認できます。</p>:changeToken?<Load result={c} retry={reload}>{d=>{const changes=d.changes??[],visible=allChanges?changes:changes.slice(0,3);return <><p>前回の基準：{format(d.baseline?.at)}。記録 {changes.length} 件。</p><p className="muted">{d.coverage==='partial'?'記録の一部に未確認があるため、表示は確認できた範囲です。':'記録に基づく範囲のみ表示します。記録のない変化は判定できません。'}</p>{!changes.length?<p>前回の基準以降、記録された変化はありません。</p>:visible.map((x,i)=><p key={i}>{stage[x.kind]??x.kind} · {format(x.observedAt)} <small>{x.target.id}</small></p>)}{changes.length>3&&<button type="button" aria-expanded={allChanges} onClick={()=>AC(!allChanges)}>{allChanges?'変化を折りたたむ':`さらに ${changes.length-3} 件の変化を表示`}</button>}</>;}}</Load>:<p className="muted">今回の利用を記録すると、前回の利用記録からの変化を確認できます。</p>}
    </section></>;
}
function Pager({value,offset,set,limit}) {if((value.total??0)<=limit&&!offset)return null;return <div className="pager"><button disabled={!offset} onClick={()=>set(Math.max(0,offset-limit))}>前のページ</button><span>{Math.min(offset+1,value.total)}–{Math.min(offset+limit,value.total)} / {value.total} 件</span><button disabled={value.nextOffset===null||value.nextOffset===undefined} onClick={()=>set(value.nextOffset)}>次のページ</button></div>;}
function usePageFocus(scope,offset,result,selector) {
  const pending=useRef(null);
  useEffect(()=>{
    const request=pending.current;
    if(!request)return;
    if(request.scope!==scope||request.offset!==offset||result.error){pending.current=null;return;}
    if(!result.data)return;
    pending.current=null;
    if(document.activeElement===document.body)document.querySelector(selector)?.focus();
  },[scope,offset,result.data,result.error,selector]);
  return next=>{pending.current={scope,offset:next};};
}
function AttentionPage({legacyClosed,showGroup,view,refresh,reload,open,offset,setOffset,returnHref}) {
  const limit=8,a=useResource(`attention?view=${view}&limit=${limit}&offset=${offset}`,'attention',refresh);
  useReturnFocus(returnHref,a.data);
  const focusPage=usePageFocus(view,offset,a,'main .attention-row .attention-primary');
  return <><div className="hero"><h1>{legacyClosed?'以前の方式：':''}{attentionViews[view]} {a.data?.viewCounts&&<small className="view-total">{a.data.total}件</small>}</h1></div>{legacyClosed&&<p className="notice" role="note">受付を終了した以前の方式の記録です。いまの依頼は含みません。 <button type="button" onClick={()=>showGroup({held:'held',decisions:'waiting',deliveries:'completed',errors:'held'}[view]??'')}>いまの依頼を見る</button></p>}<Load result={a} retry={reload}>{d=>{const rows=d.attention??[],ready=!!d.viewCounts;return <section className="panel attention-list" data-view={view}>{!ready?<p role="status">分類情報を読み込めません。ホームから全体を確認してください。</p>:!rows.length?<p>この分類に表示する記録はありません。</p>:rows.map((x,i)=><AttentionRow item={x} open={open} view={view} key={JSON.stringify([x.stateKey,x.category,x.target,i])}/>)}{ready&&<Pager value={d} offset={offset} set={next=>{focusPage(next);setOffset(next);}} limit={limit}/>}</section>;}}</Load></>;
}
function LocalDrafts({drafts,draftStore,refresh,reload,busy,onResume,returnDialog}) {
  const [expanded,expand]=useState(!!returnDialog),[pending,setPending]=useState(null),[error,setError]=useState(false);
  const controller=useRef(null),back=useRef(returnDialog),summary=useRef(null);
  const available=id=>recordId(id)&&drafts[id].trim()&&!draftStore.resultFor(id);
  const ids=Object.keys(drafts).filter(available);
  const needsDialogs=ids.some(id=>id!=='new');
  const dialogs=useResource(expanded&&needsDialogs?'dialogs':null,'dialogs',refresh);
  const rows=expanded?localDraftRows(drafts,draftStore.resultFor,dialogs.data):[];
  useEffect(()=>()=>controller.current?.abort(),[]);
  useEffect(()=>{
    if(!back.current||needsDialogs&&!dialogs.data&&!dialogs.error)return;
    const target=summary.current?.parentElement.querySelector('[data-return-draft]')??summary.current;
    back.current=null;
    if(document.activeElement===document.body||document.activeElement===document.querySelector('main'))target?.focus();
  },[dialogs.data,dialogs.error,needsDialogs]);
  async function resume(id){
    if(controller.current||busy)return;
    if(id==='new'){onResume(id);return;}
    const ac=new AbortController();
    controller.current=ac;
    setPending(id);setError(false);
    try{
      const request=await resolveLocalDraft(id,ac.signal,query);
      if(ac.signal.aborted||location.hash!=='#list')return;
      if(!draftStore.snapshot().drafts[id]?.trim()||draftStore.resultFor(id)){setError(true);return;}
      onResume(id,request);
    }catch{if(!ac.signal.aborted)setError(true);}
    finally{if(controller.current===ac){controller.current=null;setPending(null);}}
  }
  if(!ids.length)return null;
  return <details className="local-drafts" open={expanded} onToggle={e=>{
    expand(e.currentTarget.open);
    if(!e.currentTarget.open){controller.current?.abort();controller.current=null;setPending(null);setError(false);}
  }}>
    <summary ref={summary}>このブラウザーの下書き</summary>
    {expanded&&<>
      <p className="muted">下書きを選ぶと元の入力欄に戻ります。AIには送信されません。</p>
      {rows.map(({id,preview})=><button key={id} type="button" disabled={busy} aria-disabled={!!pending} data-return-draft={id===returnDialog||undefined} onClick={()=>resume(id)}>
        <span>{preview}</span><small>{id==='new'?'ホーム':`会話 · ${id.slice(-8)}`}</small>
      </button>)}
      {pending&&<p role="status">元の依頼を確認しています…</p>}
      {needsDialogs&&!dialogs.data&&!dialogs.error&&<p role="status">会話を確認しています…</p>}
      {dialogs.data&&!rows.length&&<p role="status">現在開ける会話の下書きはありません。</p>}
      {dialogs.error?<p role="alert">会話の一覧を取得できません。<button type="button" onClick={reload}>会話を再取得</button></p>:
        error&&<p role="alert">元の依頼を確認できませんでした。再試行するには下書きを選び直してください。</p>}
    </>}
  </details>;
}
function List({legacyClosed,refresh,reload,act,busy,view,setView,returnHref,projectReturn,clearProjectReturn,createPanel,draftPanel,workspace}) {
  const {offset,query:search,identity:filter,archived}=view,limit=8;
  const [typed,S]=useState(search),[name,N]=useState(null),[notice,M]=useState(null),[pageShift,P]=useState(false);
  const searchInput=useRef(null),identityFilter=useRef(null),listNotice=useRef(null),renameInput=useRef(null),pendingRenameFocus=useRef(null);
  const filtering=!!(search||filter),a=useResource(filtering?'requests/search':`requests?limit=${limit}&offset=${offset}&archived=${archived?1:0}`,'requests',refresh,
    filtering?{query:search,identity:filter,archived,limit,offset}:null);
  useReturnFocus(returnHref?.startsWith('#request=')?returnHref:null,a.data);
  // The closed flow has no new requests. Show its part only when there is something in it.
  const quiet=legacyClosed&&!archived&&!filter&&(!a.data||a.data.total===0)&&!a.error;
  const focusPage=usePageFocus(JSON.stringify([archived,search,filter]),offset,a,'main article.panel.compact a');
  useEffect(()=>{const data=a.data;if(!data||data.requests.length||offset===0)return;const validOffset=data.total?Math.floor((data.total-1)/limit)*limit:0;
    if(validOffset===offset)return;
    setView(current=>current.offset===offset&&current.query===search&&current.identity===filter&&current.archived===archived?{...current,offset:validOffset}:current);
    P(true);
  },[a.data,archived,filter,offset,search,setView]);
  useEffect(()=>{if(name?.id){renameInput.current?.focus();renameInput.current?.select();return;}const id=pendingRenameFocus.current;if(id){pendingRenameFocus.current=null;[...document.querySelectorAll('button[data-rename-id]')].find(button=>button.dataset.renameId===id)?.focus();}},[name?.id]);
  useEffect(()=>{if(notice&&notice.action!=='rename')listNotice.current?.focus();},[notice]);
  const restoreRenameFocus=id=>{pendingRenameFocus.current=id;};
  const cancelRename=()=>{const id=name?.id;if(id)restoreRenameFocus(id);N(null);};
  const update=patch=>{clearProjectReturn();N(null);M(null);P(false);setView(prev=>({...prev,offset:0,...(Object.hasOwn(patch,'offset')?{}:{projectRunOffset:0}),...patch}));};
  const manage=(body,target,onSuccess)=>act(async()=>{await api('requests/manage',{body});if(onSuccess)onSuccess();else N(null);M(target);},'変更結果を確認できません。状態を再取得してください。');
  return <><header className="list-header"><h1>{archived?'アーカイブ済みの依頼':'依頼一覧'}</h1>{createPanel}</header>
    {draftPanel}
    <form className="filters request-filters" role="search" onSubmit={e=>{e.preventDefault();update({query:typed.trim()});}}>
    <div className="request-search-control"><label>依頼を検索<input ref={searchInput} type="search" value={typed} maxLength={120} onChange={e=>{S(e.target.value);N(null);}} placeholder={legacyClosed?'依頼の文・プロジェクト名・ID':'依頼名・目的・依頼ID'}/></label><button type="submit">検索</button></div>{!quiet&&<label>{legacyClosed?'以前の依頼の識別方法':'通常の依頼の識別方法'}<select ref={identityFilter} value={filter} onChange={e=>update({identity:e.target.value,query:typed.trim()})}><option value="">すべて</option>{Object.entries(identity).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>}
    {(filtering||typed)&&<button type="button" onClick={()=>{S('');searchInput.current?.focus();update({query:'',identity:''});}}>条件をクリア</button>}
    {(archived||a.data?.management)&&<button type="button" className={quiet?'text-link':undefined} disabled={busy} onClick={()=>update({archived:!archived,query:typed.trim()})}>{archived?(legacyClosed?'依頼一覧に戻る':'通常の依頼を表示'):legacyClosed?'以前の依頼のアーカイブを表示':'アーカイブ済みを表示'}</button>}</form>
    {notice&&<p ref={listNotice} tabIndex={-1} className="notice" role="status">「{notice.title}」 ({notice.id.slice(-10)}) を{notice.action==='archive'?'アーカイブしました。アーカイブ済みの一覧から戻せます。':notice.action==='restore'?'アーカイブから戻しました。':'変更しました。'}</p>}{pageShift&&<p className="notice" role="status">表示できる最後のページへ移動しました。</p>}
    {!archived&&filter&&<p className="muted">識別方法で絞り込んでいる間は、通常の依頼だけを表示します。 <button type="button" onClick={()=>{update({identity:''});identityFilter.current?.focus();}}>プロジェクトの依頼を再表示</button></p>}
    {!archived&&!filter&&<ProjectRunList empty={legacyClosed?<p className="panel">依頼はまだありません。上の「新しく依頼する」から作成できます。</p>:null} key={projectReturn?.href??''} search={search} refresh={refresh} returnHref={projectReturn?.href} openRun={event=>openProjectRunFromList(event,view)} group={view.runState??''} setGroup={runState=>setView(prev=>({...prev,runState,projectRunOffset:0}))} offset={view.projectRunOffset??0} setOffset={offset=>setView(prev=>({...prev,projectRunOffset:offset}))}/>}
    {!quiet&&<h2>{archived?(legacyClosed?'アーカイブ済みの以前の依頼':'アーカイブ済みの通常の依頼'):legacyClosed?'以前の方式の依頼':'通常の依頼'} {!filtering&&a.data&&<small className="view-total">{a.data.total}件</small>}</h2>}
    {!quiet&&<Load result={a} retry={reload}>{d=>{const rows=d.requests,canOrganize=rows.some(r=>r.canOrganize===true);return <>{filtering&&<p role="status">{search&&<>「{search}」の</>}検索結果 <strong>{d.total}件</strong></p>}{canOrganize&&<p className="muted">アーカイブしても作業や承認は続きます。必要になれば、アーカイブ済みの一覧から戻せます。</p>}
    {!rows.length&&<p className="empty-list" role="status">{filtering?archived?'条件に一致するアーカイブ済みの依頼はありません。検索条件を変えるか、条件をクリアしてください。':'条件に一致する通常の依頼はありません。検索条件を変えるか、条件をクリアしてください。':archived?'アーカイブ済みの依頼はありません。上の「'+(legacyClosed?'依頼一覧に戻る':'通常の依頼を表示')+'」で一覧に戻れます。':'通常の依頼はまだありません。上の「新しい相談を始める」から相談を作成できます。'}</p>}{rows.map(r=><article key={r.id} className="panel compact request-list-item"><a className="request-title" data-request={r.id} href={viewHref(r.id,workspace?requestStep(r)?.tab:0)}>{r.title??'名称未記録の依頼'}</a><p><RequestStatus stateKey={r.state.key}/> · {identity[r.identity]} · {r.id.slice(-10)} {r.relationKinds?.map(k=>` · ${relation[k]??k}`)}</p>
    {r.canOrganize===true&&<><button disabled={busy} onClick={()=>manage({action:archived?'restore':'archive',id:r.id},{action:archived?'restore':'archive',title:r.title??'名称未記録の依頼',id:r.id})}>{archived?'アーカイブから戻す':'アーカイブする'}</button>{name?.id===r.id?<form onSubmit={e=>{e.preventDefault();if(!busy&&name.title.trim())manage({action:'rename',id:r.id,title:name.title.trim()},{action:'rename',title:name.title.trim(),id:r.id},()=>{N(null);restoreRenameFocus(r.id);});}}><label>依頼名<input ref={renameInput} readOnly={busy} value={name.title} maxLength={120} onChange={e=>N({id:r.id,title:e.target.value})} onKeyDown={e=>{if(e.key==='Escape'&&!busy&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();cancelRename();}}}/></label><button disabled={busy||!name.title.trim()}>保存</button> <button type="button" disabled={busy} onClick={cancelRename}>キャンセル</button></form>:<button type="button" data-rename-id={r.id} disabled={busy} onClick={()=>N({id:r.id,title:r.title??''})}>名前を変更</button>}</>}
    </article>)}<Pager value={d} offset={offset} limit={limit} set={next=>{focusPage(next);update({offset:next});}}/></>;}}</Load>}</>;
}function recordsFor(plan) {
  const rows=[...plan.records,...plan.runs.flatMap(r=>r.observations??[])].sort((a,b)=>a.seq-b.seq);
  return rows.length?rows:plan.observations.filter(x=>['start','verification','measurement'].includes(x.kind)).map(x=>({...x,kind:{start:'launch-requested',verification:'verification-result',measurement:'role-ended'}[x.kind],observedAt:x.recordedAt}));
}
const boundaryLabels={preparing:'実行準備の記録','provider-contact-possible':'接続・環境確認を試行（接触結果は未確認）','request-intent':'送信直前の記録（送信・受付は未確認）','request-accepted':'外部から受付を確認','terminal-observed':'モデル要求の終端を確認','stopped-before-request':'モデル実行要求を送る前の停止を確認','outcome-unknown':'外部結果未確定'};
function ExecutionBoundary({value}) {return value&&<div className="notice"><h3>実行要求の記録</h3><p>{boundaryLabels[value.phase]??'状態未確認'} · {format(value.recordedAt)}</p>{value.request==='stopped-before-request'&&<p>モデルへの実行要求は送っていません。接続結果・外部精算とは別の事実です。この承認を再利用しません。</p>}<p>外部精算：未評価。送信や接続を自動でやり直しません。</p></div>;}
function Progress({records,progress}) {return <>
  {!records.length&&<p>観測記録はありません。</p>}
  {progress&&<p>{progress.livenessConfirmed?'継続を確認しました。':'最後に観測できた記録です。現在も処理が続いているかは未確認です。'}</p>}
  <ol className="timeline">{records.map((x,i)=><li key={i}>{stage[x.kind]??'記録'} {typeof x.pass==='boolean'&&(x.pass?'・合格':'・不合格')} <small>{format(x.observedAt)}</small></li>)}</ol></>;}
const deliveryKey=id=>`lord-delivery-source:${id}`;
function initialDelivery(id){try{return JSON.parse(localStorage.getItem(deliveryKey(id))??'null');}catch{return null;}}
function saveDelivery(id,value){try{if(value)localStorage.setItem(deliveryKey(id),JSON.stringify(value));else localStorage.removeItem(deliveryKey(id));return true;}catch{return false;}}
function ViewedDelivery({data,scope,request,plan,item,attempts,act,reload,busy}){
  const content=useRef(null),key=item.id+':'+item.digest;
  const active=()=>!document.hidden&&content.current?.isConnected&&location.hash===scope;
  async function record(){
    attempts.set(key,'pending');
    try{await api(`deliveries/${item.id}/access`,{body:{digest:item.digest,action:'viewed'}});attempts.set(key,'saved');}
    catch{attempts.set(key,'unknown');}
    reload();
  }
  useEffect(()=>{
    const shown=()=>{if(active()&&!item.viewedAt&&!attempts.has(key))void record();};
    shown();document.addEventListener('visibilitychange',shown);
    return ()=>document.removeEventListener('visibilitychange',shown);
  },[key,scope,item.viewedAt]);
  async function retry(){
    const latest=(await query('requests/'+request,'detail')).request;
    if(!active())return;
    const current=latest.id===request&&latest.plans.find(p=>p.id===plan)?.deliveries.find(x=>x.id===item.id&&x.digest===item.digest);
    if(!current)throw Error('delivery changed');
    if(current.viewedAt)attempts.set(key,'saved');
    else if(attempts.get(key)==='unknown')await record();
  }
  return <div ref={content}>{attempts.get(key)==='unknown'&&!item.viewedAt&&<p role="status" className="notice">成果物は表示していますが、閲覧記録を確認できませんでした。<button disabled={busy} onClick={()=>act(retry,'閲覧記録を確認できません。状態を再取得してください。')}>閲覧記録を確認し、未記録なら記録する</button></p>}<p>成果物は閲覧用です。この画面から実行・適用はしません。</p>{Object.entries(data.files).map(([name,text])=><details key={name}><summary>{name}</summary>{typeof text==='string'?<pre><code>{text}</code></pre>:<Facts value={text}/>}</details>)}{Array.isArray(data.changes)&&<details><summary>変更記録</summary><Facts value={data.changes}/></details>}<details><summary>独立検収の証拠</summary><Facts value={data.verification??data.evidence??item.verification}/></details></div>;
}
function SpecificationDiff({previous,current,fields,dialogs}){
  const revisions=current.source==='b3Draft'&&dialogs?.find(row=>row.id===current.dialogId)?.revisions;
  const examples=version=>{
    const proposal=revisions&&revisions.find(row=>row.rev===version.revision)?.proposal;
    return proposal?retainedExamples(proposal):null;
  };
  const change=retainedSelectionChange(examples(previous),examples(current));
  const differences=fields.map(k=>labels[k]??(k==='output'?'成果物':'未決定事項'));
  if(change)differences.push(`納品テストに残す例（追加 ${change.added}件・解除 ${change.removed}件）`);
  return <p>前版との差分：{differences.join('、')||'比較可能な項目に差分なし'}</p>;
}
function Detail({d,tab,planId,dialogRows,dialogLoadError,cap,store,act,open,navigate,reload,refresh,consult,resumeDialog}) {
  const [choice,C]=useState(resumeDialog),[confirm,F]=useState(null),[carry,K]=useState(null),[discardEdit,DE]=useState(false),[editNotice,EN]=useState(''),[payload,File]=useState(null);
  const planDialog=planId&&cap&&(cap.recoveries?.find(r=>r.id===planId)?.dialog??dialogRows?.find(row=>row.project===planId)?.id);
  const composer=detailComposer(d.conversations,tab,planId,planDialog,choice??planDialog??store.specSession.dialogs.get(d.id),!!cap&&Array.isArray(dialogRows));
  const tabId=useId(), id=composer?.id;
  const draftKey=JSON.stringify([d.id,id]), edit=store.specSession.edits.get(draftKey)??null;
  const [,renderEdit]=useState(0);
  function E(value){
    if(value)store.specSession.edits.set(draftKey,value);
    else store.specSession.edits.delete(draftKey);
    renderEdit(n=>n+1);
  }
  const reviewHeading=useRef(null), messageInput=useRef(null), returnToMessage=useRef(false), carryInput=useRef(null), carryOpener=useRef(null), returnToCarry=useRef(false), attachedInfo=useRef(null), attachSummary=useRef(null), sourceFocus=useRef(null), editOpener=useRef(null), staleEditHeading=useRef(null), returnToEdit=useRef(false);
  useEffect(()=>{
    if(confirm)reviewHeading.current?.focus();
    else if(returnToMessage.current){returnToMessage.current=false;messageInput.current?.focus();}
  },[confirm]);
  useEffect(()=>{if(carry?.dialogId){carryInput.current?.focus();return;}if(returnToCarry.current){returnToCarry.current=false;carryOpener.current?.focus();}},[carry?.dialogId]);
  useEffect(()=>{if(!edit&&returnToEdit.current){returnToEdit.current=false;editOpener.current?.focus();}},[edit]);
  const info=dialogRows?.find(x=>x.id===id), text=id?store.drafts[id]??'':'', rev=info?.revisions.at(-1), canSend=info?.canSend===true&&cap?.publicTrial===true, blocked=!canSend&&info?.sendBlocked==='connection';
  const editor=id?store.editors?.[id]??'pending':'pending', editing=editor==='editing', recovered=id?store.recovered?.[id]:undefined;
  const [sending,markSending]=useState(false),draftResult=store.draftStore.resultFor(id);
  const [sourceId,S]=useState(''),[sourceError,SE]=useState(null),[attached,A]=useState(undefined),[sourceChoices,SC]=useState(null);
  const tabList=useRef(null),previousTab=useRef(tab),sendFocus=useRef(false),consultationStatus=useRef(null);
  useEffect(()=>{if(!sending&&sendFocus.current){sendFocus.current=false;if(tab===0&&document.activeElement===document.body)(messageInput.current??consultationStatus.current)?.focus();}},[sending]);
  useEffect(()=>{
    const list=tabList.current;
    const moved=previousTab.current!==tab;previousTab.current=tab;
    if(list?.contains(document.activeElement)||moved&&document.activeElement===document.body){
      list.querySelector('[role="tab"][aria-selected="true"]')?.focus({preventScroll:true});
    }
  },[tab]);
  const selectedDialog=useRef(id), sourceInput=useRef('');
  const heldHere=d.state.key==='held'&&cap?.workspaceRequest&&!cap.workspacePreview;
  const heldSpec=useResource(heldHere?`workspace-requests/${d.id}/saved-specification`:null,'saved-specification',refresh);
  const attachedSource=id?(attached?.id===id?attached.value:initialDelivery(id)):null;
  const attachedSpec=useResource(!heldHere&&attachedSource?.state==='held'&&requestId(attachedSource.request)?`workspace-requests/${attachedSource.request}/saved-specification`:null,'saved-specification',refresh);
  const source=(heldHere?heldSpec.data:null)??(attachedSpec.data?.digest===attachedSource?.digest?attachedSpec.data:attachedSource);
  useEffect(()=>{const target=sourceFocus.current;if(!target)return;sourceFocus.current=null;(target==='attached'?attachedInfo.current:attachSummary.current)?.focus();},[attached,id]);
  async function setSource(value,owner,focus=null){
    try{return await store.draftStore.whileEditor(id,owner,()=>{
      try{if(value)localStorage.setItem(deliveryKey(id),JSON.stringify(value));else localStorage.removeItem(deliveryKey(id));}
      catch{throw Object.assign(Error('source persistence failed'),{lordMessage:value?'元仕様をこのブラウザーに保存できませんでした。保存状態を確認してから、もう一度添付してください。':'添付を外せませんでした。このブラウザーの保存状態を確認してください。'});}
      if(focus)sourceFocus.current=focus;A({id,value});SC(null);F(null);
    });}catch(error){throw error?.lordMessage?error:Object.assign(Error('source editor unavailable'),{lordMessage:'元仕様は取得できましたが、編集状態を確認できませんでした。保存と編集状態を確認してから、もう一度添付してください。'});}
  }
  const hasSpecification=!!rev||d.specifications.some(s=>s.dialogId===id);
  const nextStep=cap?.workspaceRequest?requestStep(d):null;
  const workspaceDraftReady=cap?.workspaceRequest===true&&cap.workspacePreview!==true&&rev?.workspaceReady===true;
  const releasedForOtherRequests=info?.sendBlocked==='released-for-other-requests';
  const loadingConversation=!!composer&&(!Array.isArray(dialogRows)||!cap);
  const carryEditable=!!carry&&!store.busy&&!carry.nextId&&!carry.unknown&&(editing||info?.workspaceDraftLocked),carryBytes=carry?new TextEncoder().encode(carry.text).length:0,canCarrySameRequest=d.identity==='explicit'&&(!cap?.selectedPlanDialog||info?.canCarrySameRequest===true);
  const closeCarry=()=>{returnToCarry.current=true;K(null);};
  const consultationLabel=sending?'応答を待っています':dialogLoadError?'会話を取得できません':loadingConversation?'会話の状態を確認中':releasedForOtherRequests?'保留中（別依頼用に実行枠を解放済み）':info?.workspaceDraftLocked?'計画は承認待ちです':blocked?'接続の確認が必要':canSend?(info.turns.length?'返信を確認・相談を続ける':text.trim()?'下書きを確認してから送信できます':'最初のメッセージを入力できます'):'今は送信できません';
  const select=id=>{store.specSession.dialogs.set(d.id,id);C(id);F(null);K(null);};
  // Refresh can remove the selected conversation and fall back to another one.
  // A form opened for the former conversation must never submit for the latter.
  useEffect(()=>{selectedDialog.current=id;F(null);K(null);EN('');DE(false);SC(null);},[id]);
  const watchComposer=tab===0&&!!id&&!releasedForOtherRequests&&!info?.workspaceDraftLocked&&(sending||canSend||blocked||heldHere);
  const focusDraft=useRef(resumeDialog);
  useEffect(()=>{
    if(!focusDraft.current||loadingConversation||watchComposer&&editor==='pending')return;
    const target=focusDraft.current;
    focusDraft.current=null;
    if(id===target&&tab===0&&(document.activeElement===document.body||document.activeElement===document.querySelector('main'))){
      (messageInput.current??consultationStatus.current)?.focus();
    }
  },[loadingConversation,watchComposer,editor,id,tab]);
  useEffect(()=>{
    if(watchComposer)return store.draftStore.watchEditor(id);
  },[store.draftStore,id,watchComposer]);
  useEffect(()=>{if(!editing)F(null);},[editing,id]);
  useEffect(()=>{
    A(undefined);
    const changed=e=>{if(e.key===null||e.key===deliveryKey(id)){A(undefined);SC(null);F(null);}};
    window.addEventListener('storage',changed);
    return ()=>window.removeEventListener('storage',changed);
  },[editing,id]);
  useEffect(()=>{File(null);},[tab,planId]);
  const scopedHref=t=>viewHref(d.id,t,planId);
  function jump(t){location.hash=scopedHref(t);}
  function continueCarry(){
    if(!carry||carry.dialogId!==id||carry.unknown||store.busy)return;
    const patch=values=>K(current=>current?.dialogId===id?{...current,...values}:current);
    void act(async scope=>{
      let nextId=carry.nextId;
      if(!nextId){
        const owner=store.draftStore.getEditorToken(id);
        if(!info?.workspaceDraftLocked&&(!editing||!store.draftStore.isEditor(id,owner)))return;
        try{
          nextId=checked(await api(`dialogs/${id}/carry`,{body:carry.agree?{sameRequest:true}:{}}),'created').id;
        }catch(error){
          if([400,401,403,404,409].includes(error.status)){
            patch({problem:'会話を作成できませんでした。元の会話の状態を確認してから、もう一度お試しください。'});
          }else{
            patch({unknown:true,problem:'作成結果を確認できません。本文を控え、依頼一覧で新しい会話を確認してください。'});
          }
          return;
        }
        patch({nextId,problem:''});
      }
      if(!carry.seeded){
        if(!await store.draftStore.seed(nextId,carry.text)){
          patch({problem:'会話は作成済みです。本文を控え、このブラウザーの保存状態を確認してから引き継ぎを再開してください。'});
          return;
        }
        patch({seeded:true,problem:''});
      }
      let target;
      try{target=await query('request-for-dialog/'+nextId,'resolved');}
      catch{
        patch({problem:'新しい会話に下書きを保存しました。引き継ぎを再開すると、その会話を開きます。'});
        return;
      }
      if(location.hash!==scope||selectedDialog.current!==id)return;
      K(null);
      if(target.id===d.id)select(nextId);
      navigate(target.id);
    });
  }
  async function send(){
    const frozen=confirm,scope=location.hash;
    if(draftResult||!canSend||store.busy||!frozen||frozen.id!==id||consultationLength(text).over||frozen.seq!==info.turns.length)return;
    const sendNotice=message=>store.specSession.sendNotices.set(id,message);
    const changed='確認中に本文、会話画面、または編集するタブが変わったため、送信していません。現在の本文を確認してください。';
    if(!editing||frozen.text!==text||!store.draftStore.isEditor(id,frozen.draftVersion?.ownerToken)){sendNotice(changed);F(null);return;}
    sendFocus.current=true;F(null);markSending(true);
    try{await act(async()=>{
      let body;
      try{
        const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(frozen.text));
        const digest=Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
        body={message:frozen.text,request:crypto.randomUUID(),seq:frozen.seq,classification:'PUBLIC',confirmedDigest:digest,...(frozen.source?{deliverySource:{request:frozen.source.request,digest:frozen.source.digest,...(typeof frozen.source.dialogId==='string'?{dialogId:frozen.source.dialogId}:{})}}:{}),...(cap?.connectionSetup?{fundingMode:frozen.fundingMode}:{})};
      }catch{sendNotice('送信内容を確認できなかったため、送信していません。');return;}
      if(location.hash!==scope||selectedDialog.current!==id){sendNotice(changed);return;}
      const attempt=await store.draftStore.beginSend(frozen.draftVersion);
      if(attempt.status!=='ready'){
        if(attempt.status!=='recorded')sendNotice(attempt.status==='changed'?changed:'このブラウザーに送信記録を保存できなかったため、送信していません。保存状態を確認してください。');
        return;
      }
      if(location.hash!==scope||selectedDialog.current!==id||!store.draftStore.isEditor(id,attempt.version.ownerToken)||store.draftStore.capture(id)?.token!==attempt.version.token){
        sendNotice(changed);
        await store.draftStore.recordResult(attempt.version,null);
        return;
      }
      try{const result=await api(`dialogs/${id}/turn`,{body});if(result?.id!==id)throw Error('送信記録を確認できません。');}
      catch(error){
        if(error.consultationOutcome==='not-sent'){
          await store.draftStore.recordResult(attempt.version,null);
          sendNotice('送信要求は拒否されました。会話と接続の状態を確認してください。');
          return;
        }
        if(error.consultationOutcome==='reply-unavailable'){
          await store.draftStore.recordResult(attempt.version,'sent');
          sendNotice('相談は送信されました。返信の保存状態は、会話を再取得して確認してください。');
          return;
        }
        throw error;
      }
      if(!await store.draftStore.recordResult(attempt.version,'sent'))return;
      await store.draftStore.clearIfCurrent(id,attempt.version);
    },'送信できたか確認できません。入力を保持しました。会話の記録を確認してください。');}finally{markSending(false);}
  }
  async function attachSource(){
    const reference=sourceRequestReference(sourceId);if(!reference)return;
    const request=reference.value, dialog=id;
    const owner=store.draftStore.getEditorToken(id);
    if(!editing||!store.draftStore.isEditor(id,owner))return;
    await act(async()=>{
      const raw=await api(`workspace-requests/${request}/saved-specification${cap?.selectedPlanDialog===true?'?choices=1':''}`);
      if(selectedDialog.current!==dialog||sourceInput.current!==request||!store.draftStore.isEditor(dialog,owner))return;
      if(cap?.selectedPlanDialog!==true){const value=checked(raw,'saved-specification');if(!matchesSourceRequest(reference,value.request))throw Error('source request mismatch');if(!(await setSource(value,owner,'attached')))throw Object.assign(Error('source editor changed'),{lordMessage:'元仕様は取得できましたが、編集状態が変わったため保存していません。編集状態を確認してから、もう一度添付してください。'});return;}
      if(raw?.specification){const value=checked(raw.specification,'saved-specification');if(!matchesSourceRequest(reference,value.request))throw Error('source request mismatch');if(!(await setSource(value,owner,'attached')))throw Object.assign(Error('source editor changed'),{lordMessage:'元仕様は取得できましたが、編集状態が変わったため保存していません。編集状態を確認してから、もう一度添付してください。'});return;}
      if(!Array.isArray(raw?.choices)||!raw.choices.length||!raw.choices.every(validSavedSpecificationChoice))throw Error('invalid source choices');
      SC({dialogId:dialog,request,reference,choices:raw.choices});
    },'添付する仕様を確認できませんでした。依頼IDと会話・版を確認してください。');
  }
  async function chooseSource(choice){
    if(!sourceChoices||sourceChoices.dialogId!==id||sourceChoices.request!==sourceId||!validSavedSpecificationChoice(choice))return;
    const request=sourceChoices.request, dialog=id;
    const owner=store.draftStore.getEditorToken(id);
    if(!editing||!store.draftStore.isEditor(id,owner))return;
    await act(async()=>{
      const value=checked(await api(`workspace-requests/${request}/saved-specification?dialogId=${encodeURIComponent(choice.dialogId)}&revision=${choice.revision}`),'saved-specification');
      if(!matchesSourceRequest(sourceChoices.reference,value.request)||value.dialogId!==choice.dialogId||value.revision!==choice.revision)throw Error('selected source changed');
      if(selectedDialog.current===dialog&&sourceInput.current===request&&store.draftStore.isEditor(dialog,owner)&&!(await setSource(value,owner,'attached')))throw Object.assign(Error('source editor changed'),{lordMessage:'元仕様は取得できましたが、編集状態が変わったため保存していません。編集状態を確認してから、もう一度添付してください。'});
    },'選んだ会話と版を確認できませんでした。保存せず、もう一度選んでください。');
  }
  const recovery=cap?.recoveries?.find(r=>r.dialog===id&&(!planId||r.id===planId)&&d.plans.some(p=>p.id===r.id))??
    cap?.recoveries?.find(r=>r.kind==='improvement'&&(!planId||r.id===planId)&&d.relations.some(x=>x.kind==='improvement'&&(x.toPlanId===r.id||x.toRequestId===r.requestId)));
  const visiblePlans=planId?d.plans.filter(p=>p.id===planId):d.plans;
  const deliveryCount=visiblePlans.reduce((n,plan)=>n+plan.deliveries.length,0);
  const visibleSpecs=planDialog?d.specifications.filter(s=>s.dialogId===planDialog):d.specifications;
  const failed=visiblePlans.filter(p=>['verification-failed','verification-unavailable'].includes(p.state.key)).flatMap(p=>p.observations.filter(o=>o.kind==='verification'&&o.pass===false).slice(-1));
  const failureText=v=>({ 'expected-mismatch':'検収例の期待結果と一致しませんでした。','environment-failure':'検収環境の問題により、候補の正しさは判定できませんでした。','permission-denied':'検収環境で許可されない操作を検出しました。','artifact-format':'候補の形式を確認できませんでした。','abnormal-termination':'検収手続が正常に終了しませんでした。'})[v.reason]??'確認できた検収結果に合格記録がありません。';
  const canRecover=!!(rev?.valid===true&&d.identity==='explicit'&&recovery&&(
    ['expired','verification-failed'].includes(recovery.kind)&&recovery.dialog===id&&d.plans.some(p=>p.id===recovery.id)&&
      (recovery.kind==='expired'||rev.rev>recovery.revision)||
    recovery.kind==='improvement'&&info?.amendment===true&&!info.project&&rev.rev>1&&d.relations.some(r=>r.kind==='improvement'&&(!r.toPlanId||r.toPlanId===recovery.id))));
  const planReason=id&&cap?.planning?.[id];
  const canPlan=!!(rev&&!info?.project&&(planReason==='available'||!planReason&&cap?.contractAvailable===true&&!cap.developmentBlocked&&(rev.valid===true||info.status==='仕様確定候補')));
  const specEditable=composer&&cap?.normalDialog===true&&!releasedForOtherRequests&&!info?.workspaceDraftLocked&&rev?.proposal&&(!info.project||info.amendment||recovery?.kind==='verification-failed');
  const editOutdated=!!edit&&(edit.dialogId!==id||edit.rev!==rev?.rev),editChanged=!!edit&&JSON.stringify(edit.proposal)!==JSON.stringify(edit.original);
  const retainedView=!edit&&rev?.proposal?retainedExamples(rev.proposal):[],showRetainedView=!edit&&!!rev?.proposal&&(retainedView.some(example=>example.selected)||info?.selectTestExamples===true||['existing','delivered'].includes(rev.proposal.target));
  useEffect(()=>{
    if(editOutdated&&!discardEdit&&document.activeElement===document.body)staleEditHeading.current?.focus();
  },[editOutdated,discardEdit]);
  const localPlanReason=({ 'spec-incomplete':'計画にできる仕様版がまだありません。相談または仕様を見直してください。','existing-plan':'この依頼には既に計画があります。確認・作り直しの可否は現在の計画によります。','improvement-draft':'改善元との関係と、新しい仕様版を確認してください。','identity-unconfirmed':'依頼への所属を確認できません。'})[planReason];
  return <><header className="heading"><p className="eyebrow">{identity[d.identity]} · {d.id.slice(-10)}</p><h1>{d.title??(d.state.key==='consult'&&d.conversations.length===1&&d.conversations[0].turns.length===0?'新しい相談':'名称未記録の依頼')}</h1><p ref={consultationStatus} tabIndex={-1} role="status">{heldHere&&tab===0?<><StatusBadge state="held"/> 相談を見直せます</>:d.state.key==='consult'?consultationLabel:nextStep?.tab===2?'計画の確認が必要です':<RequestStatus stateKey={d.state.key}/>}</p></header>
    {!!d.unsettled.length&&<div role="status" className="notice">この依頼に外部結果が未確定の処理が {d.unsettled.length} 件あります。再送しません。<a href="#system">影響と保守を確認</a></div>}
    {!!d.membershipIssues.length&&<p className="notice">一部の所属・関係を確認できないため、推測で結び付けていません。</p>}
    {d.relations.length>0&&<div className="links">{d.relations.filter(r=>requestId(r.toRequestId)).map((r,i)=><a key={i} href={viewHref(r.toRequestId)}>{relation[r.kind]??'関連依頼'} · {r.toRequestId.slice(-10)}</a>)}</div>}
    <div ref={tabList} className="tabs request-tabs" role="tablist" aria-label="依頼の情報">{tabs.map((t,i)=><button role="tab" aria-selected={i===tab} aria-controls={tabId+'-panel'} id={tabId+i} tabIndex={i===tab?0:-1} key={t} onClick={()=>jump(i)} onKeyDown={e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const n=e.key==='Home'?0:e.key==='End'?4:(i+(e.key==='ArrowLeft'?4:1))%5;jump(n);document.getElementById(tabId+n)?.focus();}}>{t}</button>)}</div>
    <Boundary key={tab} label={tabs[tab]}><section id={tabId+'-panel'} role="tabpanel" aria-labelledby={tabId+tab} tabIndex={0} className="panel">
    {tab===0&&nextStep&&!confirm&&<div className="workspace-next">
      <span>{nextStep.message}</span><a className="button primary" href={scopedHref(nextStep.tab)}>{nextStep.label}</a>
    </div>}
    {tab===0&&<>{!composer?(planId?<p role="status">{!dialogLoadError&&(!Array.isArray(dialogRows)||cap===null)?'選択した計画の会話を確認しています…':'選択した計画に対応する会話を確認できません。'} <a href={viewHref(d.id,0)}>この依頼の相談を開く</a></p>:<p>この依頼に公開された会話はありません。</p>):<>
      {d.conversations.length>1&&<label>会話を選択<select value={id} onChange={e=>{select(e.target.value);if(planId&&e.target.value!==planDialog)navigate(d.id,0);}}>{d.conversations.map(x=><option key={x.id} value={x.id}>会話 {x.id.slice(-8)}</option>)}</select></label>}
      {heldHere&&<div className="notice" role="status"><p><strong>保留になった作業について、この会話で相談できます</strong></p><p>{heldSpec.data?.hold?.reason??'前回の記録を確認しています。'} {heldSpec.data?.hold?.external==='not-sent'?'作業依頼は送信されていません。':'作業結果は確認できていません。'} 元の試行は再送しません。</p>{heldSpec.data?.hold?.stage&&<p>最後の工程：{heldSpec.data.hold.stage}。{heldSpec.data.hold.testFailure}</p>}{heldSpec.data?<p>前回の仕様（第{heldSpec.data.revision}版）は、次の相談を送るときに一緒に送ります。仕様の再添付は不要です。</p>:heldSpec.error?<p>前回の仕様を取得できませんでした。<button onClick={reload}>再取得</button></p>:null}</div>}
      <ConversationHistory key={id} turns={composer.turns} input={messageInput} draft={text}
        onAppend={editing&&!sending&&!confirm&&!draftResult&&!store.busy&&(canSend||blocked||heldHere)&&!releasedForOtherRequests&&!info?.workspaceDraftLocked
          ?value=>{if(store.draftStore.isEditor(id))void store.setDraft(id,value);}:null}>
        {(t,i)=><><p className="bubble you"><small>あなた</small>{t.input??'本文を提供できません'}</p><p className="bubble"><small>LORD</small>{(workspaceDraftReady&&i===composer.turns.length-1?t.reply?.replace(/\nLORD：仕様は未採用です。要求・判定例・期待値を確認してください。$/,''):t.reply)??'応答を提供できません'}</p></>}
      </ConversationHistory>
      {hasSpecification&&!confirm&&!nextStep&&<div className="notice" aria-label="次の操作">
        <p><strong>仕様案を確認できます</strong></p>
        <p>今までの会話をもとにした仕様案です。確認するだけでは、承認も作業の実行もされません。</p>
        <div className="review-actions"><a className="button primary" href={scopedHref(1)}>仕様案を確認する</a>
        {(canSend||blocked)&&!sending&&<button type="button" disabled={store.busy} onClick={()=>messageInput.current?.focus()}>この会話で相談を続ける</button>}</div>
      </div>}
      {store.specSession.sendNotices.has(id)&&<p role="status">{store.specSession.sendNotices.get(id)}</p>}
      {!sending&&draftResult&&<p role="status">{draftResult==='sent'?'送信は完了しました。送信済みの本文が下書きに残っています。':'送信結果を確認できません。会話の記録を再取得して確認してください。'} 同じ下書きは再送しません。<button onClick={reload}>会話を再取得</button></p>}
      {releasedForOtherRequests?<p>この依頼は保留中です。<a href={scopedHref(3)}>進捗で記録を確認し、別の依頼に仕様を引き継ぐ</a>ことができます。</p>:info?.workspaceDraftLocked?<p>{nextStep?.tab===2?'計画の作成後は、この会話の仕様を変更できません。':<>この仕様には承認待ちの計画があります。<a href={scopedHref(2)}>計画を確認する</a></>}</p>:dialogLoadError?<p>会話を読み込めませんでした。<button onClick={reload}>再取得</button></p>:sending?<p role="status">送信処理中です。結果が出るまでお待ちください。</p>:loadingConversation?<p role="status">送信できるか確認しています…</p>:canSend||blocked||heldHere?(confirm&&canSend?<div className="notice"><h3 ref={reviewHeading} tabIndex={-1}>送信前に確認してください</h3><p>送信先：{preview()?'この独立Preview（外部AIには送信しません）':`${cap?.connections?.consultation?.label??'OpenAI Codex'}（LORDの相談用AI）`}</p>{cap?.connectionSetup&&<p>利用費用：{fundingLabels[confirm.fundingMode]}</p>}<p>公開できる情報だけが含まれているか確認してください。相談を送信しても、作業の実行は承認されません。</p><pre>{confirm.text}</pre>{confirm.source&&<details open><summary>一緒に送る前の依頼の仕様（{typeof confirm.source.dialogId==='string'&&`会話 ${confirm.source.dialogId.slice(-8)} ・ `}第{confirm.source.revision}版）</summary><Facts value={confirm.source}/></details>}{confirm.seq!==info.turns.length&&<p>会話が更新されました。本文の編集に戻り、送信内容を確認し直してください。</p>}<div className="review-actions"><button className="primary" disabled={store.busy||confirm.id!==id||confirm.text!==text||confirm.seq!==info.turns.length} onClick={send}>この内容で送信</button> <button onClick={()=>{returnToMessage.current=true;F(null);}}>本文を編集</button></div></div>:<>
        {heldHere&&!canSend&&!blocked&&<p role="status">下書きは作れますが、今は送信できません。前回の作業や実行枠の状態は進捗タブで確認できます。</p>}
        {blocked&&<div className="notice" role="status"><p><strong>AIとの接続が済んでいないため、まだ送信できません。</strong>{connectionReason[cap?.connections?.consultation?.reason]?.[0]??''}</p><p>入力は下書きとして残ります。<a href="#home" onClick={rememberReturn}>AIに接続する</a>（接続が済んだら、この相談に戻れます）</p></div>}
        {cap?.connections&&!cap.workspacePreview&&<div className="notice">{source?<><p ref={attachedInfo} tabIndex={-1}>添付する仕様：{source.goal}（{typeof source.dialogId==='string'&&`会話 ${source.dialogId.slice(-8)} ・ `}第{source.revision}版）</p>{!heldHere&&source.hold&&<p>{source.hold.reason}{source.hold.stage&&` 最後の工程：${source.hold.stage}。`}{source.hold.testFailure}</p>}{!heldHere&&source.state==='held'&&source.canResume!==false&&cap.workTargets?.automaticNew&&!rev&&<><p>前回の仕様で、新しい計画を作れます。前回の試行は再送せず、実行には新しい承認が必要です。</p><button type="button" disabled={store.busy} onClick={()=>act(async()=>{await api(`workspace-requests/${d.id}/resume-plan`,{body:{resumeFrom:{request:source.request,digest:source.digest},...(cap?.selectedPlanDialog===true&&id?{dialogId:id}:{})}});navigate(d.id,2);},'引き継ぎ計画を作れませんでした。添付を外して前回の仕様を添付し直すか、計画と承認に既存の計画がないか確認してください。')}>前回の仕様から計画を作る</button>{' '}</>}{!heldHere&&<button type="button" disabled={!editing||store.busy} onClick={()=>{const owner=store.draftStore.getEditorToken(id);void act(()=>setSource(null,owner,'form'),'添付を外せませんでした。現在のタブと保存状態を確認してください。');}}>添付を外す</button>}</>:<details><summary ref={attachSummary}>前の依頼の仕様を添付する（納品前でも可）</summary><label>元の依頼ID（完全なIDまたは末尾10桁）<input value={sourceId} aria-invalid={!!sourceError} aria-describedby={sourceError?tabId+'-source-error':undefined} readOnly={!editing||store.busy} onChange={e=>{const value=e.target.value.trim().toLowerCase(),reference=sourceRequestReference(value);sourceInput.current=value;S(value);SE(value&&!reference?'req- で始まる依頼ID全体か、末尾10桁（例：a1b2c3d4e5）を入力してください。':null);SC(null);F(null);}}/></label>{sourceError&&<p id={tabId+'-source-error'} className="notice" role="status">{sourceError}</p>}<button type="button" disabled={!editing||store.busy||!sourceRequestReference(sourceId)} onClick={attachSource}>仕様を添付（まだ送信しません）</button>{sourceChoices?.dialogId===id&&sourceChoices.request===sourceId&&<div className="notice"><p><strong>添付する会話を選んでください</strong></p><p>この依頼には複数の仕様があります。会話を選ぶまで添付しません。</p>{sourceChoices.choices.map(choice=><button type="button" key={`${choice.dialogId}:${choice.revision}`} disabled={!editing||store.busy} onClick={()=>chooseSource(choice)}>会話 {choice.dialogId.slice(-8)} ・ 第{choice.revision}版：{choice.goal}</button>)}</div>}</details>}</div>}
        <DraftEditorNotice editor={editor} takeOver={()=>store.draftStore.takeOver(id)} retryEditor={()=>store.draftStore.retryEditor(id)} recovered={recovered} dismissRecovery={()=>store.draftStore.dismissRecovery(id)}/><label>{hasSpecification?'相談を続けるメッセージ（任意）':'相談メッセージ'}<textarea ref={messageInput} aria-describedby="consult-limit" aria-invalid={consultationLength(text).over} value={text} readOnly={!editing} onChange={e=>store.setDraft(id,e.target.value)}/></label><ConsultationLimit text={text}/><p className="muted">公開できる情報だけを記入してください。次の操作ではまだ送信されません。{(!text||store.persisted[id]===true)?'下書きはこのブラウザーに自動保存されます。':'このブラウザーでは下書きを保存できません。ページを閉じると失われます。'}</p><button className="primary" disabled={!!draftResult||!canSend||!editing||!text.trim()||consultationLength(text).over||store.busy||heldHere&&!heldSpec.data} onClick={()=>{store.specSession.sendNotices.delete(id);K(null);F({id,text,source,draftVersion:store.draftStore.capture(id),seq:info.turns.length,fundingMode:cap?.connectionSetup?.fundingMode??includedOnly});}}>送信内容を確認</button></>):<p className="muted">{heldHere?'現在は送信できません。前回の作業の状態や実行枠は進捗タブで確認できます。':'この会話は現在、送信できません。'}{rev?<><a href={scopedHref(1)}>保存された仕様を確認</a>できます。</>:'保存済みの会話は閲覧できます。'}</p>}
      {!confirm&&!releasedForOtherRequests&&cap?.dialogLifecycle===true&&info&&<><button className="carry-open" disabled={store.busy||(!editing&&!info.workspaceDraftLocked)} onClick={e=>{carryOpener.current=e.currentTarget;K(current=>current?.dialogId===id?current:{dialogId:id,text,agree:false});}}>新しい会話へ引き継ぐ</button>{carry&&<div className="notice">{carry.problem&&<p role="status">{carry.problem}</p>}<label>移す公開本文<textarea ref={carryInput} value={carry.text} readOnly={!carryEditable} disabled={store.busy} onChange={e=>K({...carry,text:e.target.value})}/></label><p className="muted">本文は 1000 文字（UTF-16）かつ 2200 バイトまでです。現在 {carry.text.length} 文字、{carryBytes} バイトです。</p>{carry.text.length>1000&&<p role="status">本文が文字数の上限を超えています。移す部分を選んでください。</p>}{carryBytes>2200&&<p role="status">本文が 2200 バイトを超えています。短くしてから引き継いでください。</p>}{canCarrySameRequest?<><label className="check"><input type="checkbox" checked={carry.agree} disabled={!carryEditable} onChange={e=>K({...carry,agree:e.target.checked})}/>同じ依頼として続ける</label><p>{carry.agree?'同じ依頼として会話を続けます。':'これは新しい依頼として相談を始めます。元の依頼・計画・承認は引き継ぎません。'}</p></>:<p>これは<strong>新しい依頼</strong>として相談を始めます。元の依頼・計画・承認は引き継ぎません。</p>}{cap?.selectedPlanDialog&&<p className="muted">「同じ依頼」を選べる場合だけ、依頼IDを維持します。計画がある会話は、新しい依頼として進めます。</p>}
        <button disabled={store.busy||carry.unknown||(!editing&&!info.workspaceDraftLocked)||carry.dialogId!==id||!carry.text.trim()||carry.text.length>1000||carryBytes>2200} onClick={continueCarry}>{carry.nextId?'引き継ぎを再開':'入力欄に移す（送信しない）'}</button> <button disabled={store.busy} onClick={closeCarry}>戻る</button></div>}</>}
      {recovery?.kind==='verification-failed'&&<a href={scopedHref(1)}>この依頼の仕様を見直す</a>}
    </>}</>}
    {tab===1&&<><h2>仕様の版</h2>{failed.map((v,i)=><div className="notice" key={i}><p>{failureText(v)}</p>{v.failedCriterion&&<p>確認した基準：{v.failedCriterion}</p>}{v.reason!=='environment-failure'&&<p>{specEditable?'要求や検収例を見直し、必要な変更は新しい仕様版として保存できます。':'保存された仕様と照らして確認してください。'}</p>}{composer&&<a href={scopedHref(0)}>相談に戻る</a>}</div>)}{!visibleSpecs.length&&<p>仕様の記録はありません。</p>}{visibleSpecs.map((s,i)=>{const prev=visibleSpecs.slice(0,i).findLast(x=>x.source===s.source&&x.dialogId===s.dialogId),diff=prev?['goal','output','requirements','constraints','open','acceptance'].filter(k=>JSON.stringify(prev[k])!==JSON.stringify(s[k])):[];return <details key={i} open={s.current||undefined}><summary>第{s.revision??'不明'}版 · 会話 {s.dialogId.slice(-8)} · {format(s.recordedAt)}</summary><p>{s.goal}</p><p>成果物：{s.output??'未確定'}</p><Facts value={s.requirements}/><p>{s.constraints}</p><p>{s.open}</p><details><summary>検収条件</summary><ConsentValue item={{key:'acceptance',status:s.acceptance?'present':'unknown',required:true,value:s.acceptance}}/></details>{prev&&<SpecificationDiff previous={prev} current={s} fields={diff} dialogs={dialogRows}/>}</details>;})}
      {!edit&&info?.selectTestExamples&&<p>納品テストに残す例は「仕様を編集」で確認・変更できます。変更を保存してから計画に進んでください。</p>}
      {!workspaceDraftReady&&rev?.valid===false&&typeof rev.issue==='string'&&rev.issue&&<p className="notice">計画を作る前に解消してください：{rev.issue}</p>}{showRetainedView&&<>{['existing','delivered'].includes(rev?.proposal?.target)&&<p className="muted">{rev.proposal.retainedRevision==='revise'?'この改修では、納品テストに残す例を見直します。':'この改修では、既存の納品テスト例を保持します。'}</p>}<RetainedExamplesSummary examples={retainedView}/></>}
      {editNotice&&<p className="notice" role="status">{editNotice}</p>}{edit&&!specEditable&&<section className="notice" role="status"><p>会話または計画の状態が変わり、この仕様の編集を続けられません。</p>{editChanged&&<details><summary>未保存の入力を確認</summary><Facts value={edit.proposal}/></details>}<button type="button" disabled={store.busy} onClick={()=>{if(editChanged&&!discardEdit)DE(true);else{DE(false);E(null);}}}>{discardEdit?'変更を破棄して閉じる':'編集を閉じる'}</button>{discardEdit&&<button type="button" onClick={()=>DE(false)}>入力の確認に戻る</button>}</section>}{specEditable&&<>{!edit?<button ref={editOpener} onClick={()=>{DE(false);EN('');E({dialogId:id,rev:rev.rev,proposal:structuredClone(rev.proposal),original:structuredClone(rev.proposal)});}}>仕様を編集</button>:editOutdated&&!discardEdit?<div className="notice" role="status"><p ref={staleEditHeading} tabIndex={-1}>第{edit.rev}版を編集中に、最新版が第{rev?.rev??'不明'}版になりました。{editChanged?'入力に変更があります。旧版の入力を必要に応じてコピーし、最新版から編集し直してください。':'入力に変更はありません。最新版へ切り替えて編集を続けてください。'}</p>{editChanged&&<details><summary>旧版への入力</summary><Facts value={edit.proposal}/></details>}<button disabled={store.busy||!rev?.proposal} onClick={()=>{DE(false);E({dialogId:id,rev:rev.rev,proposal:structuredClone(rev.proposal),original:structuredClone(rev.proposal),previous:editChanged?edit.proposal:null});}}>最新版へ切替</button> <button disabled={store.busy} onClick={()=>editChanged?DE(true):(returnToEdit.current=true,E(null))}>閉じる</button></div>:discardEdit?<div className="notice" role="status"><p>変更を破棄しますか？</p><button disabled={store.busy} onClick={()=>{DE(false);returnToEdit.current=true;E(null);}}>変更を破棄</button> <button autoFocus disabled={store.busy} onClick={()=>DE(false)}>戻って続ける</button></div>:<form onSubmit={e=>{e.preventDefault();void act(async()=>{if(edit.dialogId!==id||edit.rev!==rev.rev)return;await api(`dialogs/${id}/edit`,{body:{revision:edit.rev,proposal:edit.proposal}});EN('仕様を保存しました。最新版を確認してください。');returnToEdit.current=true;E(null);});}}><fieldset disabled={store.busy}>{edit.previous&&<details><summary>切り替え前の入力を確認</summary><Facts value={edit.previous}/></details>}{[['goal','目的'],['output','成果物'],['open','未決定事項']].map(([k,title])=><label key={k}>{title}<textarea autoFocus={k==='goal'} value={edit.proposal[k]??''} onChange={e=>E({...edit,proposal:{...edit.proposal,[k]:e.target.value}})}/></label>)}{Array.isArray(edit.proposal.requirements)&&edit.proposal.requirements.map((r,i)=><label key={r.id??i}>要求：{r.id??i+1}<textarea value={r.description??''} onChange={e=>E({...edit,proposal:{...edit.proposal,requirements:edit.proposal.requirements.map((item,n)=>n===i?{...item,description:e.target.value}:item)}})}/></label>)}{info.selectTestExamples&&<RetainedCaseEditor proposal={edit.proposal} onChange={proposal=>E({...edit,proposal})}/>}<button className="primary" disabled={edit.dialogId!==id||rev.rev!==edit.rev}>新しい仕様版を保存</button> <button type="button" onClick={()=>editChanged?DE(true):(returnToEdit.current=true,E(null))}>閉じる</button></fieldset></form>}</>}
      {!cap?.workspaceRequest&&<div><button disabled={!canPlan||!!edit||store.busy} onClick={()=>act(async()=>{await api(`dialogs/${id}/handoff`,{body:{revision:rev.rev}});navigate(d.id,2);})}>仕様から未承認の計画を作る</button>{!canPlan&&!canRecover&&<p className="muted">{localPlanReason??(cap?.developmentBlocked?<>実行には開発制限があります。 <a href="#system" onClick={openSystemFromSpec}>システムで停止理由を確認</a></>:'計画を作成できる状態か確認できません。')}</p>}
      {canRecover&&<><p>以前の計画・承認・納品を保持し、別の未承認計画を作ります。承認や実行は別の操作です。</p><button disabled={!!edit||store.busy} onClick={()=>act(async()=>{await api(`projects/${recovery.id}/recover`,{body:{dialog:id,revision:rev.rev,digest:recovery.digest}});navigate(d.id,2);})}>{recovery.kind==='improvement'?'改善用の未承認計画を作る':'新しい未承認計画を作る'}</button></>}</div>}
    </>}
    {planId&&tab>=2&&!cap?.workspaceRequest&&(d.plans.length>1||!visiblePlans.length)&&<p className="muted">{visiblePlans.length?'選択した計画を表示しています。':'選択した計画を表示できません。'} <a href={viewHref(d.id,tab)}>この依頼の全計画を見る</a></p>}
    {tab===2&&!cap?.workspaceRequest&&<><h2>計画と承認</h2>{!visiblePlans.length&&<p>計画はまだありません。</p>}{visiblePlans.map(p=><article className="line" key={p.id}><strong><RequestStatus stateKey={p.state.key} fallback={p.recordedState}/></strong><p>計画 {p.id.slice(-10)} · 作業期限 {format(p.due)}</p>{p.approval&&<button onClick={()=>open(types[0],p.id)}>内容を確認{p.approvedAt?'（承認済み・閲覧のみ）':''}</button>}{p.approvedAt&&<p>承認記録：{format(p.approvedAt)}</p>}</article>)}</>}
    {tab===3&&!cap?.workspaceRequest&&<><h2>進捗・観測記録</h2>{!visiblePlans.length&&<p>計画の実行記録はありません。</p>}{visiblePlans.map(p=><article className="line" key={p.id}><h3>計画 {p.id.slice(-10)} · <RequestStatus stateKey={p.state.key}/></h3>{p.state.key==='verification-failed'&&<div className="notice">
        <p>{failureText(p.observations.findLast(o=>o.kind==='verification'&&o.pass===false)??{})} 候補は納品されていません。</p>
        <a href={viewHref(d.id,1,p.id)}>仕様を見直す</a>
      </div>}
      {p.state.key==='verification-unavailable'&&<p className="notice">検収環境の問題で結果を判定できませんでした。下の観測記録で停止した工程を確認してください。</p>}
      {p.state.key==='held-deadline'&&<p className="run-hold">作業期限を過ぎたため保留になりました。下の記録で最後の工程を確認してください。</p>}
      {p.state.key==='held'&&<p className="run-hold">下の記録で最後に確認できた工程を確認してください。</p>}
      {p.publication&&<div className="notice"><StatusBadge state={p.publication.state==='not-delivered'?'undelivered':'unconfirmed'}/><p>独立検収には合格しました。{p.publication.state==='not-delivered'?'納品処理に失敗し、成果物は提供されていません。':'納品の成立を確認できません。成果物はまだ提供されていません。'}</p>{p.publication.reason&&<p>確認した段階：{({deadline:'納品前に期限到来','file-write':'納品ファイルの作成',integrity:'納品の整合確認',commit:'納品記録の確定'})[p.publication.reason]}</p>}<p>ローカル枠：{p.publication.localSlot==='free'?'空き':p.publication.localSlot==='held-by-this-attempt'?'対象試行が保持':'使用中'}。外部精算は未評価です。</p><a href="#system">再送せず、システムで影響と保守を確認</a></div>}<ExecutionBoundary value={p.executionBoundary}/><Progress progress={p.progress} records={recordsFor(p)}/></article>)}</>}
    {tab===4&&!cap?.workspaceRequest&&<><h2>成果物 {(!planId||visiblePlans.length>0)&&<DeliveryTotal count={deliveryCount}/>}</h2>{deliveryCount===0&&<p>公開された納品はありません。</p>}{visiblePlans.flatMap(p=>p.deliveries.map(x=>{const key=x.id+':'+x.digest, viewAttempt=store.specSession.viewAttempts.get(key), route=`projects/${x.id}/delivery`, accessible=x.href===`/api/${route}`;
      return <article className="line" key={key}><h3>計画 {p.id.slice(-10)} からの納品</h3><p>納品時刻：{format(x.recordedAt)}</p><p>閲覧：{x.viewedAt?format(x.viewedAt):'記録なし'} ／ 内容の確認：{x.confirmedAt?format(x.confirmedAt):'記録なし'}</p>
      {payload?.key===key&&accessible?<><button type="button" aria-expanded="true" onClick={()=>File(null)}>成果物を閉じる</button>
        <ViewedDelivery data={payload.data} scope={payload.scope} request={d.id} plan={p.id} item={x} attempts={store.specSession.viewAttempts} {...{act,reload}} busy={store.busy}/></>:accessible&&<button aria-expanded="false" disabled={store.busy} onClick={e=>{
          const opener=e.currentTarget,scope=location.hash;
          void act(async()=>{const data=await api(route);
            if(!opener.isConnected||location.hash!==scope)return;
            if((data.deliveryDigest??data.digest)!==x.digest||!data.files||typeof data.files!=='object'||Array.isArray(data.files))throw Error('unexpected delivery');
            File({key,data,scope});
          },'成果物を取得できませんでした。状態を再取得して確認してください。');
        }}>成果物を見る</button>}
      {recovery?.kind==='improvement'&&recovery.id===p.id&&d.conversations.some(c=>c.id===recovery.dialog)&&<button disabled={store.busy} onClick={()=>act(async()=>{const n=checked(await api(`dialogs/${recovery.dialog}/fork`,{body:{}}),'created');navigate((await query('request-for-dialog/'+n.id,'resolved')).id,1);})}>この納品から改善の相談を始める</button>}
      <p>検収が保証しないこと：</p><Facts value={p.approval?.items.find(i=>i.key==='notVerified')?.value}/><p>{x.confirmedAt?'内容を確認した記録があります。':x.viewedAt?'閲覧は記録済みです。内容を確かめたら「確認しました」を押してください。':viewAttempt==='unknown'?'閲覧の記録を確認できていません。成果物の表示欄から閲覧記録を確認できます。':viewAttempt==='pending'||viewAttempt==='saved'?'閲覧記録を確認しています。記録が反映されると「確認しました」を押せます。':accessible?'まず「成果物を見る」で内容を開いてください。閲覧が記録されると「確認しました」を押せます。':'閲覧できる成果物を確認できないため、内容の確認を記録できません。'}</p><button disabled={store.busy||!x.viewedAt||!!x.confirmedAt} onClick={()=>act(()=>api(`deliveries/${x.id}/access`,{body:{digest:x.digest,action:'confirmed'}}))}>確認しました</button><p className="muted">確認記録は人間の検収・承認ではありません。</p></article>; }))}</>}
    {cap?.workspaceRequest&&tab!==0&&<WorkspaceRequest key={JSON.stringify([d.id,id,planId])} id={d.id} dialogId={id} selectedPlanDialog={cap.selectedPlanDialog===true} canCreate={cap.dialogCanCreate} connection={cap.connections?.workspace} workTargets={cap.workTargets} workTargetReady={rev?.workTargetReady===true} workTargetIssue={rev?.workTargetIssue} workTargetKind={rev?.workTargetKind} deliverySource={source?.baselineSource??(source&&!source.kind?source:null)} consult={consult} preview={cap.workspacePreview} existingOnly={cap.workspaceExistingOnly} tab={tab} revision={(cap.workspacePreview?rev?.valid:rev?.workspaceReady||rev?.valid)?rev.rev:null} editingSpecification={tab===1&&!!edit} busy={store.busy||(tab===1&&!!edit)} {...{act,navigate,reload,refresh}}/>}
    </section></Boundary><details><summary>依頼の識別・所属根拠</summary><code>{d.id}</code><Facts value={d.membership.length?d.membership:d.source}/><Facts value={d.handovers}/></details></>;
}
function System({result,reload,open,refresh}) {return <><h1>システム管理</h1><Load result={result} retry={reload}>{({system:s})=>{const unsettled=Array.isArray(s.unsettled)?s.unsettled:[],unlinked=s.unlinkedUnknown??{},unlinkedCount=Number.isSafeInteger(unlinked.count)?unlinked.count:null,holdingSlot=Number.isSafeInteger(unlinked.holdingSlot)?unlinked.holdingSlot:null,needsMaintenance=unsettled.length>0||unlinkedCount===null||unlinkedCount>0,blockKind={quarantine:'隔離',qualification:'資格',resource:'実行枠',consent:'承認条件',unknown:'未確認'};
  const protectedRun=projectQuarantined(s);
  const closed=!!s.legacyConsultationClosedAt;
  return <>{closed?<ProjectControls refresh={refresh} reload={reload} legacyBusy={s.localSlot?.state==='occupied'}/>:<><WindowsSettings refresh={refresh}/><ParallelSettings refresh={refresh} legacyBusy={s.localSlot?.state==='occupied'}/></>}{protectedRun&&<section className="panel" aria-labelledby="quarantine-heading">
    <h2 id="quarantine-heading">プロジェクト実行が停止している理由</h2>
    <p>{s.localSlot?.state==='free'?'従来の実行枠は空いています。 ':''}過去の外部処理に対する保護設定が有効なため、通常実行が許可されていないプロジェクトは開始できません。</p>
    <p>管理者が対象の試行と接続先アカウントの処理履歴・利用明細を照合し、再開できる範囲を判断します。</p>
    <button type="button" onClick={reload}>現在の状態を再取得</button>
  </section>}<section className="panel"><h2>{closed?'旧相談の受付と資格記録':'実行と資格'}</h2>
    {closed&&<p>旧相談の新規受付は {format(s.legacyConsultationClosedAt)} に終了しました。下の資格は旧試験専用です。新しいプロジェクトの登録・送信許可とは別に管理されます。</p>}<p>従来の実行枠：{s.localSlot?.state==='free'?'空き':s.localSlot?.state==='occupied'?'使用中':'未確認'}</p><p>実行枠の空き、外部処理の精算、実行の許可は別々の事実です。</p><ul>{s.blockReasons.filter(b=>(!protectedRun||b.reason!=='external-quarantine')&&(!closed||b.reason!=='qualification-unconfirmed')).map((b,i)=><li key={i}>{reason[b.reason]??'実行条件の一部を確認できません。'} {blockKind[b.kind]&&<small>（{blockKind[b.kind]}）</small>}</li>)}</ul>{s.normalConsultation?(s.normalConsultation.ready?<p>Codexへの相談送信：準備済み。作業の実行には、計画ごとの承認が必要です。</p>:<p>Codexへの相談送信は準備が整っていません。<a href="#home">ホームの「AIとの接続」を確認</a>してください。下書きは作成できます。</p>):<details><summary>資格の記録（{s.qualifications.filter(q=>q.status==='verified').length} / {s.qualifications.length} 確認済み）</summary>
      <p>旧相談の送信許可：{s.dialogGrant?.present?'記録あり':'記録なし'}</p><ul>{s.qualifications.map((q,i)=><li key={i}>L{q.level}：{q.status==='verified'?'確認済み':'未確認'}</li>)}</ul></details>}
  {closed&&<p className="muted">記録は試験結果から読み取ります。この画面で手動で合格にすることはできません。</p>}
  {!s.normalConsultation&&<div className="review-actions"><button type="button" onClick={reload}>資格記録を再確認</button><small role="status">確認時刻 {format(result.data.snapshot.observedAt)}</small></div>}
  {s.trialView&&recordId(s.trialView.id)&&<><h3>実行先の資格化試験</h3><p>{s.trialView.goal??'試験目的未記録'}</p><button onClick={()=>open(types[1],s.trialView.id)}>試験契約を確認</button><ExecutionBoundary value={s.trialView.executionBoundary}/><Progress records={s.trialView.observations??[]} progress={s.trialView.progress}/></>}
  </section>{closed&&<WindowsSettings refresh={refresh}/>}<section className="panel"><h2>未確定の外部処理と保守</h2>{needsMaintenance?<><p>担当：{s.maintainer?.role??'設定なし'} ／ 緊急度：未確定</p><p>依頼等に紐づく記録 {unsettled.length} 件、紐づかない記録 {unlinkedCount===null?'未確認':`${unlinkedCount} 件`}。自動で再送・精算しません。</p>{unlinkedCount!==null&&unlinkedCount>0&&<p>紐づかない記録のうち、実行枠を保持している件数：{holdingSlot===null?'未確認':`${holdingSlot} 件`}</p>}<ul>{unsettled.map((r,i)=><li key={i}>{r.planId??r.dialogId??r.trialId??'記録'}：{r.holdsSlot?'枠を保持':'枠は保持していない'} · {format(r.observedAt)}</li>)}</ul><details><summary>保守担当向けの手順</summary><p>記録と影響を確認してから、別の保守手順に従ってください。この画面では資源の解放・再送・精算はできません。</p><ol><li>対象の依頼・試行と、実行枠の保持を照合してください。</li><li>送信境界・終端・外部側の結果を、権限のある担当者が確認してください。担当未設定なら所有者が担当を決めます。</li><li>証拠が揃うまでは再送・枠の手動解放・精算済みへの変更をしないでください。保守レビューと所有者承認は通常の実行承認と別です。</li></ol><details><summary>技術詳細：保守手順の参照先</summary><code>scripts/inspect-last-run.mjs</code> ／ <code>g2/local-recovery.mjs</code></details></details></>:<p>結果が未確定の外部処理の記録はありません。</p>}</section>
  </>}}</Load></>;}
function draftOrigin(route){
  const draft=history.state?.localDraft;
  return route.page==='detail'&&location.hash===viewHref(route.id)&&draft?.request===route.id&&recordId(draft.dialog)
    ?draft.dialog:null;
}
function App(){
  const [initialOrigin]=useState(()=>projectRunListOrigin(history.state,readRoute().page==='list'?'#list':location.hash));
  const [projectReturn,setProjectReturn]=useState(()=>readRoute().page==='list'?initialOrigin:null);
  const detailOrigin=useRef(initialOrigin);
  const [listView,setListView]=useState(()=>projectReturn?.view??{offset:0,query:'',identity:'',archived:false}),[categoryOffsets,setCategoryOffsets]=useState({});
  const systemOrigin=systemSpecOrigin(history.state,location.hash);
  const [originList,setOriginList]=useState(()=>{
    const route=readRoute(),dialog=draftOrigin(route);
    return dialog?{page:'list',request:route.id,dialog}:null;
  }),[returnFocus,setReturnFocus]=useState(null);
  const homeRun=useRef(null),[homeReturn,setHomeReturn]=useState(null);
  const [fromHome,setFromHome]=useState(false),[route,R]=useState(readRoute),[refresh,G]=useState(0),[sheet,H]=useState(null),[code,C]=useState(''),[busy,B]=useState(false),[error,E]=useState(null),[resumeState,RS]=useState({kind:'idle'}),[creation,CC]=useState(null);
  const [draftStore]=useState(()=>createDraftStore());
  const [projectSession]=useState(createProjectSession),[attempts]=useState(()=>approvalAttempts());
  useEffect(()=>{attempts.migrate();},[attempts]);
  const [specSession]=useState(()=>({edits:new Map(),dialogs:new Map(),viewAttempts:new Map(),sendNotices:new Map()}));
  const {drafts,persisted,editors,recovered}=useSyncExternalStore(draftStore.subscribe,draftStore.snapshot);
  const unsaved=Object.values(recovered??{}).some(Boolean)||Object.entries(drafts).some(([id,text])=>text&&persisted[id]===false);
  const setDraft=draftStore.set;
  const lock=useRef(false),resume=useRef({}),pairCode=useRef(initialPairCode),autoPair=useRef(false),routeRef=useRef(location.hash),main=useRef(null);
  const reload=useCallback(()=>G(x=>x+1),[]), navigate=(id,tab=0)=>{location.hash=viewHref(id,tab);};
  const [explicitRefresh,bumpExplicitRefresh]=useState(0);
  const reloadExplicitly=useCallback(()=>{bumpExplicitRefresh(n=>n+1);reload();},[reload]);
  const system=useResource('system','system',refresh), ready=!!system.data;
  useEffect(()=>{
    if([401,403].includes(system.error?.status)){projectSession.reset();specSession.edits.clear();specSession.dialogs.clear();}
  },[system.error,projectSession]);
  const transientSystemFailure=isTransientReadFailure(system.error);
  const detail=useResource(ready&&route.page==='detail'?`requests/${route.id}`:null,'detail',refresh);
  const dialogs=useResource(ready&&route.page==='detail'?'dialogs':null,'dialogs',refresh);
  const [caps,A]=useState(null);
  useEffect(()=>{if(!ready)return;const ac=new AbortController();api('ui-capabilities',{signal:ac.signal}).then(x=>{if(ac.signal.aborted)return;if(!x||typeof x!=='object'||Array.isArray(x)||typeof x.dialogCanCreate!=='boolean'){A(undefined);return;}A({...Object.fromEntries(['publicTrial','dialogCanCreate','dialogLifecycle','normalDialog','amendments','contractAvailable','developmentBlocked','workspaceRequest','workspacePreview','workspaceExistingOnly','consultationUnqualified','selectedPlanDialog'].map(k=>[k,x[k]===true])),connections:x.connections&&typeof x.connections==='object'&&validConnection(x.connections.consultation)?x.connections:null,workTargets:x.workTargets,connectionSetup:x.connectionSetup&&typeof x.connectionSetup==='object'&&x.connectionSetup.roles&&typeof x.connectionSetup.roles==='object'?x.connectionSetup:null,planning:x.planning&&typeof x.planning==='object'?x.planning:{},recoveries:Array.isArray(x.recoveries)?x.recoveries.filter(r=>r&&recordId(r.id)&&recordId(r.dialog)&&['expired','verification-failed','improvement'].includes(r.kind)&&Number.isSafeInteger(r.revision)&&/^[a-f0-9]{64}$/.test(r.digest)):[]});},()=>{if(!ac.signal.aborted)A(undefined);});return()=>ac.abort();},[ready,refresh]);
  useEffect(()=>{
    if(route.page==='list'&&history.state?.projectRunList){
      const {projectRunList,...rest}=history.state;
      history.replaceState(rest,'');
    }
  },[route]);
  useEffect(()=>{const hash=e=>{
    if(e.newURL!==location.href)return;
    const old=new URL(e.oldURL).hash.slice(1),next=readRoute(),fromList=old==='list'||attentionViewKeys.includes(old);
    if(fromList&&next.page==='detail'){
      const dialog=draftOrigin(next);
      setOriginList({page:old,request:next.id,dialog,href:dialog?null:location.hash});
    }
    const stored=projectRunListOrigin(history.state,next.page==='list'?'#list':location.hash);
    if(next.runId){
      detailOrigin.current=stored;
      const opened=!stored&&(old==='home'||old==='');
      setFromHome(opened);homeRun.current=opened?location.hash:null;
    }else{
      setHomeReturn(next.page==='home'&&homeRun.current==='#'+old?homeRun.current:null);homeRun.current=null;
      const origin=next.page==='list'?(stored??(detailOrigin.current?.href==='#'+old?detailOrigin.current:null)):null;
      if(origin)setListView(origin.view);
      setProjectReturn(origin);
      detailOrigin.current=null;
    }
    setReturnFocus(old.startsWith('request=')?old.split('&')[0].slice('request='.length):null);
    routeRef.current=location.hash;R(next);H(null);E(null);
  };window.addEventListener('hashchange',hash);return()=>window.removeEventListener('hashchange',hash);},[]);
  const previousPage=useRef(null),resumeHome=useRef(false);
  const legacyClosed=!!system.data?.system.legacyConsultationClosedAt,[olderShown,showOlder]=useState(false),oldDraft=!!(drafts.new||recovered?.new),keepDraft=useRef(false);
  if(oldDraft)keepDraft.current=true;
  const showGroup=runState=>{setListView({offset:0,query:'',identity:'',archived:false,runState,projectRunOffset:0});location.hash='list';};
  const openOldDraft=()=>{showOlder(true);requestAnimationFrame(()=>requestAnimationFrame(focusNewConsult));};
  function resumeDraft(dialog,request){
    if(dialog==='new'){resumeHome.current=true;showOlder(true);location.hash='home';return;}
    // Keep the dialog selection across reloads without putting draft text in history or URLs.
    const oldURL=location.href;
    history.pushState({localDraft:{dialog,request}},'',viewHref(request));
    window.dispatchEvent(new HashChangeEvent('hashchange',{oldURL,newURL:location.href}));
  }
  useEffect(()=>{
    const page=JSON.stringify([route.page,route.id]);
    if(previousPage.current===page)return;
    const restoring=originList&&originList.page===route.page&&originList.request===returnFocus;
    if(!restoring&&!(projectReturn&&route.page==='list')){
      main.current?.focus({preventScroll:true});
      if(previousPage.current!==null)window.scrollTo(0,0);
    }
    previousPage.current=page;
    if(resumeHome.current&&route.page==='home')focusNewConsult();
    resumeHome.current=false;
  },[route.page,route.id,originList,returnFocus,projectReturn]);
  useEffect(()=>{if(route.page==='home')return draftStore.watchEditor('new');},[draftStore,route.page]);
  useEffect(()=>watchTransientReadRecovery({transient:transientSystemFailure,onRead:reload}),[transientSystemFailure,reload]);
  useEffect(()=>{if(!ready)return;const events=new EventSource('/api/events');let t;const later=()=>{clearTimeout(t);t=setTimeout(reload,250);};events.addEventListener('state',later);window.addEventListener('focus',later);const interval=setInterval(()=>{if(!document.hidden)reload();},45000);return()=>{events.close();clearInterval(interval);clearTimeout(t);window.removeEventListener('focus',later);};},[ready,reload]);
  async function act(fn,message='操作結果を確認できません。自動で再試行しません。状態を再取得して確認してください。'){
    if(lock.current)return; lock.current=true;B(true);E(null);const scope=routeRef.current;
    try{await fn(scope);}catch(cause){if(routeRef.current===scope)E({scope,message:cause?.lordMessage??message});}finally{lock.current=false;B(false);reload();}
  }
  const creationError=message=>Object.assign(Error(message),{lordMessage:message});
  async function completeCreation(item,scope){
    let current=item;
    if(current.stage==='seed'){
      if(current.text&&!(await draftStore.seed(current.id,current.text))){CC({...current,stage:'seed'});throw creationError('相談は作成されましたが、下書きをコピーできませんでした。作成済みの相談を再開するか、依頼一覧で確認してください。');}
      current={...current,stage:'source'};CC(current);
    }
    if(current.stage==='source'){
      if(current.source&&!saveDelivery(current.id,current.source)){CC({...current,stage:'source'});throw creationError('相談は作成されましたが、引き継ぐ仕様を保存できませんでした。作成済みの相談を再開してください。');}
      current={...current,stage:'resolve'};CC(current);
    }
    let resolved;try{resolved=await query('request-for-dialog/'+item.id,'resolved');}catch{CC({...item,stage:'resolve'});throw creationError('相談は作成されましたが、依頼への関連付けを確認できませんでした。作成済みの相談を再開するか、依頼一覧で確認してください。');}
    const cleared=!item.original||await draftStore.clearIfCurrent(item.from,item.original);
    const stillHere=location.hash===scope&&routeRef.current===scope;
    CC(stillHere&&cleared?null:{stage:'complete',request:resolved.id});
    if(stillHere)navigate(resolved.id);
  }
  const resumeCreation=()=>creation?.id&&act(scope=>completeCreation(creation,scope),'作成済みの相談を再開できませんでした。再送せず、依頼一覧で確認してください。');
  // Creating a consultation never sends anything; the text only becomes that conversation's draft.
  const begin=(text='',from='new',sourceRequest=null)=>{if(creation)return;if(from&&!draftStore.isEditor(from))return;return act(async scope=>{
    const original=from?draftStore.capture(from):null;let source=null;
    if(sourceRequest)try{source=await query(`workspace-requests/${sourceRequest}/saved-specification`,'saved-specification');if(source.request!==sourceRequest)throw Error('source request mismatch');}catch{throw creationError('引き継ぐ仕様を取得できなかったため、相談は作成していません。再取得してからもう一度確認してください。');}
    let created;try{created=checked(await api('dialogs',{body:{}}),'created');}catch{CC({unknown:true});throw creationError('相談の作成結果を確認できませんでした。自動で作り直さず、依頼一覧を確認してください。');}
    const item={id:created.id,text,from,original,source,stage:'seed'};CC(item);await completeCreation(item,scope);
  },'相談を作成できたか確認できません。自動で作り直さず、依頼一覧で確認してください。');};
  const pair=value=>act(async()=>{
    try{await api('pair',{body:{code:value}});}
    catch{await query('system','system');} // Only read back the result if the pairing response was lost.
    C('');
  },'接続結果を確認できません。「再取得」で現在の状態を確認してください。入力画面が続く場合は、起動時の一回限りのコードを確認してください。');
  useEffect(()=>{if(system.error?.auth==='pairing-required'&&pairCode.current&&!autoPair.current){autoPair.current=true;const value=pairCode.current;pairCode.current=null;pair(value);}},[system.error]);
  const capture=()=>act(async()=>{
    if(resume.current.done)return;
    RS({kind:'saving'});
    try{
      const token=resume.current.token??=crypto.randomUUID();
      const result=checked(await api('usage/resume',{body:{token}}),'resume');
      resume.current.done=true;
      RS(result.previous?{kind:'comparison',previousToken:result.previous.token}:{kind:'created'});
    }catch(error){
      RS({kind:'idle'});
      throw error;
    }
  },'記録結果を確認できませんでした。同じボタンでもう一度確認できます。');
  const open=(kind,id)=>{if(recordId(id))H({kind,id});};
  return <div className="app"><header className="top"><a className="brand" href="#home">LORD</a><span>依頼デスク</span><div className="right"><button onClick={reloadExplicitly}>再取得</button></div></header>
    <nav className="rail" aria-label="主な画面">{[['home','ホーム'],['list','依頼一覧'],['projects','プロジェクト'],...(system.data&&!system.data.system.legacyConsultationClosedAt?attentionViewKeys.map(key=>[key,attentionViews[key]]):[]),['system','システム']].map(([page,label])=><a key={page} href={'#'+page} data-view={attentionViewKeys.includes(page)?page:undefined} aria-current={route.page===page?'page':undefined}>{attentionViewGlyph[page]&&<span aria-hidden="true">{attentionViewGlyph[page]}</span>}{label}</a>)}</nav>
    <main ref={main} tabIndex={-1} id="main">
    {system.error?.auth==='pairing-required'?<form className="panel" onSubmit={e=>{e.preventDefault();void pair(code);}}><h1>このブラウザーをLORDに接続</h1>{busy?<p role="status">接続しています…</p>:<><p>LORDを起動したウィンドウに表示された一回限りのコードを入力してください。コード付きの起動リンクから開いた場合は自動で接続を確認します。</p><p className="muted">保存済みの下書きは、同じブラウザーで接続し直した後も開けます。</p></>}<label>一回限りのコード<input type="password" autoComplete="off" value={code} onChange={e=>C(e.target.value)}/></label><button className="primary" disabled={busy||!code}>接続する</button></form>:system.error?.auth==='access-required'?<section className="panel"><h1>所有者の認証を確認できません</h1><p>Cloudflare Access のログイン状態を確認するため、この公開URLを開き直してください。送信や承認は再実行しません。</p><ReopenPage keepTab={unsaved} retry={reload}/></section>:!ready?<Load result={system} retry={reload} entry keepTab={unsaved}>{()=>null}</Load>:<>
      {caps===undefined&&<div className="notice" role="status"><p>相談の受付・接続状況を読み込めませんでした。</p><button type="button" onClick={reload}>受付状況を再確認</button></div>}

      <Boundary key={route.page+':'+(route.id??'')} label="依頼デスク">
      {route.page==='detail'&&originList?.request===route.id&&<a className="return-list" href={'#'+originList.page}>‹ {attentionViews[originList.page]??'依頼一覧'}に戻る</a>}
      {route.page==='home'&&(!system.data?.system.legacyConsultationClosedAt?<Home legacyClosed={!!system.data?.system.legacyConsultationClosedAt} {...{refresh,reload,open,busy,resumeState}} connections={caps?.connections} setup={caps?.connectionSetup} startPanel={<StartConsult legacyClosed={!!system.data?.system.legacyConsultationClosedAt} persisted={persisted.new===true} draft={drafts.new??''} setDraft={v=>setDraft('new',v)} start={()=>begin((drafts.new??'').trim())} busy={busy} creationPending={!!creation} canCreate={caps?.dialogCanCreate} ready={!caps?null:!caps.connections||caps.connections.consultation.state==='ready'} editor={editors.new??'pending'} takeOver={()=>draftStore.takeOver('new')} retryEditor={()=>draftStore.retryEditor('new')} recovered={recovered?.new} dismissRecovery={()=>draftStore.dismissRecovery('new')}/>} resume={capture}/>:
        <ProjectHome returnHref={homeReturn} refresh={refresh} system={system.data.system} openProject={id=>{projectSession.projectId=id;location.hash='projects';}} showGroup={showGroup}
          draftNotice={oldDraft&&!olderShown&&<p className="notice" role="status">{recovered?.new?'保存できなかった下書きがあります。':'以前ホームで書いた下書きが残っています。'} <button type="button" onClick={openOldDraft}>下書きを開く</button></p>}
          older={<OlderRecords refresh={refresh} system={system.data.system} shown={olderShown} show={showOlder}><Home legacyClosed={!!system.data?.system.legacyConsultationClosedAt} {...{refresh,reload,open,busy,resumeState}} connections={caps?.connections} setup={caps?.connectionSetup} startPanel={keepDraft.current&&<StartConsult legacyClosed={!!system.data?.system.legacyConsultationClosedAt} persisted={persisted.new===true} draft={drafts.new??''} setDraft={v=>setDraft('new',v)} start={()=>begin((drafts.new??'').trim())} busy={busy} creationPending={!!creation} canCreate={caps?.dialogCanCreate} ready={!caps?null:!caps.connections||caps.connections.consultation.state==='ready'} editor={editors.new??'pending'} takeOver={()=>draftStore.takeOver('new')} retryEditor={()=>draftStore.retryEditor('new')} recovered={recovered?.new} dismissRecovery={()=>draftStore.dismissRecovery('new')}/>} resume={capture}/></OlderRecords>}/>)}
      {attentionViewKeys.includes(route.page)&&<AttentionPage legacyClosed={legacyClosed} showGroup={showGroup} view={route.page} offset={categoryOffsets[route.page]??0} setOffset={v=>setCategoryOffsets(prev=>({...prev,[route.page]:v}))} returnHref={returnFocus===originList?.request&&route.page===originList?.page?originList.href:null} {...{refresh,reload,open}}/>}
      {route.page==='list'&&<List legacyClosed={!!system.data?.system.legacyConsultationClosedAt} workspace={caps?.workspaceRequest} draftPanel={<LocalDrafts {...{drafts,draftStore,refresh,reload,busy}} onResume={resumeDraft} returnDialog={returnFocus===originList?.request?originList.dialog:null}/>} createPanel={system.data?.system.legacyConsultationClosedAt?<div className="create"><a className="button primary" href="#projects">新しく依頼する</a></div>:<div className="create">{caps?.consultationUnqualified&&<p role="status">環境の承認待ちです。相談を作成して入力欄に下書きできますが、まだCodexへ送信できません。</p>}<button className="primary" disabled={busy||!!creation||caps?.dialogCanCreate!==true} onClick={()=>begin('',null)}>新しい相談を始める</button>{caps?.dialogCanCreate===false&&<small>現在、新規相談の受付を確認できません。</small>}</div>} view={listView} setView={setListView} projectReturn={projectReturn} clearProjectReturn={()=>setProjectReturn(null)} returnHref={returnFocus===originList?.request&&originList?.page==='list'?originList.href:null} {...{refresh,reload,act,busy}}/>}
      {route.page==='projects'&&<ProjectOrchestration fromHome={fromHome} key={route.runId?JSON.stringify([route.projectId,route.runId]):'projects'} targetProjectId={route.projectId} targetRunId={route.runId} session={projectSession} refresh={refresh} busy={busy} system={system.data?.system} explicitRefresh={explicitRefresh} refreshStatus={reloadExplicitly}/>}
      {route.page==='system'&&<>{systemOrigin&&<a className="return-list" href={systemOrigin}>‹ 依頼の仕様に戻る</a>}<System result={system} {...{reload,open,refresh}}/></>}
      {route.page==='invalid'&&<section className="panel"><h1>このURLを開けません</h1><a href="#list">依頼一覧に戻る</a></section>}
      {route.page==='detail'&&<Load result={detail} retry={reload}>{({request})=>{
        const resumeDialog=draftOrigin(route);
        if(resumeDialog&&!matchesDraftRequest(request,route.id,resumeDialog)){
          return <p className="notice" role="alert">下書きの会話と依頼の対応を確認できません。依頼一覧から下書きを選び直してください。</p>;
        }
        return <Detail resumeDialog={resumeDialog} key={request.id} d={request} tab={route.tab} planId={route.planId} dialogRows={dialogs.data} dialogLoadError={dialogs.error} cap={caps} store={{specSession,drafts,setDraft,busy,persisted,editors,recovered,draftStore}} consult={creation?undefined:(text,sourceRequest)=>begin(text,null,sourceRequest)} {...{act,open,reload,refresh,navigate:(id,t)=>{if(readRoute().id===route.id)navigate(id,t);}}}/>;
      }}</Load>}
      </Boundary>
    </>}
    {ready&&creation&&<section className="notice" role="status">{creation.stage==='complete'?<><p>相談を作成しました。</p><a href={viewHref(creation.request)}>作成した相談を開く</a> <button disabled={busy} onClick={()=>CC(null)}>確認済みとして新しい作成を許可する</button></>:creation.unknown?<><p>相談の作成結果を確認できません。自動で作り直していません。依頼一覧を確認してください。</p><a href="#list">依頼一覧で確認</a> <button type="button" disabled={busy} onClick={()=>{CC(null);E(null);}}>確認済みとして新しい作成を許可する</button></>:<><p>相談は作成済みです。{({seed:'下書きの保存',source:'引き継ぐ仕様の保存',resolve:'依頼への関連付け'})[creation.stage]??'作成後の確認'}を再開できます。再開には作成時の本文を使います。</p><button type="button" disabled={busy} onClick={()=>void resumeCreation()}>作成を再開</button> <a href="#list">依頼一覧で確認</a> <button type="button" disabled={busy} onClick={()=>{CC(null);E(null);}}>作成済みを確認して新しい作成に戻る</button><p className="muted">作成済みの相談は一覧に残ります。未完了の引き継ぎはここで終了します。</p></>}</section>}
    {error?.scope===routeRef.current&&<p className="notice" role="status">{error.message}</p>}
    </main>
    {sheet&&ready&&<Boundary key={sheet.kind+sheet.id} label="承認内容の確認"><Sheet attempts={attempts} target={sheet} close={()=>H(null)} refresh={refresh} updated={reload}/></Boundary>}
  </div>;
}
createRoot(document.getElementById('root')).render(<Boundary label="LORD" onHome={()=>{location.hash='home';}}><App/></Boundary>);
