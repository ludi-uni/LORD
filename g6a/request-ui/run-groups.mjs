import {draftDeadline} from './expiry-time.mjs';

// The same groups as the server, in the order a person should act on them.
export const runGroups=[['waiting','承認待ち'],['running','実行中'],['held','停止・保留'],['completed','完了'],['expired','期限切れ']];
const badges={waiting:['◇','承認待ち'],running:['▶','実行中'],held:['Ⅱ','保留'],completed:['✓','完了'],expired:['－','期限切れ'],unknown:['？','状態未記録']};

export function runGroup(run,now=Date.now()){
  if(run?.state==='draft')return draftDeadline('draft',run.due,now)?.showCountdown?'waiting':'expired';
  if(run?.state==='approved')return 'running';
  return ['running','held','completed'].includes(run?.state)?run.state:'unknown';
}
export const runBadge=group=>badges[group]??badges.unknown;

// A withdrawn run records when it was withdrawn, not when its last call stopped.
export function runMoment(run,ended=false){
  if(!ended||!run.endedAt)return {verb:'作成',time:run.createdAt};
  return {verb:run.state!=='held'?'終了':run.revoked?'取消':'停止',time:run.endedAt};
}

export function whenText(time,now=Date.now()){
  if(!Number.isSafeInteger(time)||time<=0)return '時刻未記録';
  const date=new Date(time),today=new Date(now),day=value=>new Date(value.getFullYear(),value.getMonth(),value.getDate()).getTime();
  const days=Math.round((day(today)-day(date))/86400000),clock=date.toLocaleTimeString('ja-JP',{hour:'numeric',minute:'2-digit'});
  if(days===0){const minutes=Math.floor((now-time)/60000);return minutes<0?clock:minutes<1?'たった今':minutes<60?minutes+'分前':'今日 '+clock;}
  if(days===1)return '昨日 '+clock;
  return (date.getFullYear()===today.getFullYear()?'':date.getFullYear()+'年')+(date.getMonth()+1)+'月'+date.getDate()+'日 '+clock;
}
