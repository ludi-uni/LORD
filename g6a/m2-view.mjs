export const m2Time=v=>Number.isSafeInteger(v)&&v>0;
const roles=new Set(['planner','technical-review','worker']);
const recognized=new Set(['static:started','static-result','planning:started','detailing:started','implementation:started','implementation-ended','role-ended','verification:started','verification-result','candidate-collected','launch-requested']);
const begins=new Set(['static:started','planning:started','detailing:started','implementation:started','verification:started']);
const validKinds=new Set([...recognized,'planning:accepted','detailing:accepted','implementation:accepted','plan-created','dialog-created','spec-created','held','delivered','slot-reserved','slot-acquired-by-transfer','slot-released-by-transfer','slot-released','external-unknown','settlement-evidence-recorded']);
export function projectObservation(r,now,events) {
  if(!validKinds.has(r.kind))return null;
  const event=['role-ended','verification-result'].includes(r.kind)?events?.get(Number(r.ref)):null;
  const observed=r.observed??r.at, clockValid=m2Time(observed)&&m2Time(r.at)&&observed<=r.at&&r.at<=now;
  return {seq:r.seq,kind:r.kind,observedAt:clockValid?observed:null,recordedAt:m2Time(r.at)?r.at:null,clockValid,
    ...(r.kind==='verification-result'&&typeof event?.pass==='boolean'?{pass:event.pass}:{}),
    ...(r.kind==='role-ended'&&roles.has(event?.role)?{role:event.role}:{}),source:'m2_observations'};
}
export function progressView(records,now,limits=null) {
  const steps=records.filter(r=>recognized.has(r.kind)), last=steps.at(-1);
  if(!last)return null;
  const key=last.kind.split(':')[0];
  const limit=limits&&Object.hasOwn(limits,key)&&Number.isSafeInteger(limits[key])&&limits[key]>0?limits[key]:null;
  const timeOk=steps.every((r,i)=>r.clockValid&&(!i||r.observedAt>=steps[i-1].observedAt))&&last.observedAt<=now;
  // Point observations don't establish that execution is still alive. There is no heartbeat.
  const start=begins.has(last.kind);
  return {last,stage:start?key:null,startedAt:start&&timeOk?last.observedAt:null,
    freshness:timeOk?'continuation-unverified':'clock-unconfirmed',livenessConfirmed:false,actionNotNeeded:false,
    exceeded:!!(timeOk&&start&&limit&&now-last.observedAt>limit),limitMS:start?limit:null};
}

export function changesView(base,now,records,derived,missingEvidence) {
  const changes=[];
  let uncertainty=missingEvidence||now<base.at;
  for(const r of records) {
    if(r.seq<=base.watermark)continue;
    if(!r.clockValid||r.observedAt<base.at) {uncertainty=true;continue;}
    changes.push(r);
  }
  for(const d of derived) if(d.observedAt>base.at&&d.observedAt<=now) changes.push(d);
  changes.sort((a,b)=>a.observedAt-b.observedAt||(a.seq??0)-(b.seq??0));
  return {baseline:{token:base.token,at:base.at},coverage:uncertainty?'partial':'recorded-only',changes,
    noChangeConfirmed:false};
}