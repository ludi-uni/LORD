import {formalCriteriaInput,formalCriteriaText,formalScopeLabels} from './formal-criteria.mjs';
import {focusPendingProjectRun,matchesProjectRun} from './project-run-route.mjs';
import {goalOutcome} from './goal-outcome.mjs';
import {goalReadMode} from '../goal-read-mode.mjs';
import {HeldStatus,StatusBadge} from './delivery-status.jsx';
import {CapabilityPreflight} from './capability-preflight.jsx';
import {assignmentChanged} from '../route-assignment.mjs';
import {reviewRouting} from './project-settings.mjs';
import {pollProjectRuns,projectDraft,reviewFileSelection,writableProjectRole} from './project-session.mjs';
import {holdGuidance,projectStartBlock,projectStartGuidance,validRunDeadline,watchRunDeadline} from './orchestration-status.mjs';
import {workflowRecommendation} from './workflow-recommendation.mjs';
import React,{useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {createPortal} from 'react-dom';
import {ProjectWorkspace} from './project-workspace.jsx';
import {ProjectDirectory,useProjectOrder} from './project-directory.jsx';
import {ExpiryCountdown} from './expiry-countdown.jsx';
import {ProjectSpending,ProjectSpendingSummary} from './project-spending.jsx';
import {spendingRequest} from './project-spending-form.mjs';
import {accessPresets,approvalSummary,currentPreset,presetAccess,requestSummary} from './request-form.mjs';
import {RunOverview} from './run-overview.jsx';

const classifications={oss:'OSS（公開可能）',closed:'クローズドソース（非公開）'};
const states={draft:'承認待ち',running:'実行中',held:'保留',completed:'完了',waiting:'未開始',reserved:'準備中',sending:'送信中',verified:'応答取得済み',collected:'応答取得後に停止',rejected:'送信前に停止',unknown:'結果未確定'};
const roles=[['planner','計画'],['instructor','実装指示'],['worker','実装'],['reviewer','レビュー']];

async function request(route,{body,signal}={}){
  const response=await fetch('/api/'+route,{cache:'no-store',credentials:'same-origin',redirect:'error',signal,...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  let value=null;try{value=await response.json();}catch{/* The normal error below is sufficient. */}
  if(!response.ok)throw Object.assign(Error(typeof value?.error==='string'?value.error:'操作を完了できませんでした。'),{status:response.status});
  return value;
}
const array=x=>Array.isArray(x)?x:[];
const availableFor=(connections,classification)=>connections.filter(connection=>array(connection.classifications).includes(classification));
const stageInput=(stages,index)=>['依頼本文',...stages.slice(0,index).map(s=>(roles.find(([key])=>key===s.role)?.[1]??s.role)+'の出力')].join('・');
const roleLabel=role=>roles.find(([key])=>key===role)?.[1]??role??'役割未記録';
export function ParallelSettings({refresh,legacyBusy,normalPermissionsReady}){
  const [status,setStatus]=useState(null),[draft,setDraft]=useState(null),[saving,setSaving]=useState(false);
  const [message,setMessage]=useState(''),[readError,setReadError]=useState(null),[reload,setReload]=useState(0),[refreshNotice,setRefreshNotice]=useState('');
  const statusRef=useRef(null),draftRef=useRef(draft);
  useEffect(()=>{draftRef.current=draft;},[draft]);
  useEffect(()=>{
    const controller=new AbortController();
    request('orchestration/parallel',{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){
        const previous=statusRef.current;
        statusRef.current=value;
        if(previous&&draftRef.current!==null&&draftRef.current!==value.limit&&previous.limit!==value.limit)setRefreshNotice(`保存済みの同時実行数が ${previous.limit} から ${value.limit} に更新されました。下書き ${draftRef.current} は変更していません。`);
        setStatus(value);setReadError(null);
      }
    }).catch(error=>{if(!controller.signal.aborted)setReadError(error);});
    return ()=>controller.abort();
  },[refresh,reload]);
  async function save(event){
    event.preventDefault();
    if(saving||readError||draft===null||draft===status.limit||draft<status.used)return;
    setSaving(true);
    try{
      const value=await request('orchestration/parallel',{body:{limit:draft}});
      statusRef.current=value;draftRef.current=null;setStatus(value);setDraft(null);setRefreshNotice('');setMessage('同時実行数を保存しました。');
    }catch(error){setMessage(error.message);}
    finally{setSaving(false);setReload(n=>n+1);}
  }
  const dirty=draft!==null&&draft!==status?.limit;
  const saveReason=saving?'保存中です。':draft===null?'保存済みの設定を変更すると、ここで保存できます。':draft===status?.limit?'下書きは現在の保存済み設定と同じです。':draft<status?.used?`現在 ${status.used} 枠を使用中のため、それ未満にはできません。`:'';
  const readMessage=readError?.status===503&&readError.message==='プロジェクト登録用DBを管理者が初期化してください。'?'プロジェクト登録用の保存領域は、まだ初期化されていません。管理者が初期化してから再取得してください。':
    [401,403].includes(readError?.status)?'この設定を表示する権限を確認できません。LORD への接続または所有者の認証を確認してください。':
    readError instanceof TypeError||[502,503,504].includes(readError?.status)?'設定サーバーに接続できません。ローカルサーバーの状態を確認してから再取得してください。':'実行枠を読み込めませんでした。再取得してください。';
  return <section className="panel"><h2>プロジェクトの並列実行</h2>
    {readError&&!status?<p role="alert">{readMessage} <button onClick={()=>setReload(n=>n+1)}>再取得</button></p>:
      !status?<p role="status">読み込み中…</p>:<form onSubmit={save}>
        <p>{status.limit}枠中、実行中 {status.active} · 確認待ち {status.held} · 空き {legacyBusy?0:status.available}</p>
        {readError&&<p className="notice" role="status">{readMessage} 前回取得した枠数を表示しています。 <button type="button" disabled={saving} onClick={()=>setReload(n=>n+1)}>再取得</button></p>}
        {legacyBusy&&<p>従来の実行が枠を使用中です。解放後にプロジェクトを開始できます。</p>}
        {normalPermissionsReady===false&&<p className="muted">この環境では同時実行数の上限を保存できます。並列実行の許可は未設定のため、現在の実行は1件ずつです。</p>}
        <p className="muted">保存済み：{status.limit} 枠 ／ {draft===null?'下書き：なし':dirty?`下書き：${draft} 枠（未保存）`:`下書き：${draft} 枠（保存済みと同じ）`}</p>
        {refreshNotice&&<p className="notice" role="status">{refreshNotice}</p>}
        <label>最大同時実行数 <select disabled={saving} value={draft??status.limit} onChange={e=>{const next=Number(e.target.value),value=next===status.limit?null:next;draftRef.current=value;setDraft(value);setRefreshNotice('');setMessage('');}}>
          {Array.from({length:10},(_,i)=>i+1).map(n=><option key={n} value={n} disabled={n<status.used}>{n}</option>)}
        </select></label>{' '}
        <div className="review-actions">
        <button className="primary" disabled={saving||!!readError||!dirty||draft<status.used}>{saving?'保存中…':'同時実行数を保存'}</button>{' '}
        <button type="button" disabled={saving||draft===null} onClick={()=>{draftRef.current=null;setDraft(null);setRefreshNotice('');setMessage('下書きを保存済みの設定に戻しました。');}}>保存済みに戻す</button>
        <button type="button" disabled={saving} onClick={()=>setReload(n=>n+1)}>枠数を再確認</button></div>
        {saveReason&&<p className="muted" role="status">{saveReason}</p>}
        <p className="muted">1〜10枠から選べます。並列実行には、実行許可と重複しない作業フォルダが必要です。使用中の枠数より少なくすることはできません。</p>
      </form>}{message&&<p role="status">{message}</p>}
  </section>;
}
const fileActionNames={move:'移動',rename:'改名',trash:'削除（退避・復元可）',delete:'完全削除（復元不可）'};
function FileActionChoices({role,label,value,onChange}){
  return <fieldset><legend>{label}担当の整理操作</legend>{Object.entries(fileActionNames).map(([key,name])=>
    <label className="check" key={key}><input type="checkbox" checked={value.includes(key)} onChange={e=>onChange(role,e.target.checked?[...value,key]:value.filter(x=>x!==key))}/>{name}</label>)}</fieldset>;
}
function cargoSize(item){
  return Number.isSafeInteger(item.bytes)?`（${item.entries}項目・${(item.bytes/1e9).toFixed(2)} GB）`:'';
}
function CleanupPathCheck({check,atRun=false}){
  if(!check||typeof check!=='object')return null;
  const paths=[...new Set(array(check.paths).filter(path=>typeof path==='string'&&path))];
  const excluded=Number.isSafeInteger(check.excludedCount)&&check.excludedCount>0?check.excludedCount:0;
  const protectedCount=Number.isSafeInteger(check.protectedCount)&&check.protectedCount>0?check.protectedCount:0;
  const cacheNote=excluded>0&&<p className="muted">未追跡の生成キャッシュ {excluded} 件を照合から除外しました。ファイルは削除しません。</p>;
  if(check.status==='ok')return <div role="status"><p>現在の Git の変更に、整理を妨げる保護対象はありません。</p>{cacheNote}</div>;
  if(check.status==='unavailable')return <p role="status">現在の Git の状態を確認できません。管理PCで登録先が Git リポジトリのルートか確認してください。</p>;
  if(check.status!=='blocked')return null;
  const timing=atRun?(check.phase==='after'?'整理後':'整理前'):'現在のフォルダ';
  return <div className="notice" role="status"><p><strong>{timing}の保護対象{protectedCount>0&&` ${protectedCount} 件`}</strong></p>
    {paths.length>0&&<ul>{paths.map(path=><li key={path}><code style={{overflowWrap:'anywhere'}}>{path}</code></li>)}</ul>}
    {protectedCount>paths.length&&<p>保護されたパスは一部のみ表示しています。</p>}
    {cacheNote}
    <p>管理PCで該当する変更を確認してください。生成物だけなら、必要に応じて Git の除外設定を見直してください。</p>
    <p>整理を依頼しない場合は、新しい依頼で「この依頼で整理状況・Git状態を確認」をオフにしてください。</p>
  </div>;
}
function CleanupChoices({projectId,value,onChange,canDelete,canEdit}){
  const [options,setOptions]=useState(null),[error,setError]=useState('');
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    setOptions(null);setError('');
    if(!value)return;
    const controller=new AbortController();
    request('orchestration/projects/'+encodeURIComponent(projectId)+'/cleanup-options',{signal:controller.signal})
      .then(v=>{if(!controller.signal.aborted){setOptions(v);setError('');}})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[projectId,!!value,revision]);
  function toggle(key,id){
    onChange({...value,[key]:value[key].includes(id)?value[key].filter(x=>x!==id):[...value[key],id]});
  }
  return <fieldset><legend>整理の確認と追加対象</legend>
    <label className="check"><input type="checkbox" checked={!!value} onChange={e=>onChange(e.target.checked?{receipts:[],cargoTargets:[]}:null)}/>この依頼で整理状況・Git状態を確認</label>
    {value&&<><p>整理前のファイル別の状態を記録し、独立レビューで操作対象とそれ以外の変更を照合します。完全削除する対象は依頼ごとに選びます。</p>
      {!canDelete&&<p>削除する場合は、実装担当に「完全削除」を許可してください。</p>}
      {error?<p role="status">{error}</p>:!options?<p role="status">対象を確認中…</p>:<>
        <CleanupPathCheck check={options.pathCheck}/>
        <label className="check"><input type="checkbox" checked={value.ignoreTemp===true} disabled={!canEdit||!options.ignoreTemp?.eligible} onChange={e=>onChange({...value,ignoreTemp:e.target.checked})}/>ルートの .gitignore に /temp/ を追記する{options.ignoreTemp?.alreadyIgnored?'（除外済み）':''}</label>
        <strong>退避済みの項目</strong>{array(options.receipts).length===0&&<p>対象なし</p>}
        {array(options.receipts).map(item=><label key={item.restoreRef} className="check"><input type="checkbox" disabled={!canDelete} checked={value.receipts.includes(item.restoreRef)} onChange={()=>toggle('receipts',item.restoreRef)}/>{item.path}（記録 {item.restoreRef.slice(-8)}）</label>)}
        <strong>Cargoの生成物</strong>{array(options.cargoTargets).map(item=><label key={item.path} className="check"><input type="checkbox" disabled={!canDelete||!item.eligible} checked={value.cargoTargets.includes(item.path)} onChange={()=>toggle('cargoTargets',item.path)}/>{item.path}{cargoSize(item)}{!item.eligible&&'（'+(item.reason||'選択できません')+'）'}</label>)}
      </>}
      {(options||error)&&<button type="button" onClick={()=>setRevision(n=>n+1)}>整理対象を再確認</button>}
    </>}
  </fieldset>;
}

function HeldCleanupPathCheck({projectId,check}){
  const [current,setCurrent]=useState(null),[pending,setPending]=useState(false),[error,setError]=useState('');
  const blocked=check?.status==='blocked';
  const legacy=check?.phase==='before'&&check?.status==='legacy';
  if(!blocked&&!legacy)return null;
  async function reread(){
    if(pending)return;
    setPending(true);setCurrent(null);setError('');
    try{
      const value=await request('orchestration/projects/'+encodeURIComponent(projectId)+'/cleanup-options');
      setCurrent(value?.pathCheck??{status:'unavailable'});
    }catch(cause){setError(cause.message);}
    finally{setPending(false);}
  }
  return <section className="notice" aria-label="整理停止の確認"><h3>整理が保留になった理由</h3>
    {legacy?<p>整理前の確認で保護対象が見つかりました。当時のパス名は記録されていません。</p>:<CleanupPathCheck check={check} atRun/>}
    <p>現在の登録先を読み取り専用で確認できます。依頼の再送には、新しい承認が必要です。</p>
    <button type="button" disabled={pending} onClick={()=>void reread()}>{pending?'現在のフォルダを確認中…':'現在のフォルダを確認'}</button>
    {error&&<p role="status">{error}</p>}{current&&<CleanupPathCheck check={current}/>}</section>;
}

function cleanupFileState(value){
  const labels={clean:'変更なし',absent:'未作成',untracked:'未追跡','no-longer-listed':'変更一覧から消失'};
  if(labels[value])return labels[value];
  const codes={M:'変更',A:'追加',D:'削除',T:'種別変更',R:'改名',C:'コピー',U:'競合'};
  if(typeof value!=='string'||value.length!==2)return '未確認';
  return [[value[0],'ステージ済み'],[value[1],'作業中']].filter(([code])=>code!==' ').map(([code,label])=>label+'の'+(codes[code]??code)).join('・');
}
function cleanupFileChange(item){
  return item.before===item.after
    ? cleanupFileState(item.after)+'（内容または索引の照合値が変化）'
    : cleanupFileState(item.before)+' → '+cleanupFileState(item.after);
}
function CleanupComparison({record}){
  if(!record)return null;
  const result=record.comparison??record;
  if(!result?.complete){
    const reason=result?.reason??record.reason;
    const detail={
      'head-changed':'作業中にGitの基準コミットが変わりました。',
      'protected-path':'整理後に保護されたパスが見つかりました。',
      'comparison-limit':'変更が多く、すべての差分を表示できません。',
      'baseline-missing':'開始時点のファイル別記録がありません。'
    }[reason]??'開始時点またはレビュー時点の状態を最後まで確認できませんでした。';
    return <p role="status">整理前後の照合は未確認です。{detail}</p>;
  }
  const changed=array(result.targets),unexpected=array(result.unexpected);
  const preserved=result.preservedCount??array(result.preserved).length;
  const targetCount=result.targetCount??result.targetsCount??changed.length;
  const unexpectedCount=result.unexpectedCount??unexpected.length;
  return <details><summary>整理前後の照合：操作対象の変化 {targetCount} 件、対象外の変化 {unexpectedCount} 件</summary>
    <p>整理前から変更があり、同じ状態を確認できたファイル：{preserved} 件</p>
    {(targetCount>changed.length||unexpectedCount>unexpected.length)&&<p>件数は全件、以下の一覧は一部を表示しています。</p>}
    {record.observedPathCount>0&&<details><summary>操作記録の対象（{record.observedPathCount} 件）</summary><ul>{array(record.observedPaths).map(path=><li key={path}><code>{path}</code></li>)}</ul>{record.observedPathCount>array(record.observedPaths).length&&<p>先頭 {array(record.observedPaths).length} 件を表示しています。</p>}</details>}
    {changed.length>0&&<><strong>操作対象で変わったファイル</strong><ul>{changed.map(item=><li key={item.path}><code>{item.path}</code> — {cleanupFileChange(item)}</li>)}</ul></>}
    {unexpected.length>0&&<><strong>操作記録にない変更</strong><ul>{unexpected.map(item=><li key={item.path}><code>{item.path}</code> — {cleanupFileChange(item)}</li>)}</ul></>}
  </details>;
}

function boundedStageAccess(stageRoles,access,saved,plannerCanEdit=false){
  return Object.fromEntries(stageRoles.map(role=>{
    let value=saved?.[role]??'none';
    if(access==='none')value='none';
    else if(value==='edit'&&(access==='read'||!writableProjectRole(role,plannerCanEdit)))value='read';
    return [role,value];
  }));
}
function StagePermission({stage,stages,index,run}){
  const permission=stage.permission;
  const shares=Array.isArray(permission?.shares)?permission.shares:null;
  const operations=run.qualification
    ? (stage.role==='worker'?['固定内容の新規作成1回']:stage.role==='reviewer'?['固定内容の照合読み取り1回']:[])
    : Array.isArray(permission?.operations)?permission.operations:null;
  const expiry=run.executionWindowMs?(run.state==='draft'?'承認後最長24時間':run.state==='running'&&run.executionExpiresAt?new Date(run.executionExpiresAt).toLocaleString('ja-JP'):'失効済み'):Number.isSafeInteger(permission?.expires)&&permission.expires>0?new Date(permission.expires).toLocaleString('ja-JP'):'記録なし';
  return <dl className="stage-permission">
    <div><dt>対象</dt><dd>{run.qualification&&operations?.length?run.qualification.file:permission?.target|| (run.folder?`${run.folder.root}/${run.folder.path}`:'記録なし')}</dd></div>
    <div><dt>フォルダ操作</dt><dd>{operations?operations.length?operations.join('、'):'なし':(run.folderAccess==='edit'&&stage.role==='worker'?'作成・更新（従来設定）':run.folder?'読み取り（従来設定）':'記録なし')}</dd></div>
    <div><dt>送信する内容</dt><dd>{shares?shares.length?shares.join('、'):'なし':stageInput(stages,index)+'（従来記録）'}</dd></div>
    <div><dt>送信先</dt><dd>{permission?.recipient||stage.destination||'記録なし'}</dd></div>
    <div><dt>役割・期限</dt><dd>{roleLabel(stage.role)} ／ {expiry}</dd></div>
  </dl>;
}
const presetRoles={planner:'codex',instructor:'codex',worker:'devin',reviewer:'codex'};
const presetModels={planner:'gpt-6.2-sol',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'};
const opusPresetRoles={planner:'claude',instructor:'codex',worker:'devin',reviewer:'codex'};
const opusPresetModels={planner:'opus',instructor:'gpt-6.2-sol',worker:'swe-2-medium',reviewer:'gpt-6.2-sol'};
const canApplyExecutionPreset=(connections,classification,allowed,roles=presetRoles)=>[...new Set(Object.values(roles))].every(id=>{
  const connection=connections.find(c=>c.id===id);
  const requiredModel=id==='claude'?'opus':id==='codex'?'gpt-6.2-sol':'swe-2-medium';
  return !!connection&&connection.available===true&&array(connection.classifications).includes(classification)&&allowed.includes(id)&&modelsFor(connection).includes(requiredModel);
});
const normalRouteReady=(project,connections)=>{
  const stageRoles=roles.map(([role])=>role).filter(role=>Object.hasOwn(project?.roles??{},role));
  return ['planner','worker','reviewer'].every(role=>stageRoles.includes(role))&&stageRoles.every(role=>{
    const connection=connections.find(c=>c.id===project.roles[role]);
    const model=project.roleModels?.[role]??defaultModel(connection);
    return !!connection&&array(project.allowed).includes(project.roles[role])&&array(connection.classifications).includes(project.classification)&&
      (model===null||modelsFor(connection).includes(model));
  });
};
const normalWorkspaceDescription=roles=>Object.values(roles??{}).includes('devin')
  ?'Devin を使う工程には専用の空の作業フォルダを登録します。'
  :'各工程には LORD が作成する一時作業フォルダを使います。';
const modelsFor=connection=>array(connection?.models).filter(model=>typeof model==='string'&&model.trim());
const defaultModel=connection=>connection?.defaultModel??null;
const modelLabel=(connection,model)=>{const label=connection?.modelCatalog?.labels?.[model];return label&&label!==model?`${label} (${model})`:model;};
const catalogShape=value=>({goalLimits:value?.goalLimits,parallel:value?.parallel,prepared:value?.prepared,normalPermissionsReady:value?.normalPermissionsReady===true,connections:array(value?.connections),projects:array(value?.projects)});

function ModelInventory({connection:c}){
  const [query,setQuery]=useState(''),[view,setView]=useState('active'),[offset,setOffset]=useState(0);
  const catalog=c.modelCatalog;
  const lists={active:modelsFor(c),added:catalog.added,removed:catalog.removed,updated:catalog.updated};
  if(catalog.source==='configured')lists.observed=catalog.observed;
  const labels={active:'選択候補',observed:'CLI の取得結果',added:'追加',removed:'一覧から外れた候補',updated:'表示名変更'};
  const size=30,needle=query.trim().toLowerCase();
  const display=id=>view==='updated'?`${catalog.previousLabels[id]} → ${modelLabel(c,id)}`:modelLabel(c,id);
  const matches=(lists[view]??lists.active).filter(id=>display(id).toLowerCase().includes(needle));
  const start=Math.min(offset,Math.max(0,Math.floor((matches.length-1)/size)*size));
  return <details className="model-inventory"><summary>候補 {lists.active.length}件
    {catalog.fetchedAt&&<> · 追加 {lists.added.length} ／ 削除 {lists.removed.length} ／ 変更 {lists.updated.length}</>}</summary>
    {catalog.source==='configured'&&<p>管理者の候補リストを使用中です。CLI から取得しても選択候補は変わりません。</p>}
    <div className="model-picker">
      <label>表示する一覧<select value={view} onChange={event=>{setView(event.target.value);setOffset(0);}}>
        {Object.keys(lists).map(key=><option key={key} value={key}>{labels[key]}（{lists[key].length}）</option>)}
      </select></label>
      <label>モデルを検索<input type="search" value={query} onChange={event=>{setQuery(event.target.value);setOffset(0);}} placeholder="名前・モデル ID"/></label>
    </div>
    {matches.length?<ul>{matches.slice(start,start+size).map(id=><li key={id}>{display(id)}</li>)}</ul>:<p>該当するモデルはありません。</p>}
    {matches.length>size&&<div className="review-actions">
      <button type="button" disabled={!start} onClick={()=>setOffset(start-size)}>前へ</button>
      <span role="status">{start+1}–{Math.min(matches.length,start+size)} / {matches.length} 件</span>
      <button type="button" disabled={start+size>=matches.length} onClick={()=>setOffset(start+size)}>次へ</button>
    </div>}
  </details>;
}

function ModelCatalog({connections,onCatalog,busy}){
  const [pending,setPending]=useState(''),[message,setMessage]=useState('');
  const providers=connections.filter(c=>c.kind==='cli'&&c.modelCatalog);
  if(!providers.length)return null;
  async function refreshModels(id){
    if(pending||busy)return;
    setPending(id??'all');setMessage('');
    try{
      const value=await request('orchestration/models/refresh',{body:id?{id}:{}});
      if(!Array.isArray(value?.connections))throw Error('モデル一覧を確認できませんでした。');
      onCatalog(value);
      const results=value.connections.filter(c=>c.modelCatalog&&(!id||id===c.id));
      const failed=results.filter(c=>c.modelCatalog.error).map(c=>c.label);
      setMessage(`取得成功 ${results.length-failed.length} / ${results.length} 件`+(failed.length?'。取得できなかった接続先：'+failed.join('、'):'。'));
    }catch(error){setMessage(error?.status?error.message:'通信できませんでした。モデル一覧を再取得してください。');}
    finally{setPending('');}
  }
  const sources={bundled:'同梱一覧',configured:'管理者設定',cli:'CLI から取得',cache:'以前に取得した一覧'};
  const runtimeSource={desktop:'デスクトップ同梱版',standalone:'単体版',path:'PATH から検出',configured:'管理者がパスを指定'};
  const runtimeLabel=runtime=>runtime?.source&&runtimeSource[runtime.source]?`取得時の Codex CLI${runtime.version?' '+runtime.version:''}（${runtimeSource[runtime.source]}${runtime.version?'':'・バージョン不明'}）`:null;
  const errors={unavailable:'CLI または専用プロファイルの準備が必要です',unsupported:'この版は一覧取得に対応していません',failed:'取得できません。接続状態を確認してください',timeout:'取得が時間切れになりました',invalid:'一覧の形式を確認できません',busy:'使用中です。終了後に再試行してください'};
  const changes=providers.reduce((n,c)=>n+c.modelCatalog.added.length+c.modelCatalog.removed.length+c.modelCatalog.updated.length,0);
  return <details className="model-catalog"><summary>CLI モデル一覧・更新{changes>0&&`（前回との差分 ${changes}件）`}</summary>
    <p className="muted">更新時だけ専用の CLI に問い合わせます。初回は同梱または管理者設定の候補と比較します。担当モデルや送信許可は変わりません。</p>
    <button type="button" disabled={!!pending||busy} onClick={()=>refreshModels()}>{pending==='all'?'更新中…':'すべての CLI を更新'}</button>
    {message&&<p role="status">{message}</p>}
    <div className="model-catalog-rows">{providers.map(c=>{
      const info=c.modelCatalog,description=runtimeLabel(info.runtime);
      return <article key={c.id}>
        <div><strong>{c.label}</strong> · {sources[info.source]}
          <small>{info.fetchedAt?'取得：'+new Date(info.fetchedAt).toLocaleString('ja-JP'):'未取得'}</small>
          {description&&<small>{description}</small>}
          {info.error&&<small className="catalog-warning">{new Date(info.checkedAt).toLocaleTimeString('ja-JP')} · {errors[info.error]}</small>}
          {info.cached===false&&<small>候補を保存できません。再起動後に再取得してください。</small>}
        </div>
        <button type="button" disabled={!!pending||busy} onClick={()=>refreshModels(c.id)}>{pending===c.id?'更新中…':c.label+' を更新'}</button>
        <ModelInventory connection={c}/>
      </article>;
    })}</div>
  </details>;
}

function ConnectionPolicy({connection,onSaved,busy}){
  const group=useRef(null);
  const [edit,setEdit]=useState(null),[pending,setPending]=useState(false),[message,setMessage]=useState('');
  const current=array(connection.classifications),selected=edit?.next??current;
  const stale=edit&&JSON.stringify(edit.previous)!==JSON.stringify(current);
  const changed=Object.keys(classifications).filter(key=>selected.includes(key)!==current.includes(key));
  const toggle=(key,checked)=>{
    setMessage('');
    const next=checked?[...selected,key]:selected.filter(x=>x!==key);
    setEdit(next.length===current.length&&next.every(id=>current.includes(id))?null:{previous:edit?.previous??current,next});
  };
  async function save(){
    if(!edit||!changed.length||stale||pending||busy)return;
    setPending(true);setMessage('');
    try{
      await request('orchestration/connections',{body:{id:connection.id,classifications:selected,previous:edit.previous}});
      onSaved(connection.id,selected);setEdit(null);setMessage('送信許可を保存しました。');
    }catch(cause){setMessage(cause.message);}
    finally{
      setPending(false);
      if(document.activeElement===document.body)group.current?.focus();
    }
  }
  return <fieldset className="connection-policy" disabled={busy||pending}>
    <legend tabIndex={-1} ref={group}>{connection.label}</legend>
    <p className="muted">{connection.kind} ／ {connection.destination} ／ {connection.billing}</p>
    {connection.available!==true&&<p className="notice">接続準備が必要です。区分と担当は先に登録できます。{['codex','claude','devin','agy','qoder'].includes(connection.id)&&<> 管理PCで <code>node scripts/setup-project-cli.mjs {connection.id}</code> を実行してください。</>}</p>}
    {Object.entries(classifications).map(([key,label])=><label className="check" key={key}>
      <input type="checkbox" checked={selected.includes(key)} onChange={event=>toggle(key,event.target.checked)}/>{label}
    </label>)}
    {stale?<p className="notice" role="status">別の画面で許可が変更されました。保存済みの状態に戻して選び直してください。</p>:
      changed.length>0&&<p role="status">未保存：{changed.map(key=>classifications[key]+(selected.includes(key)?' を許可':' の許可を解除')).join('、')}</p>}
    {(stale||changed.length>0)&&<div className="review-actions">
      <button type="button" disabled={!!stale} onClick={save}>{pending?'保存中…':'送信許可を保存'}</button>
      <button type="button" onClick={()=>{setEdit(null);setMessage('');group.current?.focus();}}>保存済みに戻す</button>
    </div>}
    {message&&<p role="status">{message}</p>}
  </fieldset>;
}

function ConnectionSettings({connections,onSaved,busy}){
  return <section className="panel"><h2>接続先の公開区分</h2>
    <p>送信許可は同じ公開区分の全プロジェクトに適用されます。接続先ごとに変更内容を確認して保存してください。パスワード・APIキーは入力しません。</p>
    {!connections.length?<p>接続先が登録されていません。設定担当者が接続先を用意してから再取得してください。</p>:
      connections.map(connection=><ConnectionPolicy key={connection.id} {...{connection,onSaved,busy}}/>)}
  </section>;
}

export function ProjectControls({refresh,reload,legacyBusy}){
  const [catalog,setCatalog]=useState(null),[checking,setChecking]=useState(false),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();
    setChecking(true);
    request('orchestration',{signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(value?.connections)||typeof value.prepared!=='boolean')throw Error();
      setCatalog({...value,at:Date.now()});setError('');
    }).catch(()=>{
      if(!controller.signal.aborted){setError('接続先の状態を取得できませんでした。');setCatalog(null);}
    }).finally(()=>{if(!controller.signal.aborted)setChecking(false);});
    return ()=>controller.abort();
  },[refresh]);
  const connections=catalog?.connections??[];
  const configured=connections.filter(c=>c.available);
  function saved(id,classes){
    setCatalog(value=>value&&{...value,connections:value.connections.map(c=>c.id===id?{...c,classifications:classes}:c)});
    reload();
  }
  return <>
    <section className="panel project-settings">
      <h2>プロジェクトの実行先</h2>
      <p role="status">{checking?'接続先を確認中…':error||catalog&&<>設定を検出した接続先 {configured.length} / {connections.length} 件 · {new Date(catalog.at).toLocaleTimeString('ja-JP')} 確認</>}</p>
      {catalog&&<ul className="provider-summary">{connections.map(c=><li key={c.id}><strong>{c.label}</strong>
        <span>{c.available?'設定あり':'接続準備が必要'}</span>
        <small>{array(c.classifications).map(key=>classifications[key]).join('、')||'送信許可なし'}</small>
      </li>)}</ul>}
      <p className="muted">ここで確認するのは接続先の設定です。ログインや利用枠の確認、AIへの送信は行いません。</p>
      {catalog&&<ModelCatalog connections={connections} busy={checking} onCatalog={value=>{setCatalog({...value,at:Date.now()});reload();}}/>}
      <div className="review-actions"><button type="button" disabled={checking} onClick={reload}>接続先を再確認</button>
        {catalog?.prepared&&<a className="button primary" href="#projects">{catalog.projects?.length?'プロジェクトを開く':'プロジェクトを登録する'}</a>}
      </div>
      {catalog?.prepared&&<details className="provider-permissions"><summary>送信許可を設定する</summary>
        <ConnectionSettings connections={connections} onSaved={saved} busy={checking}/>
      </details>}
    </section>
    <ParallelSettings refresh={refresh} legacyBusy={legacyBusy} normalPermissionsReady={catalog?.normalPermissionsReady}/>
  </>;
}

function ModelPicker({label,connection,value,onChange}){
  const [filter,setFilter]=useState('');
  const options=modelsFor(connection),needle=filter.trim().toLowerCase();
  const matches=options.filter(model=>modelLabel(connection,model).toLowerCase().includes(needle));
  const candidates=(needle?matches:options).filter(model=>model!==connection?.defaultModel);
  const shown=[...new Set([...candidates.slice(0,80),value])].filter(model=>model!==connection?.defaultModel&&options.includes(model));
  const missingDefault=!!connection?.defaultModel&&!options.includes(connection.defaultModel);
  const missing=value!=null&&!options.includes(value);
  if(!options.length&&!missing)return <p>{label}：接続先の既定</p>;
  return <div className="model-picker">
    <label>{label}を絞り込む<input type="search" value={filter} onChange={e=>setFilter(e.target.value)} placeholder="モデル名で検索"/></label>
    <label>{label}<select value={value===connection?.defaultModel?'':value??''} onChange={e=>onChange(e.target.value||null)}>
      <option value="" disabled={missingDefault}>{connection?.defaultModel?'既定（'+connection.defaultModel+'）':'接続先の既定'}{missingDefault?' · 現在は選択不可':''}</option>
      {missing&&value!==connection?.defaultModel&&<option value={value} disabled>{modelLabel(connection,value)}（現在は選択不可）</option>}
      {shown.map(model=><option key={model} value={model}>{modelLabel(connection,model)}</option>)}
    </select></label>
    <small role="status">{needle?`${matches.length} 件一致`: `${options.length} 件`}。{candidates.length>80?'先頭 80 件を表示しています。絞り込んでください。 ':''}選択は保持されています。</small>
  </div>;
}

function ProjectFolderPicker({mode,setMode,folder,setFolder,trusted,setTrusted}){
  const [path,setPath]=useState(''),[name,setName]=useState(''),[listing,setListing]=useState(null),[error,setError]=useState(''),[retry,R]=useState(0);
  const [childPath,setChildPath]=useState('');
  const locationLabel=useRef(null),focusLocation=useRef(false);
  useEffect(()=>{
    if(!listing||!focusLocation.current)return;
    focusLocation.current=false;
    if(document.activeElement===document.body)locationLabel.current?.focus();
  },[listing]);
  const invalidName=!!name&&(/[<>:\x22|?*\\/]/.test(name)||name.startsWith('.')||/[ .]$/.test(name));
  useEffect(()=>{
    if(!mode)return;
    const ctrl=new AbortController();
    setListing(null);setError('');
    request('orchestration/folders?path='+encodeURIComponent(path),{signal:ctrl.signal}).then(data=>{
      if(!ctrl.signal.aborted)setListing(data);
    },()=>{if(!ctrl.signal.aborted)setError('管理PCのフォルダを開けません。保存先の設定を確認してください。');});
    return ()=>ctrl.abort();
  },[mode,path,retry]);
  function changeMode(value){setChildPath('');focusLocation.current=false;setMode(value);setFolder(null);setTrusted(false);setName('');setPath('');}
  function navigate(value){focusLocation.current=true;setChildPath('');setPath(value);setFolder(null);setTrusted(false);setListing(null);}
  return <fieldset><legend>管理PCのプロジェクトフォルダ</legend>
    <label>登録方法<select value={mode} onChange={e=>changeMode(e.target.value)}>
      <option value="">フォルダを指定しない</option><option value="existing">既存のフォルダを使う</option><option value="new">新しいフォルダを作る</option>
    </select></label>
    {mode&&<>{error?<p role="status">{error} <button type="button" onClick={()=>R(n=>n+1)}>再取得</button></p>:!listing?<p role="status">フォルダを読み込み中…</p>:<>
      <p ref={locationLabel} tabIndex={-1}>現在の場所：<code>{[listing.rootLabel.replaceAll('\\','/'),path].filter(Boolean).join('/')}</code></p>
      {path&&<button type="button" onClick={()=>navigate(path.split('/').slice(0,-1).join('/'))}>上の階層へ</button>}
      {listing.folders.length>0&&<><label>下の階層を開く<select value={childPath} onChange={e=>setChildPath(e.target.value)}>
        <option value="" disabled>フォルダを選択</option>{listing.folders.map(f=><option key={f.path} value={f.path}>{f.name}</option>)}
      </select></label> <button type="button" disabled={!childPath} onClick={()=>navigate(childPath)}>開く</button></>}
      {mode==='new'&&<label>新しいフォルダ名<input value={name} onChange={e=>{setName(e.target.value);setFolder(null);}} placeholder="例：集計ツール"/></label>}
      {mode==='new'&&invalidName&&<p role="status">フォルダ名には区切り文字や予約記号を使えません。先頭のドットや末尾の空白・ドットも外してください。</p>}
      {!folder&&<button type="button" disabled={mode==='new'?(!name.trim()||invalidName):!path} onClick={()=>{setTrusted(false);setFolder({mode,path:mode==='new'?[path,name.trim()].filter(Boolean).join('/'):path});}}>{mode==='new'?'作成先を選択':'このフォルダを使う'}</button>}
      {folder&&<><p role="status">{mode==='new'?'登録時に作成：':'選択済み：'}<strong>{folder.path}</strong> <button type="button" onClick={()=>{setFolder(null);setTrusted(false);}}>選び直す</button></p><label className="check"><input type="checkbox" checked={trusted} onChange={e=>setTrusted(e.target.checked)}/>このフォルダを信頼する</label><p className="muted">信頼すると、依頼ごとにこのフォルダの読み取り・書き込みを許可できます。</p></>}
    </>}</>}
  </fieldset>;
}

function ProjectForm({connections,normalPermissionsReady,onCreated,onPolicyChange,onReconcile,busy}){
  const [name,setName]=useState(''),[classification,setClassification]=useState('');
  const [provider,setProvider]=useState(''),[custom,setCustom]=useState(false),[twoStage,setTwoStage]=useState(false),[overrides,setOverrides]=useState({}),[commonModel,setCommonModel]=useState(null),[modelOverrides,setModelOverrides]=useState({});
  const [showAll,setShowAll]=useState(false),[saving,setSaving]=useState(false),[error,setError]=useState('');
  const [folderMode,setFolderMode]=useState(''),[folder,setFolder]=useState(null),[folderTrusted,setFolderTrusted]=useState(false);
  const [enableNormal,setEnableNormal]=useState(false),[registered,setRegistered]=useState(null),[registrationUncertain,setRegistrationUncertain]=useState(false);
  const permitted=availableFor(connections,classification);
  const activeRoles=twoStage?roles:roles.filter(([role])=>role!=='instructor');
  const selected=Object.fromEntries(activeRoles.map(([role])=>[role,custom&&overrides[role]||provider]));
  const roleModels=Object.fromEntries(activeRoles.map(([role])=>{const connection=connections.find(c=>c.id===selected[role]),chosen=custom&&Object.hasOwn(modelOverrides,role)?modelOverrides[role]:(selected[role]===provider?commonModel:undefined);return [role,chosen===undefined||chosen===null?defaultModel(connection):chosen];}));
  const allowed=[...new Set(Object.values(selected))];
  const presetEligible=canApplyExecutionPreset(connections,classification,permitted.map(c=>c.id));
  const opusPresetEligible=canApplyExecutionPreset(connections,classification,permitted.map(c=>c.id),opusPresetRoles);
  const recommended=opusPresetEligible?{roles:opusPresetRoles,models:opusPresetModels,label:'Opusで計画、Codexで指示・レビュー、Devinで実装'}:presetEligible?{roles:presetRoles,models:presetModels,label:'Codexで計画・指示・レビュー、Devinで実装'}:null;
  const routeReady=normalRouteReady({roles:selected,roleModels,allowed,classification},connections);
  const missing=[!name.trim()&&'プロジェクト名を入力',folderMode&&!folder&&'対象フォルダを確定',!classification&&'公開区分を選択',classification&&!provider&&'使用する接続先を選択',provider&&allowed.some(id=>!permitted.some(c=>c.id===id))&&'各担当の接続先の送信許可を確認',provider&&activeRoles.some(([role])=>roleModels[role]&&!modelsFor(connections.find(c=>c.id===selected[role])).includes(roleModels[role]))&&'更新後に選択できなくなったモデルを選び直す',enableNormal&&!normalPermissionsReady&&'通常実行の準備状況を確認'].filter(Boolean);
  const unconfigured=permitted.filter(c=>allowed.includes(c.id)&&!c.available).map(c=>c.label);
  const valid=!missing.length;
  const choices=connections.filter(c=>showAll||c.available||permitted.includes(c)||allowed.includes(c.id));
  function applyPreset(value){
    setProvider(value.roles.planner);setOverrides(value.roles);setModelOverrides(value.models);setCommonModel(value.models.planner);setCustom(true);setTwoStage(true);
  }
  function chooseClass(value){
    setClassification(value);setError('');setRegistered(null);setRegistrationUncertain(false);
    setProvider('');setOverrides({});setCommonModel(null);setModelOverrides({});setCustom(false);setTwoStage(false);
  }
  async function permit(connection){
    setSaving(true);setError('');
    try{
      const previous=array(connection.classifications);
      await request('orchestration/connections',{body:{id:connection.id,previous,classifications:[...previous,classification]}});
      onPolicyChange(connection.id,[...previous,classification]);
      setProvider(connection.id);setOverrides({});setCommonModel(defaultModel(connection));setModelOverrides({});
    }catch(e){setError(e.message);}finally{setSaving(false);}
  }
  async function create(event){
    event.preventDefault();if(!valid||saving||busy||registered||registrationUncertain)return;
    setSaving(true);setError('');
    try{
      const result=await request('orchestration/projects',{body:{name:name.trim(),classification,allowed,roles:selected,roleModels,...(folder?{folder:{...folder,trusted:folderTrusted}}:{})}});
      if(!result?.id)throw Error('登録結果を読み取れませんでした。');
      if(!enableNormal){onCreated(result);return;}
      try{
        const updated=await request(`orchestration/projects/${encodeURIComponent(result.id)}/normal-permission`,{body:{enabled:true,previous:null,expectedPermissionGeneration:result.permissionGeneration??0}});
        onCreated(updated);
      }catch(e){setRegistered(result);setError('プロジェクトは登録済みです。通常実行の状態を確認してください。'+e.message);}
    }catch(e){
      if(!Number.isInteger(e.status)||e.status>=500){setRegistrationUncertain(true);setError('登録結果を確認できません。重複登録を防ぐため、再送は止めています。プロジェクト一覧を再取得してください。');}
      else setError(e.message);
    }finally{setSaving(false);}
  }
  async function retryEnable(){
    if(!registered||saving)return;
    setSaving(true);setError('');
    try{
      const catalog=await request('orchestration');
      const current=catalog.projects.find(p=>p.id===registered.id);
      if(!current)throw Error('登録済みプロジェクトを確認できません。');
      if(current.normalPermissionId){onCreated(current);return;}
      if(registered.permissionGeneration!==current.permissionGeneration||assignmentChanged(registered.roles,registered.roleModels,current.roles,current.roleModels))throw Error('担当設定が変更されています。プロジェクトを開いて確認してください。');
      const updated=await request(`orchestration/projects/${encodeURIComponent(registered.id)}/normal-permission`,{body:{enabled:true,previous:null,expectedPermissionGeneration:current.permissionGeneration??0}});
      onCreated(updated);
    }
    catch(e){setError('プロジェクトは登録済みです。通常実行の状態を確認してください。'+e.message);}finally{setSaving(false);}
  }
  if(registered||registrationUncertain)return <section className="panel"><h2>{registered?'プロジェクトは登録済みです':'登録結果の確認'}</h2>
    <p role="status">{error}</p>
    {registered?<><button type="button" disabled={saving} onClick={retryEnable}>{saving?'確認中…':'通常実行をもう一度有効にする'}</button>{' '}<button type="button" disabled={saving} onClick={()=>onCreated(registered)}>登録済みプロジェクトを開く</button></>:
      <button type="button" onClick={onReconcile}>プロジェクト一覧を再取得</button>}
  </section>;
  return <form className="panel project-form" onSubmit={create}>
    <h2>新しいプロジェクト</h2>
    <fieldset disabled={busy||saving}>
      <label>プロジェクト名<input required maxLength={100} value={name} placeholder="例：社内の集計ツール" onChange={e=>setName(e.target.value)}/></label>
      <ProjectFolderPicker mode={folderMode} setMode={setFolderMode} folder={folder} setFolder={setFolder} trusted={folderTrusted} setTrusted={setFolderTrusted}/>
      <fieldset><legend>公開区分</legend><div className="project-classes">{Object.entries(classifications).map(([id,label])=><label className="check" key={id}><input type="radio" name="classification" checked={classification===id} onChange={()=>chooseClass(id)}/>{label}</label>)}</div></fieldset>
      {classification&&<fieldset><legend>使用する接続先</legend>
        {choices.map(c=>{const granted=permitted.some(x=>x.id===c.id);return <div className="project-provider" key={c.id}>
          {granted?<label className="check"><input type="radio" name="provider" checked={provider===c.id} onChange={()=>{setProvider(c.id);setOverrides({});setCommonModel(defaultModel(c));setModelOverrides({});}}/>{c.label}</label>:<strong>{c.label}</strong>}
          <small>{c.destination} · {c.available?'設定済み':'接続準備が必要'}</small>
          {!granted&&<><p>許可すると、同じ公開区分の他のプロジェクトでもこの接続先を選べます。</p><button type="button" onClick={()=>permit(c)}>同じ公開区分の全プロジェクトで{c.label}への送信を許可して選ぶ（{classifications[classification]}）</button></>}
        </div>;})}
        {!showAll&&choices.length<connections.length&&<button type="button" onClick={()=>setShowAll(true)}>未設定の接続先も表示（{connections.length-choices.length}件）</button>}
        {!connections.length&&<p>接続先の設定が必要です。管理PCで接続先を登録してください。</p>}
      </fieldset>}
      {provider&&<><p>{custom?'標準の接続先：':'共通の担当：'}<strong>{connections.find(c=>c.id===provider)?.label}</strong></p>
        <label className="check"><input type="checkbox" checked={twoStage} onChange={e=>{setTwoStage(e.target.checked);}}/>実装を「実装指示」と「実装」に分ける</label>{twoStage&&<>
          {presetEligible&&<button type="button" onClick={()=>{setCustom(true);setOverrides(current=>({...current,...presetRoles}));setModelOverrides(current=>({...current,...presetModels}));}}>Codex（gpt-6.2-sol）で計画・指示・レビュー、Devin（swe-2-medium）で実装</button>}
          {opusPresetEligible&&<button type="button" onClick={()=>{setCustom(true);setOverrides(current=>({...current,...opusPresetRoles}));setModelOverrides(current=>({...current,...opusPresetModels}));}}>Opus（Claude Code）で計画し、Codex（gpt-6.2-sol）で指示・レビュー、Devin（swe-2-medium）で実装</button>}
          {!presetEligible&&!opusPresetEligible&&<p className="notice" role="status">この公開区分で各接続先の送信許可があり、接続が利用可能で、Codex、Devin、またはOpus用の各モデルを選べる状態にするとプリセットを使えます。許可や保存済み設定は自動変更しません。</p>}
        </>}
        <label className="check"><input type="checkbox" checked={custom} onChange={e=>setCustom(e.target.checked)}/>役割ごとに接続先を変える</label>
        {!custom&&<ModelPicker key={provider} label="共通モデル" connection={connections.find(c=>c.id===provider)} value={commonModel} onChange={setCommonModel}/>}
        {custom&&<div className="project-roles">{activeRoles.map(([role,label])=>{
          const connection=connections.find(c=>c.id===selected[role]);
          return <fieldset key={role}><legend>{label}</legend>
            <label>{label}の接続先<select value={selected[role]} onChange={e=>{
              setOverrides(v=>({...v,[role]:e.target.value}));
              setModelOverrides(v=>({...v,[role]:defaultModel(connections.find(c=>c.id===e.target.value))}));
            }}>{permitted.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
            <ModelPicker key={selected[role]} label={label+'モデル'} connection={connection} value={roleModels[role]} onChange={v=>setModelOverrides(prev=>({...prev,[role]:v}))}/>
          </fieldset>;
        })}</div>}
      </>}
      <fieldset><legend>通常実行</legend><label className="check"><input type="checkbox" disabled={!normalPermissionsReady&&!enableNormal} checked={enableNormal} onChange={event=>setEnableNormal(event.target.checked)}/>登録後に通常実行を有効にする</label><p className="muted">依頼の送信には毎回承認が必要です。{provider&&normalWorkspaceDescription(selected)}</p>
        {!normalPermissionsReady&&<p className="notice" role="status">通常実行の承認設定を確認できません。管理PCで初期化と実行状況を確認してください。プロジェクトの登録はできます。</p>}
        {enableNormal&&unconfigured.length>0&&<p className="notice" role="status">登録後、実行を承認する前に管理PCで {unconfigured.join('、')} の接続を準備してください。</p>}
        {enableNormal&&recommended&&!routeReady&&<button type="button" onClick={()=>applyPreset(recommended)}>推奨構成を使う（任意）：{recommended.label}</button>}
        {enableNormal&&classification&&!routeReady&&<p className="notice" role="status">通常実行には、送信を許可した接続先を計画・実装・レビューに選んでください。単一の接続先でも、役割ごとに異なる接続先でも登録できます。モデルは接続先の既定値のままでも構いません。</p>}
        {folder&&<p className="muted">選んだフォルダは{folderTrusted?'承認した依頼で使えます。':'信頼するまで依頼には渡しません。'} </p>}
      </fieldset>
      {error&&<p className="notice" role="status">{error}</p>}
      <p className="muted">依頼の送信は、登録後に内容と送信先を確認して承認した時点で始まります。</p>
      {!valid&&!registered&&!registrationUncertain&&<p className="muted">登録するには、{missing.join('、')}してください。</p>}<button className="primary" disabled={!valid||!!registered||registrationUncertain}>{saving?'保存中…':enableNormal?'登録して通常実行を有効にする':'登録のみ'}</button>
    </fieldset>
  </form>;
}

function useSettingsFocus(editing,sectionRef){
  const wasEditing=useRef(false);
  useLayoutEffect(()=>{
    if(wasEditing.current===editing)return;
    wasEditing.current=editing;
    const panel=sectionRef.current;
    if(!panel||panel.closest('[hidden]'))return;
    if(document.activeElement!==document.body&&!panel.contains(document.activeElement))return;
    panel.focus({preventScroll:true});
    panel.scrollIntoView({block:'start'});
  },[editing,sectionRef]);
}
function ProjectModels({project,connections,busy,onSaved,sectionRef}){
  const [edit,setEdit]=useState(null),[saving,setSaving]=useState(false),[error,setError]=useState('');
  const [savedNotice,setSavedNotice]=useState('');
  useSettingsFocus(!!edit,sectionRef);
  const permitted=availableFor(connections,project.classification);
  const connection=id=>connections.find(c=>c.id===id);
  const review=reviewRouting(project,edit,permitted);
  const {removed,outdated,canSave}=review??{};
  const willRevoke=review?.changes.length>0&&!!project.normalPermissionId;
  const routeLabel=(id,model)=>id?`${connection(id)?.label??id} ／ ${model??'接続先の既定'}`:'担当なし';
  function beginEdit(){
    setSavedNotice('');
    const previous={roles:project.roles,roleModels:project.roleModels??null,allowed:project.allowed};
    setEdit({previous,routes:{...project.roles},values:{...project.roleModels}});setError('');
  }
  function assign(changes){
    setEdit(old=>{
      const routes={...old.routes},values={...old.values};
      for(const [role,id] of Object.entries(changes)){
        if(id===null){delete routes[role];delete values[role];}
        else if(routes[role]!==id){routes[role]=id;values[role]=defaultModel(connection(id));}
      }
      return {...old,routes,values};
    });
  }
  async function save(){
    if(!canSave||saving||busy)return;
    setSaving(true);setError('');
    try{
      const {roleModels,allowed}=review;
      const updated=await request(`orchestration/projects/${encodeURIComponent(project.id)}/routing`,{body:{roles:edit.routes,roleModels,allowed,previous:edit.previous}});
      setSavedNotice(project.normalPermissionId&&!updated.normalPermissionId?'設定を保存し、通常実行を無効にしました。元の構成に戻しても、再度有効にするまでは実行できません。':'担当・モデル設定を保存しました。');
      onSaved(updated);setEdit(null);
    }catch(e){setError(e.message);}finally{setSaving(false);}
  }
  return <section className="panel" id="project-models" tabIndex={-1} ref={sectionRef}><h3>担当・モデル設定</h3>{savedNotice&&<p role="status">{project.normalPermissionId?'担当・モデル設定を保存しました。':savedNotice}</p>}{edit?<fieldset disabled={saving||busy}>
    <p>保存後に作る実行に適用されます。プロジェクト内のタブを切り替えても編集中の値は残ります。</p>
    <label className="check"><input type="checkbox" checked={!!edit.routes.instructor} onChange={e=>assign({instructor:e.target.checked?edit.routes.worker:null})}/>実装を「実装指示」と「実装」に分ける</label>
    {canApplyExecutionPreset(connections,project.classification,permitted.map(c=>c.id))&&<button type="button" onClick={()=>setEdit(old=>({...old,routes:{...old.routes,...presetRoles},values:{...old.values,...presetModels}}))}>Codex（gpt-6.2-sol）で計画・指示・レビュー、Devin（swe-2-medium）で実装</button>}
    {canApplyExecutionPreset(connections,project.classification,permitted.map(c=>c.id),opusPresetRoles)&&<button type="button" onClick={()=>setEdit(old=>({...old,routes:{...old.routes,...opusPresetRoles},values:{...old.values,...opusPresetModels}}))}>Opus（Claude Code）で計画し、Codex（gpt-6.2-sol）で指示・レビュー、Devin（swe-2-medium）で実装</button>}
    {!canApplyExecutionPreset(connections,project.classification,permitted.map(c=>c.id))&&!canApplyExecutionPreset(connections,project.classification,permitted.map(c=>c.id),opusPresetRoles)&&<p className="muted">この公開区分で必要な接続先の送信許可があり、接続と各モデルが利用可能な場合にプリセットを使えます。設定後は明示的に保存してください。</p>}
    {roles.filter(([r])=>Object.hasOwn(edit.routes,r)).map(([role,label])=><fieldset key={role}><legend>{label}</legend>
      <label>{label}の接続先<select value={edit.routes[role]} onChange={e=>assign({[role]:e.target.value})}>
        {!permitted.some(c=>c.id===edit.routes[role])&&<option value={edit.routes[role]} disabled>許可を確認してください</option>}
        {permitted.map(c=><option key={c.id} value={c.id}>{c.label}{!c.available?'（接続準備が必要）':''}</option>)}
      </select></label>
      <ModelPicker key={edit.routes[role]} label={label+'モデル'} connection={connection(edit.routes[role])} value={edit.values[role]??defaultModel(connection(edit.routes[role]))} onChange={v=>setEdit(old=>({...old,values:{...old.values,[role]:v}}))}/>
    </fieldset>)}
    {Object.values(edit.routes).some(id=>!project.allowed.includes(id))&&<p className="notice" role="status">保存すると、このプロジェクトの許可先に {Array.from(new Set(Object.values(edit.routes).filter(id=>!project.allowed.includes(id)))).map(id=>connection(id)?.label??id).join('、')} を追加します。</p>}
    {review.changes.length>0&&<div className="routing-review"><strong>保存する変更</strong>
      <dl className="consent">{review.changes.map(role=><div key={role}><dt>{roleLabel(role)}</dt>
        <dd>{routeLabel(edit.previous.roles[role],review.oldModels[role])} → {routeLabel(edit.routes[role],review.roleModels[role])}</dd>
      </div>)}</dl>
    </div>}
    {removed.length>0&&<p className="notice">保存すると、送信が許可されていない接続先をこのプロジェクトの許可先から外します。対象は {removed.map(id=>connection(id)?.label??id).join('、')} です。</p>}
    {willRevoke&&<p className="notice" role="status">この変更を保存すると通常実行が無効になります。進行中の依頼も以降の操作が止まります。</p>}
    {outdated?<p className="notice" role="status">別の画面で設定が変更されました。入力を確認し、キャンセルして最新の設定から編集し直してください。</p>:
      review.blocked.length?<p className="notice" role="status">{review.blocked.map(roleLabel).join('、')}の接続先に送信許可がありません。許可済みの接続先を選び直してください。</p>:
      review.unavailable.length?<p className="notice" role="status">{review.unavailable.map(roleLabel).join('、')}のモデルが候補にありません。モデルを選び直してください。</p>:
      <p role="status">{saving?'保存中…':canSave?'未保存の変更があります。':'設定は保存済みの内容と同じです。'}</p>}
    {error&&<p role="status">{error}</p>}<div className="review-actions"><button type="button" className="primary" disabled={!canSave} onClick={save}>担当・モデル設定を保存</button><button type="button" onClick={()=>setEdit(null)}>キャンセル</button></div>
  </fieldset>:<button type="button" onClick={beginEdit}>担当・モデル設定を変更</button>}</section>;
}

function NormalPermissionSettings({project,connections,ready,busy,onSaved,sectionRef}){
  const [saving,setSaving]=useState(false),[error,setError]=useState('');
  const enabled=typeof project.normalPermissionId==='string'&&project.normalPermissionId.length>0;
  const routeMatches=normalRouteReady(project,connections);
  async function change(value){
    setSaving(true);setError('');
    try{
      const updated=await request(`orchestration/projects/${encodeURIComponent(project.id)}/normal-permission`,{body:{enabled:value,previous:project.normalPermissionId??null,expectedPermissionGeneration:project.permissionGeneration??0}});
      onSaved(updated);
    }catch(cause){setError(cause.message);}
    finally{setSaving(false);}
  }
  return <section className="panel" id="normal-permission" tabIndex={-1} ref={sectionRef}><h3>通常プロジェクトの実行許可</h3>
    {error&&<p className="notice" role="status">{error}</p>}
    <label className="check"><input type="checkbox" checked={enabled} disabled={(!enabled&&(!ready||!routeMatches))||busy||saving} onChange={event=>void change(event.target.checked)}/>{saving?'保存中…':'このプロジェクトで通常実行を有効にする'}</label>
    <p className="muted">外部への送信は、依頼ごとに内容と権限を確認して承認した後です。</p>
    <details><summary>有効にすると何が変わる？</summary><p>{normalWorkspaceDescription(project.roles)}プロジェクト内のファイル操作は、依頼ごとに許可します。無効にすると、以降の操作が止まります。</p></details>
    {ready&&!enabled&&!routeMatches&&<p className="muted">先に「担当・モデル設定を変更」で、送信を許可した接続先を計画・実装・レビューに選んで保存してください。単一の接続先でも、役割ごとに異なる接続先でも構いません。</p>}
    {!enabled&&project.normalWorkspaceIdentity&&<p className="notice">通常実行は無効です。専用フォルダの後片付けが残っています。</p>}
    {!ready&&<p className="muted">通常実行の許可は、このLORD環境で準備が整うと設定できます。</p>}
    {enabled&&project.normalWorkspaceReady===false&&<p className="notice" role="status">通常実行の作業領域が未準備です。管理PCで設定してください{project.normalWorkspacePath&&<>：<code>{project.normalWorkspacePath}</code></>}。この設定はいつでも無効にできます。</p>}
  </section>;
}

function ProjectFolderSettings({project,busy,onSaved}){
  const current=project.folder??null;
  const sectionRef=useRef(null);
  const [notice,setNotice]=useState('');
  const [editing,setEditing]=useState(false),[mode,setMode]=useState(current?.mode??(current?'existing':'')),[folder,setFolder]=useState(current?{mode:current.mode??'existing',path:current.path}:null),[trusted,setTrusted]=useState(current?.trusted===true),[saving,setSaving]=useState(false),[error,setError]=useState('');
  const [previous,setPrevious]=useState(null);
  function editBinding(remove=false){
    setNotice('');
    setPrevious(current?.bindingId??null);setMode(remove?'':current?'existing':'');
    setFolder(!remove&&current?{mode:'existing',path:current.path}:null);
    setTrusted(!remove&&current?.trusted===true);setError('');setEditing(true);
  }
  const cancel=()=>setEditing(false);
  useSettingsFocus(editing,sectionRef);
  const stale=editing&&previous!==(current?.bindingId??null);
  const canSave=!stale&&(mode?!!folder:!!current);
  const save=async()=>{if(!canSave||saving||busy)return;setSaving(true);setError('');try{const updated=await request(`orchestration/projects/${encodeURIComponent(project.id)}/folder`,{body:{folder:mode?{...folder,trusted}:null,previous}});onSaved(updated);setNotice(mode?'フォルダ設定を保存しました。':'フォルダ登録を解除しました。');setEditing(false);}catch(e){setError(e.message);}finally{setSaving(false);}};
  return <section className="panel" tabIndex={-1} ref={sectionRef}><h3>管理PCのプロジェクトフォルダ</h3>{notice&&<p role="status">{notice}</p>}{editing?<fieldset disabled={busy||saving}><ProjectFolderPicker mode={mode} setMode={setMode} folder={folder} setFolder={setFolder} trusted={trusted} setTrusted={setTrusted}/>
    {stale?<p className="notice" role="status">フォルダの設定が変わりました。キャンセルして登録先を確認してください。</p>:!mode&&!current?<p className="muted">登録方法を選び、フォルダを確定してください。</p>:!mode&&current?<p className="notice">登録先の {current.path} を解除し、このフォルダへの実行許可を失効させます。</p>:null}{error&&<p role="status">{error}</p>}<button type="button" disabled={!canSave} onClick={save}>{!mode&&current?'フォルダを解除して実行許可を失効':trusted?'信頼済みとして保存':'フォルダを保存（未信頼）'}</button> <button type="button" onClick={cancel}>キャンセル</button></fieldset>:<>{current?<><p>登録先：<code>{current.root}/{current.path}</code></p><p>{current.trusted?'このフォルダは信頼済みです。承認した実行でのみアクセスできます。':'このフォルダは未信頼です。実行からのアクセスは許可されません。'}</p></>:<p>フォルダは登録されていません。</p>}<div className="review-actions"><button type="button" onClick={()=>editBinding()}>{current?'登録・信頼を変更':'フォルダを登録'}</button>{current&&<button type="button" onClick={()=>editBinding(true)}>解除して実行許可を失効</button>}</div></>}</section>;
}

function RunDisplayTabs({tabBase,view,onSelect}){
  const labels=['概要','実行詳細'];
  const select=(event,index)=>{
    if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
    event.preventDefault();
    const next=event.key==='Home'?0:event.key==='End'?1:1-index;
    onSelect(next===0?'consult':'detail');
    event.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[next]?.focus();
  };
  return <div className="tabs" role="tablist" aria-label="この依頼の表示">{labels.map((label,index)=>{
    const selected=view===(index===0?'consult':'detail');
    const panel=`${tabBase}-${index===0?'consultation':'detail'}-panel`;
    return <button key={label} id={`${tabBase}-${index===0?'consultation':'detail'}`} type="button" role="tab" aria-selected={selected} aria-controls={panel} tabIndex={selected?0:-1} onClick={()=>onSelect(index===0?'consult':'detail')} onKeyDown={event=>select(event,index)}>{label}</button>;
  })}</div>;
}

const goalStopReasons={
  '所有者判断の項目を確認してください。':'計画の返答は届きましたが、LORDが「所有者の判断が必要か」を読み取れず、実装前に停止しました。',
  'same-cause-three-times':'同じ原因で3回進展しなかったため、停止しました。',
  'owner-decision-needed':'完了条件を確認するには、所有者の判断が必要です。',
  'call-limit':'承認済みの担当呼び出し回数に達しました。',
  'iteration-limit':'承認済みの周回数に達しました。'
};
const visibleRunReason=run=>run.ownerQuestion?'次に進むため、所有者の判断が必要です。「決めてほしいこと」を確認してください。':run.goalMode?(goalStopReasons[run.reason]??run.reason):run.reason;

function stageStateText(stage){
  if(stage.workerChanges?.pass===false)return '変更申告を照合できず保留';
  if(stage.workerReadback?.pass===false)return '最終書き込み後の読了を確認できず保留';
  if(stage.reviewCorrecting)return 'レビューを再確認中';
  if(stage.partialHandoff)return '途中成果をレビューへ引き継ぎ';
  if(stage.replyRejected)return '返答を受け取り、検証で停止';
  if(stage.stoppedAfterOperations)return 'フォルダ操作後に停止';
  return states[stage.state]??stage.state??'未開始';
}
function WorkerChanges({changes,iteration}){
  const paths=value=>array(value).filter(path=>typeof path==='string');
  const labels={verified:'実際の変更と一致',missing:'必須の変更が不足',undeclared:'変更一覧が未申告',disagreement:'実際の変更と不一致',invalid:'変更一覧の形式が不正'};
  const list=(label,value)=>{const items=paths(value);return <li><strong>{label}</strong>　{items.length?items.join('、'):'なし'}</li>;};
  return <details className="worker-changes" open={!changes.pass}><summary>第{iteration+1}周の変更申告　{labels[changes.status]??'確認不能'}</summary>
    <ul>{list('実際の変更',changes.changed)}{list('未変更の必須ファイル',changes.missing)}{list('申告から漏れた変更',changes.unreported)}{list('申告のみで差分なし',changes.overclaimed)}</ul>
  </details>;
}
function stageTitle(run,stage){
  const label=roleLabel(stage.role);
  return run.goalMode&&stage.role!=='planner'?`第${(stage.iteration??0)+1}周 · ${label}`:label;
}

function GoalReconciliation({outcome,children}){
  const {delivery,checkParts}=outcome;
  return <section className="goal-reconciliation" aria-label="検収と納品" data-status={delivery.state}>
    <div role="status" aria-atomic="true">
      <div className="reconciliation-heading"><h3>検収と納品</h3><StatusBadge state={delivery.state}/></div>
      <dl className="reconciliation-counts">
        <div><dt>Inbox 納品</dt><dd>{delivery.count===null?'件数不明':<><b>{delivery.count}</b>件</>}</dd></div>
        <div><dt>独立検査</dt><dd className="check-tally" aria-label={outcome.checkSummary||undefined}>
          {checkParts.length?checkParts.map((part,i)=><span key={part} data-attention={i>0}>{part}</span>):
            delivery.state==='unconfirmed'?'確認不能':'未検査'}
        </dd></div>
      </dl>
      <p>{delivery.detail}</p>
    </div>
    {outcome.next&&<p>次の操作　{outcome.next}</p>}
    {children}
  </section>;
}

function ReviewBaseline({run}){
  const {pin,criteria}=run.reviewBaseline;
  const receipt=run.stages.findLast(stage=>stage.role==='reviewer')?.reviewEvidence;
  return <section className="notice" aria-label="原文照合">
    <h3>独立レビューで原文と照合</h3>
    <p>実装担当が更新できるのは指定の既存ファイルのみです。レビュー担当に作業前後の全文と差分、上位フォルダの一覧を渡します。</p>
    {run.reviewBaseline.batchReads&&<p><strong>一括読取を許可</strong>　実装担当には作業前と書き込みごとに、レビュー担当には独立して、指定ファイルの全文と上位フォルダの一覧を渡します。上限を超える場合は個別に取得します。</p>}
    <ul>{pin.files.map(file=><li key={file.path}><code>{file.path}</code>　{file.bytes.toLocaleString('ja-JP')} バイト　版 <code>{file.digest.slice(0,12)}</code></li>)}</ul>
    <details><summary>共有するフォルダ一覧（{pin.directories.length}か所）</summary>
      <p>各フォルダの直下でLORDが一覧できる名前と種類を共有します。ほかのファイルの本文は含みません。</p>
      {pin.directories.map(dir=><div key={dir.path}><strong>{dir.path||'ルート'}（{dir.count}件）</strong>
        <ul>{dir.entries.map(entry=><li key={entry.name}>{entry.name}（{entry.kind==='file'?'ファイル':'フォルダ'}）</li>)}</ul></div>)}
    </details>
    {criteria&&<details><summary>固定した完了条件（{criteria.length}項目）</summary>
      <ol>{criteria.map(item=><li key={item.id}><strong>{item.id}</strong>　{item.description}（証拠 {item.evidence}・操作 {item.requiredOperations.join('、')||'なし'}）</li>)}</ol></details>}
    {run.state==='draft'?<p>承認前にファイルの版や一覧が変わった場合は、承認内容を作り直してください。</p>:
      <p role="status">{receipt?'第'+receipt.iteration+'周で比較資料を提示。'+(receipt.currentVerified?'全ファイルの再読と全一覧の照合を確認しました。':'再読と一覧の照合は未確認です。'):'比較資料の提示は未確認です。'}</p>}
  </section>;
}

function ExecutionSummary({run,brief=false}){
  if(!run.executionWindowMs&&!run.goalMode)return null;
  const progress=run.goalProgress;
  const outcome=goalOutcome(run),record=run.acceptance?.record;
  const criteria=array(progress?.criteria);
  const labels={verified:'達成',unmet:'未達',unverifiable:'確認不能'};
  const draft=run.state==='draft';
  const checks=run.goalMode&&run.acceptance&&<ul>{outcome.checks.map(c=>
    <li key={c.id}>{!draft&&<strong data-attention={c.needsAttention}>{c.label}　</strong>}{c.description} <code>{c.id}</code></li>
  )}</ul>;
  const reconcile=!draft&&run.goalMode&&!!run.acceptance;
  const recommendation=draft?workflowRecommendation(run):null;
  const reading=goalReadMode(run.acceptance?.contextMode);
  const batch=reading.batchWorkerReads&&run.acceptance.paths.length>1;
  return <>
    {reconcile&&<GoalReconciliation outcome={outcome}>{checks}</GoalReconciliation>}
    <section className="notice"><h3>{run.goalMode?'ゴールまで進める':'実行期限'}</h3>
    {draft?<p>承認後は最長24時間実行できます。完了・停止時に、この依頼の実行許可は失効します。</p>:
      run.state==='running'&&run.executionExpiresAt?<p>実行期限：{new Date(run.executionExpiresAt).toLocaleString('ja-JP')}</p>:<p>実行許可は終了しました。</p>}
    <ProjectSpendingSummary run={run}/>
    {draft&&<CapabilityPreflight report={run.capabilityPreflight}/>}
    {draft&&array(run.restrictedPaths).length>0&&<p className="notice" role="status">依頼にある {run.restrictedPaths.join('、')} は保護されたパスです。担当は読み書きできません。必要な内容は依頼本文に記載してください。</p>}
    {!brief&&array(progress?.formal?.items).length>0&&<><p><strong>正式な完了条件</strong>{!draft&&(progress.formal.complete?'　全件確認済み':'　未完了')}</p><ul>{progress.formal.items.map(item=><li key={item.id}>{item.id}：{item.description}（{item.verified?'合格':formalScopeLabels[item.disposition]}）</li>)}</ul></>}
    {!brief&&array(progress?.planAdjusted?.omitted).length>0&&<><p>計画担当が加えた次の条件は、正式な条件に対応しないため合否に使っていません。</p><ul>{progress.planAdjusted.omitted.map(item=><li key={item.id}>{item.id}：{item.description}</li>)}</ul></>}
    {recommendation&&<p className="muted" role="status">工程の目安　<strong>{recommendation.label}</strong>　{recommendation.reason} 実行設定は変わりません。</p>}
    {run.goalMode&&<>
      {draft&&<p>同じ担当・権限で、未達の条件を再実装・再レビューします。直近のレビュー指摘が担当者に共有されます。</p>}
      {run.goalLimits&&<p>最大{run.goalLimits.maxRounds}周・担当の呼び出し合計{run.goalLimits.maxCalls}回。各回で接続先の利用枠を使います。</p>}
      {!draft&&progress&&<p>レビュー完了 {progress.iteration??0}周 ／ 担当の呼び出し {progress.calls??0}回</p>}
      {outcome.target&&<p>{outcome.target}</p>}
      {reconcile&&criteria.length>0&&<h4>レビュー担当の判定</h4>}
      {!brief&&criteria.length>0&&<ul>{criteria.map(c=><li key={c.id}><strong>{labels[c.status]??'未判定'}</strong>　{c.description}{c.cause&&<small>（{c.cause}）</small>}</li>)}</ul>}
      {!brief&&!reconcile&&outcome.status&&<p role="status"><strong>{outcome.status}</strong></p>}
      {!brief&&!reconcile&&outcome.next&&<p>次の操作　{outcome.next}</p>}
      {run.acceptance&&<section aria-label="独立検収">
        <h4>{run.acceptance.version===2?'レビュー前の独立検査':'独立検収の条件'}</h4>
        {run.acceptance.promptStyle==='scoped-v1'&&<p>工程別の指示を使用します。各担当に必要な条件と直近の関連する返答を渡します。</p>}
        {run.acceptance.editMode==='diff-v1'&&<p>差分編集を使用します。実装担当がファイルを最後まで読み、LORD が読み取った版と一致する場合だけ置換や末尾への追記を適用します。</p>}
        {run.acceptance.contextMode==='focused-v1'&&<p>承認したファイルの本文を自動で読み取ります。実装担当には1ファイルずつ、レビュー担当には入力上限に収まる場合にまとめて渡します。必要に応じて再読できます。</p>}
        {reading.windowed&&!batch&&<p>承認したファイルを実装時は1件ずつ、レビュー時は入力上限に収まればまとめて読み取ります。読み取った長い本文は次の送信から順に省き、必要な箇所を再読できます。</p>}
        {reading.pairReviewPages&&<p>{reading.pairWorkerPages?'実装と独立レビュー':'独立レビュー'}で分けて読む場合は、同じファイルの連続した最大2ページをまとめて送ります。上限を超える場合は1ページずつ送ります。</p>}
        {reading.reuseWorkerReads&&<p>実装担当が更新後のファイルを最後まで読み直すと、別のファイルの作業中はその本文の再送を省きます。必要な箇所は再読できます。独立レビューでは全対象を改めて確認します。</p>}
        {batch&&reading.progressWorkerReads&&<p>最終書き込み後の読了状況を実装担当に伝えます。確認済みの範囲、今回の入力で確認する範囲、残りを区別します。必要な箇所は再読できます。</p>}
        {batch&&reading.editWorkerReads&&<p>実装担当だけに、編集前の読了状況と今回の入力に全文があるファイルの番号を伝えます。修正時は前の周の品質検査から分かる修正候補も示します。必要な原文は引き続き読み直せます。</p>}
        {run.acceptance.expectationCheck==='reference-v1'&&<p>登録テストを更新するたびに、追加テストを参照実装で確認します。実装担当には不一致の種類と特定できた行番号を伝えます。正解や検査ログは送りません。独立検査とレビューも実施します。</p>}
        {run.acceptance.finalReadPolicy==='all-after-write-v1'&&<>
          <p>実装担当が書き込んだ場合、最終書き込み後に変更していないファイルも含めて全件を読み直す必要があります。記録が不足するとレビュー前に保留します。</p>
          {array(run.stages).filter(stage=>stage.role==='worker'&&stage.workerReadback).map(stage=>{
            const check=stage.workerReadback;
            return <p key={stage.iteration??0}>第{(stage.iteration??0)+1}周の読了確認　{check.pass
              ?check.status==='no-write'?'書き込みなし':'全件の再読を確認'
              :'確認できませんでした。'+(array(check.missing).length?'不足したファイルは '+check.missing.join('、')+' です。':'')}</p>;
          })}
        </>}
        {array(run.acceptance.requiredChanges).length>0&&<>
          <p>変更必須のファイル　{run.acceptance.requiredChanges.join('、')}</p>
          <p>完了時には、実装担当の変更一覧と、依頼の開始時からの差分を照合します。前の周で行った変更も含みます。</p>
          <p>必須の変更が足りない場合や申告が実際の変更と異なる場合は、独立検査の前に保留します。参照だけのファイルに書き込みは不要です。</p>
          {array(run.stages).filter(stage=>stage.role==='worker'&&stage.workerChanges).map(stage=>
            <WorkerChanges key={stage.iteration??0} changes={stage.workerChanges} iteration={stage.iteration??0}/>)}
        </>}
        {batch&&<p>{reading.splitWorkerReads?'各実装工程の初回と、実装担当が全件の再読を求めたときに、承認したファイルを登録順にまとめます。版情報などを含めて48 KiBを超える場合や、入力上限に収まらない場合は、続きの要求ごとに次の組を渡します。1ファイルでも大きすぎる場合はページに分けます。':'各実装工程の初回に、承認した全ファイルを登録順にまとめて渡します。全件の再読は実装担当が求めたときだけ行います。ファイル名や版情報を含めて48 KiBを超える場合や、入力上限に収まらない場合は個別に読み取ります。'}</p>}
        <p>更新・検査の対象　{run.acceptance.paths.join('、')}</p>
        {draft&&checks}
        {array(run.acceptance.functionChecks).map(group=><details key={group.id}>
          <summary>関数の動作検査　{group.id}（入力{group.count}組）
            {run.acceptance.calibration?.failedCheck===group.id&&'　事前校正で停止'}
          </summary>
          <p>対象関数　<code>{group.exportName}</code><br/>実装　<code>{group.moduleFile}</code></p>
          <p>戻り値と境界値を確認し、入力の変更、標準出力・標準エラーへの書き込み、関数やグローバルな状態の変更を検査します。</p>
        </details>)}
        {array(run.acceptance.qualityGroups).map(group=><details key={group.id}>
          <summary>テスト品質　{group.id}（{group.steps.length}条件）
            {run.acceptance.calibration?.failedCheck===group.id&&'　事前校正で停止'}
          </summary>
          <p>対象関数　<code>{group.target.name}({group.target.parameters.join(', ')})</code></p>
          <p>実装　<code>{group.target.moduleFile}</code><br/>テスト　<code>{group.target.testFile}</code></p>
          <ul>{group.steps.map(step=><li key={step.id}>{step.label} <code>{step.id}</code></li>)}</ul>
        </details>)}
        <details><summary>対象の版と変更記録</summary>
          <p>基点　<code>{run.acceptance.baselineDigest}</code></p>
          <p>検査の版　<code>{run.acceptance.planDigest}</code></p>
          {record&&<>
            <p>検査した候補　<code>{record.candidateDigest}</code></p>
            <p>検査証拠　<code>{record.evidenceDigest}</code></p>
            {record.version===2&&record.reviewDigest&&<p>照合したレビュー　<code>{record.reviewDigest}</code></p>}
            <ul>{record.changes.map(change=><li key={change.path}>{change.path}　<code>{change.before.slice(0,12)} → {change.after.slice(0,12)}</code></li>)}</ul>
          </>}
        </details>
      </section>}
    </>}
    </section>
  </>;
}

function RunConsultation({run,awaitingStatus,onShowChanges}){
  const overview=run.goalMode&&!run.acceptance;
  const stages=array(run.stages);
  const [chosen,setChosen]=useState(undefined);
  const reviewer=stages.findLastIndex(stage=>stage.role==='reviewer');
  const openIndex=chosen===undefined?(run.state==='completed'&&!overview?reviewer:-1):chosen;
  const active=stages.filter(stage=>['reserved','sending'].includes(stage.state));
  const current=!awaitingStatus&&run.state==='running'&&active.length===1?active[0]:null;
  const responseId=index=>`run-${run.id}-response-${index}`;
  return <>
    {run.state!=='held'&&!(overview&&run.state==='completed')&&<p role="status"><strong>{awaitingStatus?'承認済み・実行状況を確認中':states[run.state]??'状態未記録'}</strong></p>}
    {run.state!=='held'&&run.reason&&<p className="notice" role="status">{visibleRunReason(run)}</p>}
    {overview?<><RunOverview run={run} stageTitle={stageTitle} onShowChanges={onShowChanges}/>
      <details className="run-conditions"><summary>利用条件・料金・送信の記録</summary><ExecutionSummary run={run} brief/></details></>:<ExecutionSummary run={run}/>}
    <h3>各担当の返答{overview&&<small className="muted">　選ぶと本文を表示します</small>}</h3>
    {stages.length===0?<p>工程の記録はありません。</p>:<ol className="consult-stages" aria-label="工程一覧">
      {stages.map((stage,index)=><li key={index}><h4>
        <button type="button" aria-expanded={openIndex===index} aria-controls={responseId(index)} aria-current={stage===current?'step':undefined} onClick={()=>setChosen(openIndex===index?-1:index)}>
          <span className="consult-role">{stageTitle(run,stage)}<span aria-hidden="true">{openIndex===index?'▴':'▾'}</span></span>
          <strong>{awaitingStatus?'状態を確認中':stageStateText(stage)}</strong>
          <small>{[stage.label,stage.model??'接続先の既定'].filter(Boolean).join(' ／ ')}</small>
        </button>
      </h4></li>)}
    </ol>}
    {stages.map((stage,index)=><section key={index} id={responseId(index)} className="consult-response" hidden={openIndex!==index} aria-labelledby={`${responseId(index)}-heading`}>
      <h4 id={`${responseId(index)}-heading`}>{stageTitle(run,stage)}の返答</h4>

      {openIndex===index&&(typeof stage.output==='string'&&stage.output.trim()?<pre>{stage.output}</pre>:<p>{stage.workerChanges?.pass===false?'変更申告を照合できず、完了報告は受理されませんでした。':stage.workerReadback?.pass===false?'最終書き込み後の読了を確認できず、完了報告は受理されませんでした。':stage.replyRejected?'返答は受信済みです。この実行では本文が保存されていません。':'返答の記録はありません。'}</p>)}
    </section>)}
    <details className="consult-task"><summary>依頼本文</summary><pre>{run.task}</pre></details>
  </>;
}

function RestoreTrashedFile({runId,operation,reload}){
  const [state,setState]=useState(''),[error,setError]=useState('');
  async function restore(){
    setState('saving');setError('');
    try{
      const result=await request(`orchestration/runs/${encodeURIComponent(runId)}/restore`,{body:{restoreRef:operation.restoreRef}});
      if(result?.restored!==true)throw Error('復元結果を確認してください。');
      setState('done');reload(false);
    }catch(cause){setError(cause.message);setState('');}
  }
  if(operation.disposition==='purged')return <span> 完全削除済み</span>;
  if(operation.disposition==='pending')return <span> 削除結果の確認待ち</span>;
  if(operation.restored||state==='done')return <span role="status"> 復元済み</span>;
  return <> <button type="button" disabled={state==='saving'} onClick={restore}>{state==='saving'?'復元中…':'元の場所に復元'}</button>{error&&<span role="status"> {error}</span>}</>;
}

const taskLine=text=>{const chars=Array.from(String(text??'').replace(/\s+/g,' ').trim());return chars.length>90?chars.slice(0,90).join('')+'…':chars.join('');};
function RunDetail({run,projectId,onChanged,busy,connections,headingRef,startBlock,refreshStatus,onReuse,hasInput,normalPermissionId,normalPermissionReady}){
  const [error,setError]=useState(null),[approving,setApproving]=useState(false),[confirmRevoke,setConfirmRevoke]=useState(false),[revoking,setRevoking]=useState(false),[revoked,setRevoked]=useState(false);
  const [,refreshDeadline]=useState(0);
  const [settingsReturn,setSettingsReturn]=useState(null);
  const [viewOverride,setViewOverride]=useState(null);
  const [acknowledged,setAcknowledged]=useState(false);
  const focusAfterApproval=useRef(false);
  const firstChange=useRef(null),showChanges=useRef(false);
  const changeIndex=array(run?.fileOperations).findIndex(op=>['created','updated','directory-created','planner-record-created','moved','renamed','trashed','deleted'].includes(op.action));
  useLayoutEffect(()=>{
    if(!showChanges.current||viewOverride!=='detail')return;
    showChanges.current=false;
    const row=firstChange.current;
    if(row){row.closest('details').open=true;row.focus();}
  },[viewOverride]);
  const activeRun=useRef(null);
  useLayoutEffect(()=>{
    if(focusAfterApproval.current){focusAfterApproval.current=false;headingRef.current?.focus();}
  },[acknowledged,headingRef]);
  const tabBase=`run-${run?.id??'unknown'}`;
  useEffect(()=>{
    if(run?.state==='draft')return watchRunDeadline(run.due,()=>refreshDeadline(n=>n+1));
  },[run?.due,run?.state]);
  useLayoutEffect(()=>{activeRun.current=run?.id??null;return()=>{activeRun.current=null;};},[run?.id]);
  const approve=async()=>{
    if(busy||approving||acknowledged||startBlock||!validRunDeadline(run.due)||Date.now()>=run.due)return;
    const current=()=>activeRun.current===run.id&&location.hash===origin;
    const origin=location.hash;
    setError(null);setViewOverride('detail');setApproving(true);
    try{
      const result=await request(`orchestration/runs/${encodeURIComponent(run.id)}/approve`,{body:{digest:run.digest}});
      if(!current())return;
      if(result?.accepted!==true)throw Error('承認結果を確認できませんでした。');
      focusAfterApproval.current=true;
      setAcknowledged(true);setViewOverride('consult');onChanged(false);
    }catch(cause){
      if(current()){setError(cause.message);onChanged();refreshStatus();}
    }finally{if(current())setApproving(false);}
  };
  const revoke=async()=>{if(busy||revoking||run.state!=='running'||typeof run.digest!=='string')return;setError(null);setRevoking(true);try{const result=await request(`orchestration/runs/${encodeURIComponent(run.id)}/revoke`,{body:{digest:run.digest}});if(typeof result?.revoked!=='boolean')throw Error('停止結果を確認できませんでした。');setRevoked(result.revoked);setConfirmRevoke(false);onChanged();}catch(cause){setError(cause.message);onChanged();refreshStatus();}finally{setRevoking(false);}};
  if(!run)return null;
  const conn=stage=>connections.find(c=>c.id===stage.connection);
  const stageIssue=stage=>{const c=conn(stage);return !c?'missing':!c.available?'setup':!array(c.classifications).includes(run.classification)?'class':null;};
  const unready=array(run.stages).find(stage=>stageIssue(stage));
  const validDue=validRunDeadline(run.due),expired=!validDue||Date.now()>=run.due;
  const hasStagePermissions=run.versionedPermissions===true||(array(run.stages).length>0&&run.stages.every(stage=>stage.permission&&typeof stage.permission==='object'));
  const hasPermissionId=value=>typeof value==='string'&&value.length>0;
  const protectedNormalDraft=run.state==='draft'&&!run.qualification&&hasStagePermissions&&(hasPermissionId(normalPermissionId)||hasPermissionId(run.normalPermissionId));
  const normalPermissionValid=protectedNormalDraft&&hasPermissionId(normalPermissionId)&&run.normalPermissionId===normalPermissionId&&run.normalPermissionEligible===true&&normalPermissionReady===true&&!unready;
  const needsNewDraft=expired||!hasStagePermissions||(protectedNormalDraft&&!normalPermissionValid);
  const canCopyToNewDraft=!protectedNormalDraft||(normalPermissionReady===true&&!unready);
  const isRevoked=revoked||run.revoked===true;
  const openConnectionSettings=()=>{const el=document.getElementById('connection-settings');if(!el)return;setSettingsReturn(run.id);el.open=true;const summary=el.querySelector('summary');summary?.scrollIntoView({block:'start'});summary?.focus();};
  const returnToApproval=()=>{const heading=headingRef.current;if(!heading)return;setSettingsReturn(null);heading.scrollIntoView({block:'start'});heading.focus({preventScroll:true});};
  const returnMount=settingsReturn===run.id&&run.state==='draft'?document.getElementById('connection-settings-return'):null;
  const unreadyName=unready&&(conn(unready)?.label??conn(unready)?.name??unready.destination??unready.connection??'接続先');
  const unreadyText=unready&&{missing:`「${unreadyName}」が登録されていません。`,setup:`「${unreadyName}」の接続準備ができていません。`,class:`「${unreadyName}」は${classifications[run.classification]??run.classification}の送信が許可されていません。`}[stageIssue(unready)];
  const block=approving?{text:'承認を送信中…'}:startBlock?{text:startBlock,label:'状態を再取得',act:refreshStatus}:unready?{text:unreadyText,label:'接続先の設定と送信許可を開く',act:openConnectionSettings}:protectedNormalDraft&&!normalPermissionValid?{text:'通常実行の権限設定が現在のプロジェクト構成と一致しません。設定を有効にした後、新しい依頼を作ってください。'}:typeof run.digest!=='string'?{text:'依頼の情報を読み込めませんでした。',label:'実行詳細を再取得',act:onChanged}:busy?{text:'現在の作業が終わるまでお待ちください。'}:null;
  const awaitingStatus=acknowledged&&run.state==='draft';
  const draft=run.state==='draft'&&!acknowledged;
  const hold=holdGuidance(run);
  const plannerEdit=run.normalPermissionId&&run.stages?.find(stage=>stage.role==='planner')?.permission?.operations?.includes('LORD経由のファイル作成・編集');
  const savedPlan=array(run.fileOperations).find(op=>op.role==='planner'&&op.action==='planner-record-created');
  const view=viewOverride??(draft?'detail':'consult');
  const openChanges=()=>{showChanges.current=true;setViewOverride('detail');};
  const title=draft?'内容を確認して承認':run.state==='completed'?'実行結果':run.state==='held'?'停止した依頼':'実行状況';
  return <section className={'panel'+(draft?' draft-review':'')}>
    <h2 ref={headingRef} tabIndex={-1}>{title}</h2>
    {draft?<p className="not-started" role="note"><strong>まだ実行されていません。</strong> 内容を確認し、下の「この内容で実行を承認」を押すと始まります。</p>:
      <p className="run-task-line">{taskLine(run.task)}</p>}
    {draft&&<><h3>依頼本文</h3><pre className="draft-task">{run.task}</pre>
      <section className="request-summary" aria-label="承認すると許可されること"><h3>承認すると許可されること</h3>
        <ul>{approvalSummary(run).map(row=><li key={row.text} data-tone={row.tone}>{row.text}</li>)}</ul></section></>}
    {run.ownerQuestion&&<section className="notice" aria-label="所有者への確認"><h3>決めてほしいこと</h3>
      <p style={{whiteSpace:'pre-wrap'}}>{run.ownerQuestion.replace(/ +(?=\(\d+\))/g,'\n')}</p>
      <button type="button" disabled={busy||hasInput} onClick={()=>onReuse(run.task,true,run.goalProgress?.formal?.items)}>元の依頼に方針を追記する</button>
      <p>{hasInput?'新しい依頼の入力欄に下書きがあります。':'入力欄で方針を書き足し、工程ごとの権限を確認してから承認してください。'}</p>
    </section>}
    {savedPlan&&<p>保存した計画書：<code>{savedPlan.path}</code></p>}
    {run.reviewBaseline&&<ReviewBaseline run={run}/>}
    {run.cleanupSelection&&<section className="notice"><h3>この依頼の整理範囲</h3>
      <p>{run.cleanupManifestVersion===1?'整理前のGit状態を記録し、操作したファイルと対象外で変わったファイルを独立レビューに共有します。':'Gitの状態・除外規則と整理対象の状態を確認できます。'}</p>{run.cleanupSelection.ignoreTemp&&<p>実装担当に、ルートの .gitignore への /temp/ の追記を許可します。</p>}
      {run.cleanupSelection.receipts.length+run.cleanupSelection.cargoTargets.length>0&&<><strong>追加で完全削除を許可する対象</strong>
        <ul>{run.cleanupSelection.receipts.map(x=><li key={x.restoreRef}>退避済み：{x.path}（記録 {x.restoreRef.slice(-8)}）</li>)}{run.cleanupSelection.cargoTargets.map(x=><li key={x.path}>生成物：{x.path}{cargoSize(x)}</li>)}</ul><p>削除後は復元できません。</p></>}
    </section>}
    {run.state==='held'&&<HeldCleanupPathCheck projectId={projectId} check={run.cleanupPathCheck}/>}
    <CleanupComparison record={run.cleanupComparison}/>
    {draft&&run.stageFileActions&&<section className="notice"><h3>承認する整理操作</h3>
      {['planner','worker'].filter(role=>run.stageFileActions[role]?.length).map(role=><p key={role}>{roleLabel(role)}：{run.stageFileActions[role].map(action=>fileActionNames[action]).join('、')}</p>)}
      {Object.values(run.stageFileActions).some(actions=>actions.includes('delete'))&&<strong>完全削除を選んでいます。削除後はLORDから復元できません。</strong>}
    </section>}
    {draft&&plannerEdit&&<p className="notice">承認すると計画担当が対象フォルダ内のファイルを作成・更新できます。計画書の保存先：<code>{`docs/lord-plans/${run.id}.md`}</code></p>}
    {!draft&&<RunDisplayTabs tabBase={tabBase} view={view} onSelect={setViewOverride}/>}
    {run.state==='held'&&<div className="run-hold" role="status">
      <HeldStatus run={run}/>
      {run.reason&&<p>{visibleRunReason(run)}</p>}
      {hold&&!run.goalMode&&<p>次の操作　{hold.next}</p>}
    </div>}
    {!draft&&<div id={`${tabBase}-consultation-panel`} role="tabpanel" aria-labelledby={`${tabBase}-consultation`} hidden={view!=='consult'}>
      {view==='consult'&&<>{changeIndex>=0&&!(run.goalMode&&!run.acceptance)&&<p><button type="button" onClick={openChanges}>変更したファイルを見る</button></p>}<RunConsultation run={run} awaitingStatus={awaitingStatus} onShowChanges={changeIndex>=0?openChanges:null}/></>}
    </div>}
    <div id={`${tabBase}-detail-panel`} role={draft?undefined:'tabpanel'} aria-labelledby={draft?undefined:`${tabBase}-detail`} hidden={view!=='detail'}>
    {view==='detail'&&<><ExecutionSummary run={run}/>{draft&&<section className="notice" aria-label="承認の状態"><p role="status"><strong>{!hasStagePermissions?'以前の形式で作られた依頼です。本文をコピーして、工程ごとの権限を確認してください。':expired?(validDue?'承認の受付期限が切れました。':'承認の受付期限を確認できません。'):block?block.text:'次の承認で、表示した送信先による実行を開始します。'}</strong></p>{hasStagePermissions&&!expired&&block?.act&&<p><button type="button" onClick={()=>void block.act()}>{block.label}</button></p>}{validDue&&<p>受付期限：{new Date(run.due).toLocaleString('ja-JP')} <ExpiryCountdown due={run.due}/></p>}</section>}<p><strong>{awaitingStatus?'承認済み・実行状況を確認中':states[run.state]??run.state}</strong> ／ {classifications[run.classification]} ／ 作成：{Number.isSafeInteger(run.createdAt)?new Date(run.createdAt).toLocaleString('ja-JP'):'時刻未記録'}</p>{run.state!=='held'&&run.reason&&<p role="status" className="notice">{visibleRunReason(run)}</p>}{normalPermissionValid&&<section className="notice"><h3>通常プロジェクトの実行</h3><p>AI の処理用フォルダと、LORD が操作する対象フォルダは別です。各工程の送信先、共有内容、操作権限は下の一覧のとおりです。この実行も承認後に開始します。</p></section>}{run.qualification&&<section className="notice"><h3>1件限定の権限テスト</h3><p>計画と実装指示は本文のみ。実装は <code>{run.qualification.file}</code> の新規作成1回、レビューは作成内容の読み取り1回に制限されます。CLI呼び出しの上限は合計6回です。</p>{draft&&<p>{run.qualificationEligible?'管理者の期限付き許可があります。承認するとこの1件で消費します。':'開始には管理PCでこの依頼専用の許可が必要です。'}</p>}</section>}{!draft&&<><h3>依頼本文</h3><pre>{run.task}</pre></>}
    <details><summary>実行ID</summary><code>{run.id}</code></details>
    <h3>{draft?'送信先と共有する内容':'工程の結果'}</h3><ol className="run-stages">{array(run.stages).map((stage,index)=><li key={index}><strong>{stageTitle(run,stage)}</strong>：{stage.label}（{stage.destination}／{stage.kind}／{stage.billing}）<p className="muted">モデル：{stage.model??'接続先の既定'}{!draft&&` ／ 状態：${stageStateText(stage)}`}</p><StagePermission stage={stage} stages={run.stages} index={index} run={run}/>{typeof stage.output==='string'&&<details open={run.state==='completed'}><summary>出力を表示</summary><pre>{stage.output}</pre></details>}</li>)}</ol>
    {run.folder&&!run.qualification&&<section className="notice"><h3>対象フォルダ</h3><p><code>{run.folder.root}/{run.folder.path}</code></p><p>{run.folderAccess==='read'?'今回の上限：各工程で読み取りまで。':'工程ごとの書き込み許可は、下の各担当の「フォルダ操作」で確認してください。'}</p></section>}
    {array(run.fileOperations).length>0&&<details open={run.state==='completed'}><summary>フォルダの操作記録（{run.fileOperations.length}件）</summary><ul>{run.fileOperations.map((operation,index)=><li key={index} ref={index===changeIndex?firstChange:undefined} tabIndex={index===changeIndex?-1:undefined}>{roles.find(([role])=>role===operation.role)?.[1]??operation.role}：{{list:'一覧を確認',read:'読み取り','write-requested':'書込要求',created:'作成',updated:'更新','mkdir-requested':'フォルダ作成要求','directory-created':'フォルダ作成','planner-record-requested':'計画書の保存要求','planner-record-created':'計画書を保存','cleanup-status':'整理状況を確認',refused:'拒否された操作','write-refused':'書込を拒否','purge-trash-requested':'退避項目の完全削除要求','purged-trash':'退避項目を完全削除','clean-cargo-requested':'生成物の削除要求','cleaned-cargo':'生成物を削除',inspected:'整理対象を確認','list-complete':'一覧を全件確認','move-requested':'移動要求','rename-requested':'改名要求','trash-requested':'退避要求','delete-requested':'完全削除要求',moved:'移動',renamed:'改名',trashed:'退避',deleted:'完全削除',restored:'復元'}[operation.action]??operation.action} <code>{operation.path}</code>{operation.to&&<> → <code>{operation.to}</code></>}{operation.action==='trashed'&&operation.restoreRef&&['held','completed'].includes(run.state)&&<RestoreTrashedFile runId={run.id} operation={operation} reload={onChanged}/>}</li>)}</ul></details>}
    {error&&!draft&&<p className="notice" role="status">{error}</p>}
    {run.state==='running'&&hasStagePermissions&&!isRevoked&&<section className="notice run-revoke"><h3>この実行を停止</h3><p>承認済みの権限を失効すると、新しい操作を止めます。すでに送信した処理は完了する場合があります。{run.folderAccess==='edit'&&'停止前に行ったファイル変更は残ります。'}</p>{confirmRevoke?<div role="group" aria-label="実行停止の確認"><p><strong>この実行の承認済み権限を失効します。続けますか？</strong></p><button type="button" disabled={busy||revoking} onClick={()=>void revoke()}>{revoking?'停止中…':'権限を失効する'}</button> <button type="button" disabled={busy||revoking} onClick={()=>setConfirmRevoke(false)}>戻る</button></div>:<button type="button" disabled={busy||revoking} onClick={()=>setConfirmRevoke(true)}>停止を確認する</button>}</section>}
    {run.state==='running'&&hasStagePermissions&&isRevoked&&<p className="notice" role="status">送信済みの処理の結果を確認中です。新しい操作は停止しています。</p>}
    {draft&&<div className="approve-bar">
      {error&&<p role="alert"><strong>承認できませんでした。</strong>{error}</p>}
      {needsNewDraft?<><p>{protectedNormalDraft&&!canCopyToNewDraft?'先にOpus・Codex・Devinの担当とモデルを保存し、通常プロジェクトの実行許可を有効にしてください。許可が有効になった後、本文から新しい依頼を作成できます。':'同じ本文から新しい承認内容を作れます。送信先とモデルは現在のプロジェクト設定を使います。'}{run.folder&&'フォルダ編集の許可は引き継ぎません。'}</p>
        <button type="button" disabled={!canCopyToNewDraft||busy||approving||hasInput} onClick={()=>onReuse(run.task,!!run.goalProgress?.formal,run.goalProgress?.formal?.items)}>本文を新しい依頼の入力欄へコピー</button>
        {hasInput&&<p>入力欄に本文があります。コピーする場合は今の本文を控えて、欄を空にしてください。</p>}</>:
        <><button className="primary" disabled={!!block} onClick={approve}>{approving?'承認を送信中…':'この内容で実行を承認'}</button>
          <span className="muted">{block&&!approving?block.text:<>承認すると、AIの呼び出しが始まります。<ExpiryCountdown due={run.due}/></>}</span></>}
    </div>}
    {returnMount&&createPortal(<p><button type="button" onClick={returnToApproval}>承認内容に戻る</button></p>,returnMount)}
    </>}</div>
  </section>;
}

function RunHistory({runs,selected,choose,returnId,onReturned}){
  const [limit,setLimit]=useState(5),[now,setNow]=useState(Date.now);
  const listRef=useRef(null),focusId=useRef(null);
  useEffect(()=>{
    if(!focusId.current)return;
    const row=Array.from(listRef.current?.querySelectorAll('button[data-run]')??[]).find(el=>el.dataset.run===focusId.current);
    focusId.current=null;row?.focus();
  },[limit]);
  useEffect(()=>{
    if(!returnId||!runs||!listRef.current)return;
    const index=runs.findIndex(run=>run.id===returnId);
    if(index>=limit){setLimit(5*Math.ceil((index+1)/5));return;}
    if(runs.length){
      listRef.current.open=true;
      const row=Array.from(listRef.current.querySelectorAll('button[data-run]')).find(el=>el.dataset.run===returnId);
      (row??listRef.current.querySelector('summary'))?.focus();
    }else listRef.current.focus();
    onReturned(null);
  },[returnId,runs,limit,onReturned]);
  const nextDue=runs?.reduce((next,r)=>r.state==='draft'&&validRunDeadline(r.due)&&r.due>now?Math.min(next,r.due):next,Infinity);
  useEffect(()=>{
    if(Number.isFinite(nextDue))return watchRunDeadline(nextDue,()=>setNow(Date.now()));
  },[nextDue]);
  if(!runs)return <p role="status">実行履歴を読み込み中…</p>;
  if(!runs.length)return <p className="muted" ref={listRef} tabIndex={-1}>過去の実行はまだありません。</p>;
  return <details className="panel run-history" ref={listRef}><summary>過去の実行（{runs.length}件）</summary>
    <ul>{runs.slice(0,limit).map(run=>{
      const state=run.state==='draft'&&validRunDeadline(run.due)&&run.due<=Date.now()?'期限切れ':states[run.state]??run.state;
      const date=Number.isSafeInteger(run.createdAt)?new Date(run.createdAt).toLocaleString('ja-JP'):'時刻未記録';
      return <li key={run.id}><button type="button" data-run={run.id} aria-current={selected===run.id?'true':undefined} onClick={()=>choose(run.id)}>
        <strong>{run.taskPreview||'実行 '+run.id.slice(-8)}</strong><small>{run.state==='held'?<HeldStatus run={run}/>:state} · {date} · {run.id.slice(-8)}</small>
      </button></li>;
    })}</ul>
    {limit>=runs.length&&limit>5&&<button type="button" onClick={()=>{focusId.current=runs[0].id;setLimit(5);}}>最新5件に戻す</button>}
    {limit<runs.length&&<button type="button" onClick={()=>{focusId.current=runs[limit]?.id;setLimit(n=>n+5);}}>次の{Math.min(5,runs.length-limit)}件を表示</button>}
  </details>;
}

// Scope changes cancel obsolete reads. Refresh notifications for the same scope
// share a queue, and explicit actions invalidate results already in flight.
function useProjectReads(scope,refresh,explicitRefresh,start,onPending){
  const active=useRef(null);
  useLayoutEffect(()=>{
    const poll=start();
    active.current={scope,poll,refresh,explicitRefresh};
    onPending?.();
    return ()=>{active.current=null;poll.stop();};
  },[scope]);
  useLayoutEffect(()=>{
    const entry=active.current;
    if(entry.explicitRefresh!==explicitRefresh){onPending?.();entry.poll.request(false);}
    else if(entry.refresh!==refresh)entry.poll.request(true);
    entry.refresh=refresh;entry.explicitRefresh=explicitRefresh;
  },[scope,refresh,explicitRefresh]);
  return ()=>{
    if(active.current?.scope!==scope)return;
    onPending?.();active.current.poll.request(false);
  };
}

function ProjectSettings({project,connections,normalPermissionsReady,busy,onSaved,modelsRef,permissionRef}){
  const provider=id=>connections.find(c=>c.id===id);
  return <div className="project-controls">
    <section className="panel">
      <h2>プロジェクト設定 <small>{project.name}</small></h2>
      <p>{classifications[project.classification]??project.classification} ／ プロジェクトの許可先：{project.allowed.map(id=>provider(id)?.label??id).join('、')||'未設定'}</p>
      <dl className="consent">{roles.filter(([role])=>Object.hasOwn(project.roles,role)).map(([role,label])=>{
        const id=project.roles[role],c=provider(id);
        const model=project.roleModels?.[role]??c?.defaultModel;
        return <div key={role}><dt>{label}</dt><dd>{c?.label??id} ／ {model?modelLabel(c,model):'接続先の既定'}
          {model&&c?.modelCatalog&&!c.models.includes(model)&&<strong>保存したモデルが候補にありません。「担当・モデル設定を変更」で選び直してください。</strong>}
          {!c||!array(c.classifications).includes(project.classification)?<strong>この公開区分への送信許可がありません</strong>:!c.available&&<strong>接続準備が必要です</strong>}
        </dd></div>;
      })}</dl>
    </section>
    <ProjectModels sectionRef={modelsRef} {...{project,connections,busy,onSaved}}/>
    <NormalPermissionSettings sectionRef={permissionRef} ready={normalPermissionsReady} {...{project,connections,busy,onSaved}}/>
    <ProjectFolderSettings {...{project,busy,onSaved}}/>
  </div>;
}

function ProjectRuns({project,goalLimits,targetRunId,system,session,connections,normalPermissionsReady,refresh,explicitRefresh,busy,onModelsSaved,onRefreshProject,startBlock,refreshStatus,modelsRef,permissionRef}){
  const [runs,setRuns]=useState(null),[selected,setSelected]=useState(targetRunId??null),[detail,setDetail]=useState(null),[error,setError]=useState(null),[creating,setCreating]=useState(false);
  const [listError,setListError]=useState(''),[detailError,setDetailError]=useState(''),[detailPending,setDetailPending]=useState(false);
  const storedDraft=useSyncExternalStore(session.subscribe,()=>session.read(project.id));
  const [folderNotice,setFolderNotice]=useState('');
  const binding=project.folder?.bindingId??null;
  const folderTrusted=project.folder?.trusted===true;
  const stageRoles=roles.filter(([role])=>Object.hasOwn(project.roles??{},role)).map(([role])=>role);
  const draft=projectDraft(storedDraft,project);
  const task=draft?.text??'',folderAccess=draft?.access??'edit';
  const taskBytes=new TextEncoder().encode(task.trim()).length;
  const plannerCanEdit=normalPermissionsReady&&!!project.normalPermissionId;
  const stageAccess=boundedStageAccess(stageRoles,folderTrusted?folderAccess:'none',draft?.stageAccess,plannerCanEdit);
  const stageFileActions=Object.fromEntries(['planner','worker'].map(role=>[role,plannerCanEdit&&stageAccess[role]==='edit'?draft?.stageFileActions?.[role]??[]:[]]));
  const hasFileActions=stageFileActions.planner.length>0||stageFileActions.worker.length>0;
  const setFileActions=(role,actions)=>session.update(project.id,{...draft,binding,stageAccess,stageFileActions:{...stageFileActions,[role]:actions}});
  const setTask=text=>session.update(project.id,{...draft,text,access:folderAccess,binding,stageAccess});
  const setFolderAccess=access=>session.update(project.id,{...draft,access,binding,stageFileActions:access==='edit'?stageFileActions:{planner:[],worker:[]},stageAccess:boundedStageAccess(stageRoles,folderTrusted?access:'none',stageAccess,plannerCanEdit)});
  const setStageAccess=(role,access)=>session.update(project.id,{...draft,access:folderAccess,binding,stageFileActions:access==='edit'?stageFileActions:{...stageFileActions,[role]:[]},stageAccess:{...stageAccess,[role]:access}});
  useEffect(()=>{
    if(session.read(project.id)!==storedDraft)return;
    if(draft===storedDraft)return;
    session.update(project.id,draft);
    if(storedDraft&&storedDraft.binding!==binding)setFolderNotice('対象フォルダが変わったため、すべての工程を「渡さない」に戻しました。必要な工程だけ選び直してください。');
    else if(storedDraft)setFolderNotice(binding?'担当または権限の設定が更新されました。工程ごとのフォルダ権限を確認してください。':'');
  },[storedDraft,binding,project.id,session,draft]);
  const [customAccess,setCustomAccess]=useState(false),[customOpen,setCustomOpen]=useState(false),[moreOpen,setMoreOpen]=useState(false);
  const [savingDefaults,setSavingDefaults]=useState(false);
  const [defaultsNotice,setDefaultsNotice]=useState('');
  async function saveDefaults(){
    setSavingDefaults(true);setDefaultsNotice('');
    try{
      const updated=await request(`orchestration/projects/${encodeURIComponent(project.id)}/access-defaults`,{body:{
        expectedFolderBinding:binding,expectedPermissionGeneration:project.permissionGeneration??0,
        previous:project.stageAccessDefaults??null,stageAccess,...(hasFileActions||project.fileActionDefaults?{stageFileActions,previousFileActions:project.fileActionDefaults??null}:{})
      }});
      onModelsSaved(updated);setDefaultsNotice('このプロジェクトの次の依頼に使う既定値を保存しました。');
    }catch(cause){setDefaultsNotice(cause.message);if(cause.status===409)onRefreshProject();}
    finally{setSavingDefaults(false);}
  }
  const inputRef=useRef(null),focusInput=useRef(false),summaryRef=useRef(null);
  const normalEnabled=typeof project.normalPermissionId==='string'&&project.normalPermissionId.length>0;
  const normalRouteMatches=normalRouteReady(project,connections);
  const normalWorkspaceReady=project.normalWorkspaceReady===true;
  const canLoop=!!goalLimits&&normalEnabled&&normalPermissionsReady&&normalRouteMatches&&stageRoles.length===4;
  const goalMode=canLoop&&draft?.goalMode===true;
  const [cleanupDraft,setCleanupDraft]=useState(null);
  const cleanupKey=JSON.stringify([project.id,binding,project.permissionGeneration,project.normalPermissionId,stageAccess.worker,stageFileActions.worker.includes('delete')]);
  const canInspectCleanup=goalMode&&folderTrusted&&stageAccess.reviewer==='read'&&stageAccess.worker!=='none';
  const cleanupSelection=canInspectCleanup&&cleanupDraft?.key===cleanupKey?cleanupDraft.value:null;
  useEffect(()=>{setCleanupDraft(null);},[cleanupKey,canInspectCleanup]);
  const reviewSelected=typeof draft?.reviewFiles==='string';
  const canCompare=goalMode&&folderTrusted&&!cleanupSelection&&!hasFileActions&&stageAccess.planner==='none'&&
    stageAccess.instructor==='none'&&stageAccess.worker==='edit'&&stageAccess.reviewer==='read';
  const selection=reviewFileSelection(draft?.reviewFiles,draft?.batchReads);
  const reviewError=reviewSelected&&!canCompare?'原文照合の権限を確認するか、照合の選択を解除してください。':selection.error;
  const formalSelected=goalMode&&typeof draft?.formalCriteria==='string';
  const formal=formalSelected?formalCriteriaInput(draft.formalCriteria):{};
  const formalError=formalSelected&&reviewSelected?'正式な完了条件と原文照合は、どちらか一方を選択してください。':formal.error;
  const strictFunding=draft?.fundingMode==='included-only',usesMore=reviewSelected||!!cleanupSelection||strictFunding;
  // Opens for a kept choice, but never closes under the person using it.
  useEffect(()=>{if(usesMore)setMoreOpen(true);},[usesMore]);
  const setReviewFiles=reviewFiles=>session.update(project.id,{...draft,reviewFiles,batchReads:false,binding,stageAccess});
  const callOptions=array(goalLimits?.callOptions);
  const selectedMaxCalls=callOptions.includes(draft?.goalMaxCalls)?draft.goalMaxCalls:goalLimits?.maxCalls;
  const composeGuidance=projectStartGuidance(system,{qualificationEligible:normalEnabled&&normalWorkspaceReady,normalPermissionsReady,normalEnabled,normalRouteMatches,normalWorkspaceReady});
  function openSetting(target){
    const panel=target==='models'?modelsRef.current:permissionRef.current;
    const folded=panel?.closest('details');if(folded)folded.open=true;
    panel?.scrollIntoView({block:'start'});panel?.focus();
  }
  function reuse(text,keepGoal=false,formalItems){
    if(task.length||busy||creating)return;
    session.update(project.id,{...draft,text,reviewFiles:undefined,batchReads:false,formalCriteria:formalItems?.length?formalCriteriaText(formalItems):undefined,...(keepGoal?{goalMode:true}:{}),access:'read',stageFileActions:{planner:[],worker:[]},stageAccess:boundedStageAccess(stageRoles,'read',stageAccess)});if(targetRunId){session.projectId=project.id;location.hash='projects';}
    else{focusInput.current=true;returnToHistory();setReturnId(null);inputRef.current?.focus();}
  }
  const rereadList=useProjectReads(project.id,refresh,explicitRefresh,()=>{
    let running=array(runs).some(run=>run.state==='running');
    return pollProjectRuns(async(signal,background,current)=>{
      if(targetRunId)return false;
      try{
        const value=await request(`orchestration/projects/${encodeURIComponent(project.id)}/runs`,{signal});
        if(!current())return;
        const list=array(value?.runs);
        running=list.some(run=>run.state==='running');
        setListError('');setRuns(list);
      }catch(cause){
        if(!current())return;
        if([401,403,404].includes(cause.status)){running=false;setRuns(null);}
        setListError(cause.message);
      }
      return running;
    });
  });
  const rereadDetail=useProjectReads(selected,refresh,explicitRefresh,()=>{
    let running=false;
    return pollProjectRuns(async(signal,background,current)=>{
      if(!selected)return;
      try{
        const value=await request(`orchestration/runs/${encodeURIComponent(selected)}`,{signal});
        if(!current())return;
        const matches=matchesProjectRun(value,project.id,selected);
        const legacySelection=!targetRunId&&value?.id===selected&&value.projectId==null;
        if(!matches&&!legacySelection){
          running=false;setDetail(null);setDetailError('選択した実行の記録を確認できません。');
        }else{
          running=value.state==='running';setDetail(value);setDetailError('');
        }
      }catch(cause){
        if(!current())return;
        if([401,403,404].includes(cause.status)){running=false;setDetail(null);}
        setDetailError(cause.message);
      }finally{if(current())setDetailPending(false);}
      return running;
    });
  },()=>setDetailPending(!!selected));
  const [historyOrigin,setHistoryOrigin]=useState(null),[returnId,setReturnId]=useState(null);
  const headingRef=useRef(null),runPanelRef=useRef(null);
  const pendingFocus=useRef(targetRunId?{id:targetRunId,align:true}:null);
  function refreshSelectedDetail(focus=true){
    pendingFocus.current=focus&&selected?{id:selected,align:false}:null;
    rereadList();rereadDetail();
  }
  function returnToHistory(){
    pendingFocus.current=null;
    setReturnId(historyOrigin??selected);setHistoryOrigin(null);setSelected(null);setDetail(null);setDetailError('');setError(null);
  }
  useLayoutEffect(()=>{
    focusPendingProjectRun(pendingFocus,detail?.id,headingRef.current,runPanelRef.current);
  },[detail]);
  useLayoutEffect(()=>{if(!selected&&focusInput.current){focusInput.current=false;inputRef.current?.focus();}},[selected]);
  const choose=(id,fromHistory=false)=>{
    pendingFocus.current={id,align:fromHistory};
    setReturnId(null);setHistoryOrigin(fromHistory?id:null);setError(null);setDetailError('');
    setDetailPending(true);setDetail(null);setSelected(id);if(id===selected)rereadDetail();
  };
  const create=async event=>{event.preventDefault();setError(null);if(reviewError||formalError)return setError(reviewError||formalError);if(!task.trim())return setError('実行する内容を入力してください。');if(taskBytes>6000)return setError('本文を6000バイト以内に短くしてください。');setCreating(true);try{const value=await request(`orchestration/projects/${encodeURIComponent(project.id)}/runs`,{body:{task:task.trim(),...spendingRequest(draft,project,connections),...(cleanupSelection?{cleanupSelection}:{}),...(selection.paths?{reviewBaseline:selection}:{}),...(formal.items?{formalCriteria:formal.items}:{}),...(goalMode?{goalMode:true,...(callOptions.length?{goalMaxCalls:selectedMaxCalls}:{})}:{}),expectedFolderBinding:binding,expectedPermissionGeneration:project.permissionGeneration??0,...(folderTrusted?{folderAccess,stageAccess,...(hasFileActions?{stageFileActions}:{})}:{})}});if(typeof value?.id!=='string')throw Error('作成結果を確認できませんでした。');session.clearTextIfCurrent(project.id,draft,projectDraft(undefined,project));setCleanupDraft(null);rereadList();choose(value.id);}catch(cause){setError(cause.message);if(cause.status===409)onRefreshProject();}finally{setCreating(false);}};
  const runPanel=<div ref={runPanelRef}>{error&&(selected||targetRunId)&&<p className="notice" role="status">{error}</p>}{listError&&<p role="status" className="notice">実行履歴を更新できませんでした。{listError} <button onClick={rereadList}>履歴を再取得</button></p>}{selected&&detailError&&<p role="status" className="notice">実行詳細を更新できませんでした。{detail&&'前回取得した記録を表示しています。'}{detailError} <button onClick={refreshSelectedDetail}>実行詳細を再取得</button></p>}{selected&&!targetRunId&&<button type="button" className="return-list" onClick={returnToHistory}>‹ 依頼の作成と履歴に戻る</button>}{selected&&!targetRunId&&detail?.id!==selected&&!detailError&&<p role="status">実行を読み込み中…</p>}<RunDetail projectId={project.id} onReuse={reuse} hasInput={task.length>0} startBlock={projectStartBlock(system,{qualificationEligible:detail?.id===selected&&(detail?.qualificationEligible===true||(typeof project.normalPermissionId==='string'&&project.normalPermissionId.length>0&&detail?.normalPermissionEligible===true&&detail?.normalPermissionId===project.normalPermissionId))})} refreshStatus={refreshStatus} headingRef={headingRef} connections={connections} normalPermissionId={project.normalPermissionId} normalPermissionReady={normalPermissionsReady&&project.normalWorkspaceReady===true} key={selected} run={detail?.id===selected?detail:null} busy={busy||detailPending||!!detailError} onChanged={refreshSelectedDetail}/></div>;
  if(targetRunId)return <>{!detail&&!detailError&&<p role="status">実行を読み込み中…</p>}{runPanel}</>;
  const preset=currentPreset({stageAccess,stageFileActions},stageRoles);
  const shownPreset=customAccess?'custom':preset;
  const sameActions=role=>[...stageFileActions[role]].sort().join()===[...(project.fileActionDefaults?.[role]??[])].sort().join();
  const usesDefaults=!!project.stageAccessDefaults&&stageRoles.every(role=>stageAccess[role]===project.stageAccessDefaults[role])&&sameActions('planner')&&sameActions('worker');
  const choosePreset=next=>{
    setCustomAccess(next==='custom');setCustomOpen(next==='custom');if(next==='custom')return;
    const value=presetAccess(next,stageRoles);
    session.update(project.id,{...draft,binding,access:value.access,stageFileActions:value.stageFileActions,stageAccess:boundedStageAccess(stageRoles,value.access,value.stageAccess,plannerCanEdit)});
  };
  const summary=requestSummary({trusted:folderTrusted,stageAccess,stageFileActions,goalMode,maxCalls:selectedMaxCalls,strict:strictFunding,closed:project.classification==='closed',cleanup:cleanupSelection,
    recipients:stageRoles.map(role=>connections.find(c=>c.id===project.roles[role])?.label??project.roles[role])});
  const moreOptions=canInspectCleanup||(goalMode&&folderTrusted)||reviewSelected||normalEnabled||strictFunding;
  return <>
    <div hidden={!!selected}>
    <form className="panel start request-form" onSubmit={create}><h2>新しい依頼</h2>
    {folderNotice&&<p role="status">{folderNotice}</p>}{composeGuidance&&<div className="notice" role="status"><p>{composeGuidance.message} 承認内容は先に作成できます。</p>{composeGuidance.target?<button type="button" onClick={()=>openSetting(composeGuidance.target)}>{composeGuidance.target==='models'?'担当・モデル設定を開く':'通常実行の許可を開く'}</button>:<><a href="#system" target="_blank" rel="noopener noreferrer">システム管理を別のタブで確認</a> <button type="button" onClick={refreshStatus}>状態を再取得</button></>}</div>}
    <label>実行したい内容<textarea ref={inputRef} rows={7} value={task} onChange={event=>setTask(event.target.value)} aria-describedby="request-size" placeholder={'例：README.md を読み、導入手順のわかりにくい点を3つ挙げてください。\n目的・対象のファイル・してほしくないことを書くと、伝わりやすくなります。'}/></label>
    <p id="request-size" className="muted request-size" data-over={taskBytes>6000||undefined}>{taskBytes>4500||!task?`${taskBytes} / 6000 バイト（日本語は約2,000文字まで）`:`あと約${Math.floor((6000-taskBytes)/3).toLocaleString('ja-JP')}文字`}</p>
    {canLoop&&<section className="request-block" aria-label="進め方">
      <label className="check"><input type="checkbox" checked={goalMode} onChange={event=>session.update(project.id,{...draft,goalMode:event.target.checked})}/>ゴールまで進める</label>
      <p className="muted">{goalMode?`レビューで不合格なら、直して再レビューします（最大${goalLimits.maxRounds}周・24時間）。判断が必要なときや進展がないときは止まります。`:'オンにすると、レビューで不合格のときに自動で直して再レビューします。'}</p>
      {goalMode&&callOptions.length>0&&<label className="inline-choice">AIの呼び出し上限<select value={selectedMaxCalls} onChange={event=>session.update(project.id,{...draft,goalMaxCalls:Number(event.target.value)})}>{callOptions.map(count=><option key={count} value={count}>{count}回</option>)}</select></label>}
      {goalMode&&<>
        <label className="check"><input type="checkbox" checked={formalSelected} disabled={creating}
          onChange={event=>session.update(project.id,{...draft,formalCriteria:event.target.checked?'':undefined})}/>完了条件を固定する</label>
        {!formalSelected&&<p className="muted">合格の基準を自分で決めたいときに使います。</p>}
        {formalSelected&&<>
          <label>正式な完了条件（1行に1件、最大12件）<textarea rows={4} disabled={creating} value={draft.formalCriteria}
            onChange={event=>session.update(project.id,{...draft,formalCriteria:event.target.value})} placeholder={'C1 基準値を出典付きで確定する\nC2 [前提 C1] 基準値に合わせて修正する\nC3 [保留] 本番で確認する'}/></label>
          <p className="muted">「C1 達成したいこと」の形で書きます。レビューはこの文で合否を決めます。[前提 C1] は C1 の合格後に着手、[保留]・[対象外] は合否に数えません。</p>
          {formalError&&<p role="status">{formalError}</p>}
        </>}
      </>}
    </section>}
    {folderTrusted&&<fieldset className="request-block"><legend>フォルダで許可すること</legend>
      <div className="preset-choices">{accessPresets.map(([id,name,description])=><button type="button" key={id} className="preset" aria-pressed={shownPreset===id} onClick={()=>choosePreset(id)}>
        <strong>{name}</strong><small>{description}</small></button>)}</div>
      {shownPreset==='custom'&&<details className="custom-access" open={customOpen} onToggle={event=>{setCustomOpen(event.currentTarget.open);if(event.currentTarget.open)setCustomAccess(true);}}><summary>担当ごとの設定{usesDefaults?'（保存済みの既定）':''}</summary>
        <label className="check"><input type="radio" name="folder-access" checked={folderAccess==='edit'} onChange={()=>setFolderAccess('edit')}/>{plannerCanEdit?'計画・実装の書き込みを選択可':'実装の書き込みを選択可'}</label><label className="check"><input type="radio" name="folder-access" checked={folderAccess==='read'} onChange={()=>setFolderAccess('read')}/>全工程を読み取りまでに制限</label>
        <div className="stage-access"><h3>工程ごとのフォルダ権限</h3>{stageRoles.map(role=>{const allowed=folderAccess==='edit'?(writableProjectRole(role,plannerCanEdit)?['none','read','edit']:['none','read']):['none','read'];return <label key={role}>{roleLabel(role)}<select aria-label={`${roleLabel(role)}のフォルダ権限`} value={stageAccess[role]} onChange={event=>setStageAccess(role,event.target.value)}><option value="none">渡さない</option><option value="read">読み取り</option>{allowed.includes('edit')&&<option value="edit">読み取り・作成・更新</option>}</select></label>;})}</div>
        {plannerCanEdit&&['planner','worker'].some(role=>stageAccess[role]==='edit')&&<details><summary>移動・改名・削除の許可{hasFileActions?'（選択あり）':''}</summary>
          <p>選んだ操作を、承認後に対象フォルダ内のファイル・フォルダに実行できます。</p>
          {['planner','worker'].filter(role=>stageAccess[role]==='edit').map(role=><FileActionChoices key={role} role={role} label={roleLabel(role)} value={stageFileActions[role]} onChange={setFileActions}/>)}
        </details>}
        {stageAccess.planner==='edit'&&<p className="muted">計画書は <code>docs/lord-plans/</code> に依頼ごとに保存されます。計画担当は、ほかのファイルも作成・更新できます。</p>}
      </details>}
      <p className="save-default"><button type="button" disabled={busy||savingDefaults||creating} onClick={saveDefaults}>この許可を次回からの既定にする</button>{defaultsNotice&&<span role="status">{defaultsNotice}</span>}</p>
    </fieldset>}{project.folder&&!folderTrusted&&<p className="notice">このフォルダは未信頼のため、今回の実行には渡しません。フォルダ設定で信頼すると利用できます。</p>}
    {moreOptions&&<details className="request-block more-options" open={moreOpen} onToggle={event=>setMoreOpen(event.currentTarget.open)}><summary>詳しい設定（費用・整理・ファイルの比較）</summary>
    {(normalEnabled||strictFunding)&&<ProjectSpending project={project} connections={connections} value={draft} onChange={value=>session.update(project.id,{...draft,...value,binding,stageAccess})}/>}
    {canInspectCleanup&&<CleanupChoices key={cleanupKey} projectId={project.id} value={cleanupSelection} onChange={value=>setCleanupDraft({key:cleanupKey,value})} canEdit={stageAccess.worker==='edit'} canDelete={stageFileActions.worker.includes('delete')}/>}
    {(goalMode&&folderTrusted||reviewSelected)&&<fieldset>
      <legend>独立レビューの原文照合</legend>
      <label className="check"><input type="checkbox" checked={reviewSelected} disabled={creating||!reviewSelected&&!canCompare}
        onChange={event=>setReviewFiles(event.target.checked?'':undefined)}/>指定ファイルの作業前後を比較する</label>
      {!canCompare&&<p className="muted">ゴールまで進める依頼で、計画・実装指示は権限なし、実装は編集、レビューは読み取りに設定してください。整理や移動・削除などの追加操作とは併用できません。</p>}
      {reviewSelected&&<>
        <label>既存ファイルの相対パス（1行に1件、最大32件）<textarea rows={3} disabled={creating}
          value={draft.reviewFiles} onChange={event=>setReviewFiles(event.target.value)} placeholder="src/example.mjs"/></label>
        <label className="check"><input type="checkbox" checked={draft.batchReads===true} disabled={creating||!canCompare}
          onChange={event=>session.update(project.id,{...draft,batchReads:event.target.checked,binding,stageAccess})}/>指定ファイルの全文と一覧を一括で渡す</label>
        {draft.batchReads&&<p className="muted">実装担当には作業前と書き込み後に毎回、レビュー担当には別途、現物を取得して渡します。48 KiBを超える場合や一覧が複数ページの場合は個別読取に戻ります。</p>}
        <p className="muted">指定したファイルだけを更新できます。レビューに全文・差分と上位フォルダ直下の名前・種類を共有します。資料の上限は48 KiBです。次の画面で共有範囲を確認できます。</p>
        {reviewError&&<p role="status">{reviewError}</p>}
      </>}
    </fieldset>}
    </details>}
    <section className="request-summary" aria-label="この依頼で許可すること"><h3 ref={summaryRef} tabIndex={-1}>この依頼で許可すること</h3>
      <ul>{summary.map(row=><li key={row.text} data-tone={row.tone}>{row.text}</li>)}</ul>
      {hasFileActions&&<button type="button" onClick={()=>{summaryRef.current?.focus();session.update(project.id,{...draft,binding,stageAccess,stageFileActions:{planner:[],worker:[]}});}}>移動・削除の許可を、この依頼では外す</button>}</section>
    {error&&!selected&&<p className="notice" role="alert"><strong>確認画面を作れませんでした。</strong>{error}</p>}
    <div className="request-submit"><button className="primary" disabled={busy||creating||!task.trim()||taskBytes>6000||!!reviewError||!!formalError}>{creating?'作成中…':'確認画面へ進む'}</button>
      <span className="muted">{taskBytes>6000?'本文を6000バイト以内に短くしてください。':!task.trim()?'実行したい内容を入力してください。':formalError||reviewError||'まだ実行されません。次の画面で確認してから承認します。'}</span></div></form>
    <RunHistory runs={runs} selected={selected} choose={id=>choose(id,true)} returnId={returnId} onReturned={setReturnId}/>
    </div>
    {(selected||listError)&&runPanel}
  </>;
}

function FoldedSettings({startOpen,roleNames,children}){
  const [open,setOpen]=useState(startOpen);
  return <details className="panel project-settings" open={open} onToggle={event=>{if(event.target===event.currentTarget)setOpen(event.currentTarget.open);}}><summary>プロジェクト設定　<small className="muted">{roleNames}</small></summary>{children}</details>;
}

export function ProjectOrchestration({fromHome=false,targetProjectId,targetRunId,session,refresh,explicitRefresh=0,busy,system,refreshStatus}){
  const modelsRef=useRef(null),permissionRef=useRef(null);
  const [data,setData]=useState(null),[error,setError]=useState(null),[projectId,selectProject]=useState(()=>session.projectId),[generation,setGeneration]=useState(0);
  const preferences=useProjectOrder(),[projectQuery,setProjectQuery]=useState('');
  const setProjectId=id=>{
    if(id&&id!=='new')preferences.update(id,'open');
    session.projectId=id==='new'?null:id;selectProject(id);
  };
  const reload=()=>setGeneration(current=>current+1);
  const [catalogPending,setCatalogPending]=useState(false);
  const explicit=explicitRefresh+generation;
  useProjectReads('catalog',refresh,explicit,()=>pollProjectRuns(async(signal,background,current)=>{
    try{
      const value=await request('orchestration',{signal});
      if(!current())return;
      setError(null);setData(catalogShape(value));
    }catch(cause){
      if(!current())return;
      if([401,403].includes(cause.status))setData(null);
      setError(cause.message);
    }finally{if(current())setCatalogPending(false);}
  }),()=>setCatalogPending(true));
  if(error&&!data)return <section className="panel"><h1>プロジェクト</h1><p className="notice" role="status">{error}</p><p>このLORD環境ではプロジェクト・オーケストレーションをまだ利用できない可能性があります。設定や対応状況を確認してください。</p><button onClick={reload}>再取得</button></section>;
  if(!data)return <section className="panel"><h1>プロジェクト</h1><p role="status">読み込み中…</p></section>;
  if(data.prepared===false)return <section className="panel"><h1>プロジェクト</h1><p>プロジェクト用の保存領域は準備中です。管理者に設定を依頼してください。</p><button onClick={reload}>再取得</button></section>;
  const projectSystem={...system,parallel:data.parallel};
  const selected=data.projects.find(project=>project.id===(targetProjectId??projectId));
  if(targetRunId&&!selected)return <section className="panel"><h1>指定されたプロジェクトを確認できません</h1><a href="#list">依頼一覧に戻る</a></section>;
  const creating=projectId==='new'||(!selected&&!data.projects.length);
  function updatePolicy(id,classes){
    setData(prev=>({...prev,connections:prev.connections.map(c=>c.id===id?{...c,classifications:classes}:c)}));
    reload();
  }
  const updateProject=updated=>{setData(prev=>({...prev,projects:prev.projects.map(p=>p.id===updated.id?updated:p)}));reload();};
  const updateCatalog=value=>{setError(null);setData(catalogShape(value));};
  const settings=selected&&<ProjectSettings key={selected.id} project={selected} connections={data.connections} normalPermissionsReady={data.normalPermissionsReady} busy={busy||catalogPending||!!error} onSaved={updateProject} {...{modelsRef,permissionRef}}/>;
  const roleNames=selected&&roles.filter(([role])=>Object.hasOwn(selected.roles,role)).map(([role,label])=>label+' '+(data.connections.find(c=>c.id===selected.roles[role])?.label??selected.roles[role])).join(' ／ ');
  const needsSetup=selected&&(!selected.normalPermissionId||!selected.folder?.trusted||!normalRouteReady(selected,data.connections));
  const foldedSettings=selected&&<FoldedSettings key={'settings-'+selected.id} startOpen={needsSetup} roleNames={roleNames}>{settings}</FoldedSettings>;
  const legacyProjectRuns=<ProjectRuns goalLimits={data.goalLimits} targetRunId={targetRunId} onRefreshProject={reload} system={projectSystem} session={session} startBlock={projectStartBlock(projectSystem,{qualificationEligible:!!selected?.normalPermissionId&&selected?.normalWorkspaceReady===true})} refreshStatus={refreshStatus} key={selected?.id??'legacy'} project={selected} onModelsSaved={updateProject} {...{modelsRef,permissionRef}} connections={data.connections} normalPermissionsReady={data.normalPermissionsReady} refresh={refresh} explicitRefresh={explicit} busy={busy||catalogPending||!!error}/>;
  return <div className="project-desk">{targetRunId&&<a className="return-list" href={fromHome?'#home':'#list'}>‹ {fromHome?'ホーム':'依頼一覧'}に戻る</a>}<h1>{selected?selected.name:'プロジェクト'}</h1>{error&&<p className="notice" role="status">{error} <button onClick={reload}>再取得</button></p>}
    {selected?<>{!targetRunId&&<button className="to-projects" onClick={()=>setProjectId(null)}>‹ プロジェクト一覧へ</button>}{targetRunId?<>{legacyProjectRuns}{foldedSettings}</>:<ProjectWorkspace key={selected.id} project={selected} settings={settings} foldedSettings={foldedSettings} legacy={legacyProjectRuns} onRefresh={reload}/>}</>:
      creating?<>{data.projects.length>0&&<button onClick={()=>setProjectId(null)}>‹ プロジェクト一覧へ</button>}
        <ProjectForm key="registration" connections={data.connections} busy={busy} onPolicyChange={updatePolicy} normalPermissionsReady={data.normalPermissionsReady} onReconcile={()=>{selectProject(null);reload();}} onCreated={project=>{
          setData(prev=>({...prev,projects:[project,...prev.projects.filter(p=>p.id!==project.id)]}));setProjectQuery('');setProjectId(project.id);reload();
        }}/></>:
      <ProjectDirectory projects={data.projects} classificationLabels={classifications} preferences={preferences} query={projectQuery} setQuery={setProjectQuery} open={setProjectId}/>}
    <ModelCatalog connections={data.connections} busy={busy||catalogPending} onCatalog={updateCatalog}/>
    <details id="connection-settings" className="panel project-settings"><summary>接続先の設定と送信許可</summary><ConnectionSettings connections={data.connections} busy={busy||catalogPending||!!error} onSaved={updatePolicy}/><div id="connection-settings-return"/></details>
  </div>;
}
