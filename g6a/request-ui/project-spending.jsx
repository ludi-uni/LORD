import React from 'react';
import {sameChoice,spendingChoices} from './project-spending-form.mjs';

const names={planner:'計画',instructor:'実装指示',worker:'実装',reviewer:'レビュー'};
const modelName=value=>value??'接続先の既定';
const count=value=>Number.isSafeInteger(value)?value.toLocaleString('ja-JP'):'不明';
const dollars=value=>Number.isFinite(value)?value.toLocaleString('ja-JP',{maximumFractionDigits:10})+' USD':'不明';
const choiceLabel=(choice,connections)=>{
  const adapter=connections.find(c=>c.id===choice.connection);
  return [names[choice.role],adapter?.label??choice.connection,modelName(choice.model)].join(' ／ ');
};

export function ProjectSpending({project,connections,value,onChange}){
  const strict=value?.fundingMode==='included-only';
  const choices=spendingChoices(project,connections);
  const selected=choices.findIndex(x=>sameChoice(x,value?.alternative));
  const unsupported=Object.entries(project.roles).filter(([,id])=>
    !connections.some(c=>c.id===id&&c.canCheckFunding)).map(([role])=>names[role]);
  return <fieldset>
    <legend>利用枠と費用条件</legend>
    <label className="check"><input type="radio" name="funding-mode" checked={!strict}
      onChange={()=>onChange({fundingMode:'registered',alternative:undefined})}/>
      接続先の契約に従う（追加料金が発生する場合があります）</label>
    <label className="check"><input type="radio" name="funding-mode" checked={strict}
      onChange={()=>onChange({fundingMode:'included-only',alternative:undefined})}/>
      契約の利用枠のみ（既存クレジット・追加課金を許可しない）</label>
    {strict&&<>
      <p>承認後、送信前に利用資格、残りの利用枠と費用条件を確認します。確認できない工程では送信せず保留します。</p>
      {!project.normalPermissionId&&<p role="status">この条件を使うには通常実行を有効にしてください。</p>}
      {unsupported.length>0&&<p role="status">利用条件の確認に未対応の工程　{unsupported.join('、')}</p>}
      {(choices.length>0||value?.alternative)&&<>
        <label>上限に達した場合の代替候補（任意）
          <select value={selected<0?'':String(selected)} onChange={event=>onChange({
            alternative:event.target.value===''?undefined:choices[Number(event.target.value)]
          })}>
            <option value="">指定しない</option>
            {choices.map((x,i)=><option key={JSON.stringify(x)} value={String(i)}>{choiceLabel(x,connections)}</option>)}
          </select>
        </label>
        {value?.alternative&&selected<0&&<button type="button" onClick={()=>onChange({alternative:undefined})}>無効になった候補を解除</button>}
        <p className="muted">候補の利用条件だけを確認します。依頼内容は送信しません。切り替える場合は別途承認が必要です。</p>
      </>}
    </>}
  </fieldset>;
}

function SentStage({stage}){
  return <li>
    <strong>{names[stage.role]}{stage.iteration>1?'（第'+stage.iteration+'周）':''}</strong>
    <p>{stage.destination} ／ 指定 {modelName(stage.model)} ／ 接続先の報告 {stage.reportedModel??'未確認'}</p>
    <p>{stage.matchesApproval?'送信時の設定と承認内容が一致':'承認内容と照合できません'}。呼び出し {stage.calls} 回、応答 {stage.responses} 回。</p>
    <small>入力 {count(stage.inputTokens)} ／ 出力 {count(stage.outputTokens)} トークン　推定 {dollars(stage.estimatedUSD)}</small>
  </li>;
}

function CodexFailure({failure}){
  const {role,iteration,contacted,usageState,reason,inputTokens,outputTokens,cachedInputTokens}=failure;
  return <div className="notice">
    <strong>Codex　{names[role]}{iteration>1?'（第'+iteration+'周）':''}　{contacted?'応答未確認':'送信前に停止'}</strong>
    <p>{reason}</p>
    {contacted&&(usageState==='unavailable'?<p>この呼び出しの使用量は不明です。</p>:<>
      <p>{usageState==='reported'?'接続先が報告した使用量':'途中で観測した使用量（合計には含めません）'}　
        入力 {count(inputTokens)} ／ 出力 {count(outputTokens)} トークン
        {cachedInputTokens!=null&&'（入力のうちキャッシュ '+count(cachedInputTokens)+'）'}</p>
    </>)}
  </div>;
}

export function ProjectSpendingSummary({run}){
  const stats=run.spending;
  if(!stats)return null;
  const draft=run.state==='draft',strict=stats.mode==='included-only';
  const alternative=stats.alternative;
  const changes=[...new Set((run.fileOperations??[]).filter(o=>
    ['created','updated','directory-created','moved','renamed','trashed','deleted','planner-record-created','ignore-temp-completed','purged-trash','cleaned-cargo'].includes(o.action))
    .map(o=>o.to?o.path+' → '+o.to:o.path))];
  return <section aria-label="送信先と費用の確認">
    <h4>{draft?'承認する利用条件':'利用条件と実行記録'}</h4>
    <p>{run.classification==='oss'?'OSS（公開可能）':'クローズドソース（非公開）'} ／ {strict?'契約の利用枠のみ。既存クレジットと追加課金は許可しません。':'接続先の契約に従います。追加料金が発生する場合があります。'}</p>
    {strict&&draft&&<p>各呼び出しの前に利用条件を確認します。未確認の場合は送信せず保留します。</p>}
    {stats.changes.length>0&&<p role="alert">承認内容との差分　{stats.changes.join('、')}。設定を確認して新しい依頼を作成してください。</p>}
    {alternative&&<p>代替候補として確認する接続先　{names[alternative.role]} ／ {alternative.destination} ／ {modelName(alternative.model)} ／ {alternative.billing}。自動では切り替えません。</p>}
    {stats.candidate&&<p role="status">保留時に候補の利用枠を確認できました。送信するには作業状況を確認し、担当設定を変更して新しい依頼を承認してください。</p>}
    {stats.stop?.alternativeStatus&&!stats.candidate&&<p>代替候補の利用条件または現在の設定を確認できません。送信していません。</p>}
    {!draft&&<>
      <p>呼び出し {stats.calls} 回 ／ 応答 {stats.responses} 回 ／ 応答未確認 {stats.unresolved} 回{stats.emptyResponses>0&&' ／ 空の応答 '+stats.emptyResponses+' 回'}</p>
      {stats.calls>0&&<>
        <p>観測トークン　入力 {count(stats.inputTokens)} ／ 出力 {count(stats.outputTokens)}
          {stats.cachedInputTokens!=null&&'（入力のうちキャッシュ '+count(stats.cachedInputTokens)+'）'}</p>
        <p>推定料金 {dollars(stats.estimatedUSD)} ／ 確定請求額 不明</p>
      </>}
      {stats.codexFailures?.map(failure=><CodexFailure key={failure.role+'-'+failure.iteration} failure={failure}/>)}
      {stats.unknowns.map(reason=><p className="muted" key={reason}>{reason}</p>)}
      {changes.length>0&&<details><summary>操作を記録した変更（{changes.length}件）</summary>
        <ul>{changes.map(path=><li key={path}><code>{path}</code></li>)}</ul></details>}
      {stats.stages.length>0&&<details><summary>工程別の送信記録と使用量</summary>
        <ol>{stats.stages.map((stage,i)=><SentStage key={i} stage={stage}/>)}</ol>
      </details>}
    </>}
    <details><summary>依頼の版と送信範囲</summary>
      <p>依頼の照合値　<code>{run.digest}</code></p>
      <p>承認期限　{new Date(run.due).toLocaleString('ja-JP')}</p>
      <ul>{run.stages.filter(s=>!s.iteration).map(stage=><li key={stage.role}>
        <strong>{names[stage.role]}</strong>　{stage.destination} ／ {modelName(stage.model)} ／ {stage.billing}
        <p>{stage.permission?.target} ／ {stage.permission?.operations?.join('、')||'ファイル操作なし'}</p>
        <p>共有　{stage.permission?.shares?.join('、')}</p>
      </li>)}</ul>
    </details>
  </section>;
}
