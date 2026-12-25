import React from 'react';
import {goalOutcome} from './goal-outcome.mjs';
import {runOverview} from './request-form.mjs';

const marks={verified:['✓','合格'],unmet:['×','未達'],unverifiable:['？','確認できず'],pending:['・','未判定'],held:['‖','保留'],excluded:['－','対象外']};
const fileActions={created:'作成',updated:'更新',moved:'移動',renamed:'改名',trashed:'削除（復元可）',deleted:'完全削除','directory-created':'フォルダ作成',cleaned:'生成物を削除'};

// The answer first: did it pass, what is left, what changed, what to do next.
export function RunOverview({run,stageTitle,onShowChanges}){
  const view=runOverview(run),progress=run.goalProgress,outcome=goalOutcome(run);
  const active=(run.stages??[]).find(stage=>['reserved','sending'].includes(stage.state));
  const omitted=progress?.planAdjusted?.omitted??[];
  const tone=run.state==='completed'?'good':run.state==='held'?'stopped':'active';
  return <section className="run-overview" data-tone={tone} aria-label="結果のまとめ">
    {view.headline&&<p className="run-headline" role="status">{view.headline}</p>}
    {run.state==='running'&&active&&<p role="status">いま：{stageTitle(run,active)}</p>}
    {progress&&<p className="muted">レビュー {progress.iteration??0}周 ／ AIの呼び出し {progress.calls??0}{run.goalLimits?' / '+run.goalLimits.maxCalls:''}回</p>}
    {view.rows.length>0&&<ul className="condition-list">{view.rows.map(row=><li key={row.id} data-mark={row.mark}>
      <span className="condition-mark"><span aria-hidden="true">{marks[row.mark]?.[0]??'・'}</span> {marks[row.mark]?.[1]??'未判定'}</span>
      <div><details><summary>{row.id}　{Array.from(row.text).slice(0,70).join('')}{Array.from(row.text).length>70?'…':''}</summary><p>{row.text}</p></details>
        {row.cause&&<p className="condition-cause">理由：{row.cause}</p>}</div>
    </li>)}</ul>}
    {omitted.length>0&&<details><summary>計画担当が加えた条件（合否に使っていません）</summary><ul>{omitted.map(item=><li key={item.id}>{item.id}：{item.description}</li>)}</ul></details>}
    {view.files.length>0&&<><h3>変更したファイル</h3><ul className="changed-files">{view.files.map(file=><li key={file.path}><span>{fileActions[file.action]??file.action}</span> <code>{file.path}</code></li>)}</ul>
      {onShowChanges&&<button type="button" onClick={onShowChanges}>操作の記録を見る</button>}</>}
    {run.state!=='completed'&&!run.ownerQuestion&&outcome?.next&&<p className="next-step"><strong>次にすること</strong>　{outcome.next}</p>}
  </section>;
}
