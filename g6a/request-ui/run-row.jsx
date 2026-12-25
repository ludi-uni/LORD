import React from 'react';
import {projectRunHref} from './project-run-route.mjs';
import {holdGuidance} from './orchestration-status.mjs';
import {ExpiryCountdown} from './expiry-countdown.jsx';
import {runBadge,runGroup,runMoment,whenText} from './run-groups.mjs';

export function RunBadge({group}){
  const [icon,label]=runBadge(group);
  return <span className="run-badge" data-group={group}><span aria-hidden="true">{icon}</span> {label}</span>;
}

export function RunRow({run,onOpen,ended=false}){
  const {time,verb}=runMoment(run,ended);
  const group=runGroup(run),hold=run.state==='held'?holdGuidance(run):null;
  return <li className="run-row" data-group={group}>
    <RunBadge group={group}/>
    <div><a href={projectRunHref(run.projectId,run.id)} onClick={onOpen}>{run.taskPreview||'実行 '+run.id.slice(-10)}</a>
      <p className="muted">{run.projectName}　{verb} <time dateTime={Number.isSafeInteger(time)?new Date(time).toISOString():undefined} title={Number.isSafeInteger(time)?new Date(time).toLocaleString('ja-JP'):undefined}>{whenText(time)}</time>
        {hold&&<>　理由：{hold.label}</>}{group==='waiting'&&<>　<ExpiryCountdown due={run.due}/></>}</p></div>
  </li>;
}
