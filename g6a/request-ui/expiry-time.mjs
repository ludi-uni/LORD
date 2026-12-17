export const validExpiryTime=value=>Number.isSafeInteger(value)&&value>0&&Number.isFinite(new Date(value).getTime());

export function remainingSeconds(due,now=Date.now()){
  if(!validExpiryTime(due)||!Number.isFinite(now))return null;
  return Math.max(0,Math.ceil((due-now)/1000));
}

export function formatRemainingTime(due,now=Date.now()){
  if(!validExpiryTime(due)||!Number.isFinite(now))return null;
  const milliseconds=due-now;
  const seconds=remainingSeconds(due,now);
  if(seconds===0)return '期限切れ';
  if(milliseconds<60_000)return `残り ${seconds}秒`;
  const minutes=Math.ceil(seconds/60);
  if(minutes<60)return `残り ${minutes}分`;
  const hours=Math.floor(minutes/60),rest=minutes%60;
  if(hours<24)return `残り ${hours}時間${rest?` ${rest}分`:''}`;
  const days=Math.floor(hours/24),restHours=hours%24;
  return `残り ${days}日${restHours?` ${restHours}時間`:''}`;
}

export function nextExpiryUpdateDelay(due,now=Date.now()){
  const seconds=remainingSeconds(due,now);
  if(seconds===null||seconds===0)return null;
  return Math.min(1000,Math.max(1,due-now));
}

export function draftDeadline(state, due, now = Date.now()) {
  if (state !== 'draft') return null;
  if (!validExpiryTime(due)) return {label: '期限を確認できません', showCountdown: false};
  if (due <= now) return {label: '期限切れ', showCountdown: false};
  return {label: '承認待ち', showCountdown: true};
}
