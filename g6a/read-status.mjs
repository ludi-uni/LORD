import {boundaryPhases} from './execution-boundary.mjs';
import {acceptanceRecords,parseRecord,sensitive,sensitiveValue} from './read-consent.mjs';

const validTime=v=>Number.isSafeInteger(v)&&v>0;
const text=v=>typeof v==='string'&&!sensitive(v)?v:null;
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:null;
export const jobState=v=>['draft','approved','running','held','delivered','failed','rejected'].includes(v)?v:null;
export const attemptState=v=>['reserved','sending','collected','verified','rejected','unknown','working'].includes(v)?v:null;
export const state=(key,source)=>({key,source});

export function publicEvents(rows,now) {
  return rows.flatMap(e=>{
    const d=parseRecord(e.data);
    if (!d) return [];
    // No generic events.at exists. Only interpret the fields actually written by the known producers.
    const t=e.kind==='start'?d.started:['worker-phase','execution-boundary'].includes(e.kind)?d.at:null;
    const role=['planner','technical-review','worker'].includes(d.role)?d.role:null;
    const base={seq:e.seq,kind:e.kind,recordedAt:validTime(t)&&t<=now?t:null,source:'events.'+e.kind};
    if(e.kind==='execution-boundary') return boundaryPhases.includes(d.phase)&&typeof d.a==='string'?[{...base,phase:d.phase,attemptId:/^[a-zA-Z0-9_-]{1,128}$/.test(d.a)?d.a:null}]:[];
    if(e.kind==='delivery-failed')return [{...base,reason:['file-write','integrity','deadline','commit'].includes(d.reason)?d.reason:null,
      attemptId:typeof d.a==='string'&&/^[a-zA-Z0-9_-]{1,128}$/.test(d.a)?d.a:null}];
    if(e.kind==='verification') {
      if(typeof d.pass!=='boolean') return [];
      return [{...base,pass:d.pass,reason:['pass','expected-mismatch','environment-failure','permission-denied','artifact-format','abnormal-termination','unknown'].includes(d.reason)?d.reason:null,failedCriterion:/^[a-z0-9_-]{1,64}$/i.test(d.failedCriterion??'')?d.failedCriterion:null,
        digest:digest(d.digest),checks:Array.isArray(d.checks)&&d.checks.every(x=>typeof x==='boolean')?d.checks:Number.isSafeInteger(d.checks)?d.checks:null}];
    }
    if (e.kind==='workspace-resource-approval') return [{...base,review:digest(d.review),decision:d.decision==='one-start-only'?d.decision:null}];
    if (e.kind==='integration') return [{...base,digest:digest(d.digest),pass:d.verification?.pass===true}];
    if (e.kind==='workspace-qualification') return [{...base,delivery:digest(d.delivery)}];
    return [{...base,...(role?{role}:{})}];
  });
}
export function deliveryRecords(j,inbox,rows,trial=false) {
  if (j.state!=='delivered') return [];
  const ev=publicEvents(rows,0);
  return inbox.filter(i=>i.kind==='delivery'&&digest(i.digest)).flatMap(i=>{
    const p=ev.find(x=>x.kind==='integration'&&x.pass&&x.digest===i.digest);
    if(['active','history'].includes(j.access)&&!p) return [];
    // This is an inbox record, not a claim that the local file was checked. The existing
    // delivery handler still checks content hash and, where applicable, verification evidence.
    return [{id:j.id,kind:'delivery',digest:i.digest,recordedAt:null,verification:p??null,
      href:['active','archive','history'].includes(j.access)||trial?'/api/projects/'+encodeURIComponent(j.id)+'/delivery':null,source:'inbox.j + jobs.state'}];
  });
}
export function boundaryState(events) {
  const rows=events.filter(e=>e.kind==='execution-boundary'), last=rows.at(-1);
  if(!last||!last.attemptId)return null;
  const phases=new Set(rows.filter(e=>e.attemptId===last.attemptId).map(e=>e.phase));
  return {attemptId:last.attemptId,phase:last.phase,recordedAt:last.recordedAt,
    contact:phases.has('provider-contact-possible')?'possible':'unconfirmed',
    request:phases.has('terminal-observed')?'terminal-observed':phases.has('request-accepted')?'accepted':phases.has('request-intent')?'may-have-been-sent':phases.has('stopped-before-request')?'stopped-before-request':'unconfirmed',
    settlement:'not-evaluated',source:'events.execution-boundary'};
}
export function planState(j,approval,ev,runs,deliveries,inbox,now,approvedAt,progress=null) {
  const S=(key,source)=>state(key,source);
  // Unknown is presented separately for every attempt and overrides the request headline,
  // while the plan retains its underlying state and other attention items.
  const execution=boundaryState(ev);
  if(j.state==='held') {
    const v=ev.findLast(x=>x.kind==='verification');
    if(v?.pass===true&&ev.some(x=>x.kind==='delivery-failed'))return S('delivery-failed','events.delivery-failed');
    if(v?.pass===false) return S(v.reason==='environment-failure'?'verification-unavailable':'verification-failed',v.source);
    if(inbox.some(x=>x.kind==='exception'&&x.digest==='deadline')) return S('held-deadline','inbox.exception=deadline');
    if(execution?.request==='stopped-before-request')return S('stopped-before-request',execution.source);
    return S('held','jobs.state=held');
  }
  if(j.state==='delivered') return deliveries.length?S('delivered','inbox + jobs.state'):S('undetermined','納品証拠を確認できない');
  if(j.state==='draft') {
    if(approval.blockers.includes('approval-expired')) return S('expired','jobs.due + 承認受付余裕');
    return approval.displayAllowed?S('approve','承認判定'):S('blocked','承認判定');
  }
  if(j.state==='failed'||j.state==='rejected') return S('failed','jobs.state');
  if(!['running','approved'].includes(j.state)||!validTime(j.due)) return S('undetermined','jobs.state + jobs.due');
  if(now>=j.due) return S('overdue','jobs.due + snapshot.observedAt');
  if(execution?.phase==='request-intent')return S('request-unconfirmed',execution.source);
  if(execution&&['preparing','provider-contact-possible'].includes(execution.phase)) return S('preparing',execution.source);
  if(progress) {
    const key=progress.freshness==='clock-unconfirmed'?'freshness-unknown':progress.exceeded?'stage-limit-exceeded':
      progress.stage==='verification'?'verifying':progress.stage?'working':progress.last.kind==='launch-requested'?'awaiting-start':'freshness-unknown';
    return {...S(key,progress.last.source),lastObservedAt:progress.last.observedAt,actionNotNeeded:false};
  }
  const last=ev.filter(e=>['start','worker-phase','measurement','verification'].includes(e.kind)).at(-1);
  if(last?.kind==='start'&&last.recordedAt!=null) return {...S('awaiting-start',last.source),actionNotNeeded:false};
  if(last||runs.length) return S(last?.recordedAt==null?'work-time-unknown':'freshness-unknown',last?.source??'attempts（時刻なし）');
  return approvedAt?S('awaiting-start','jobs.approvedAt'):S('undetermined','承認・作業記録を確認できない');
}

const defs={
  'plan-ready':['decide',1,'仕様が計画作成の形式を満たしています。','仕様を確認する','計画の記録'],
  approve:['decide',1,'承認を待っています。','承認内容を確認する','承認または受付期限の到達'],
  expired:['decide',1,'承認受付は終了しました。過去の承認は再利用できません。','仕様を確認する','別の有効な計画（期限切れ記録は保持）'],
  delivered:['arrived',2,'納品記録があります。','納品記録を見る','納品記録の確認。確認済みかは判定しません。'],
  undetermined:['unknown',3,'状態を確定できる記録がありません。','記録を見る','根拠の確認'],
  'membership-unknown':['unknown',3,'所属または関係を確定できません。','記録を見る','矛盾のない所属根拠の確認'],
  'stopped-before-request':['degraded',4,'モデル実行要求を送る前に停止しました。承認は再利用できません。','記録を見る','停止記録の確認'],
  'request-unconfirmed':['unknown',3,'モデル実行要求を送ったか、外部側が受け付けたか確認できません。再送しません。','記録を見る','外部側の結果または保守の確認'],
  preparing:['unknown',3,'実行準備を観測しました。継続と外部接触の結果は未確認です。','記録を見る','受付・開始または停止の記録'],
  held:['unknown',3,'保留中です。理由は確定できません。','記録を見る','保留理由または終端状態の記録'],
  'held-deadline':['unknown',3,'契約の期限を理由に保留されました。','記録を見る','保留状態の確認'],
  overdue:['unknown',3,'期限を過ぎています。失敗・終了したとは限りません。','記録を見る','終了または保留の記録'],
  'work-time-unknown':['unknown',3,'作業記録の時刻が不明です。','記録を見る','時刻または終端状態の記録'],
  'freshness-unknown':['unknown',3,'記録から作業の継続や鮮度を確認できません。','記録を見る','新しい観測または終端状態の記録'],
  'stage-limit-exceeded':['unknown',3,'観測された開始から契約上の工程時間を超えました。終了や失敗は確定していません。','記録を見る','終了または保留の記録'],
  'delivery-failed':['degraded',4,'独立検収には合格しましたが、納品処理が完了しませんでした。','納品の状態を確認する','納品の記録と保守上の確認'],
  'verification-unavailable':['degraded',4,'検収環境で問題が発生し、候補を判定できませんでした。','検収記録を見る','検収環境と仕様を確認'],
  'verification-failed':['degraded',4,'独立検収で不合格になりました。候補は納品されていません。','検収記録を見る','不合格記録の確認（記録は保持）'],
  failed:['degraded',4,'実行が正常終了しなかった記録があります。','記録を見る','失敗理由の確認'],
  blocked:['waiting',5,'表示上は承認できません。','阻止理由を確認する','すべての阻止理由の解消'],
  'system-block':['waiting',5,'実行を阻む条件があります。複数ある場合はすべての確認が必要です。','システムの状態を見る','すべての阻止理由の解消'],
  working:['unknown',3,'作業開始を観測しました。その後の継続は未確認です。','記録を見る','新しい観測または終端状態の記録'],
  verifying:['unknown',3,'独立検収手続の開始を観測しました。継続や結果は未確認です。','記録を見る','検収結果または終端状態の記録'],
  'awaiting-start':['unknown',3,'承認済みですが、作業開始の記録はありません。','記録を見る','作業開始または終端状態の記録'],
};
export function attentionFor(state,target) {
  const d=defs[state.key];
  if (!d) return [];
  const [category,priority,reason,action,clearsWhen]=d;
  return [{target,category,priority,reason,action,clearsWhen,impact:reason,source:state.source}];
}
export function maintenance(target,holdsSlot) {
  return {target,category:'maintenance',priority:6,urgency:null,reason:'外部の処理結果が未確定です。保守担当の設定記録はありません。',
    impact:holdsSlot?'当該処理がローカル実行枠を保持しています。再送しません。':'当該処理はローカル実行枠を保持していません。精算済みとは限らず、再送しません。',
    action:'システムで影響と保守の案内を確認する',clearsWhen:'保守担当が外部処理の精算を確認し、正本に記録する',source:'attempts.state + slot'};
}

export const approvalSummary=a=>({kind:a.kind,id:a.id,complete:a.complete,compatibility:a.compatibility,displayAllowed:a.displayAllowed,existingBoundary:a.existingBoundary,gaps:a.gaps,blockers:a.blockers});
export function trialFields(a) {
  const v=k=>a.items.find(x=>x.key===k)?.value??null;
  const routes=v('routes'), version=v('version')?.consentVersion;
  return {routes:version&&routes?Object.fromEntries(Object.entries(routes).map(([role,x])=>[role,x.model])):routes,
    ...(version&&routes?{routeProviders:Object.fromEntries(Object.entries(routes).map(([role,x])=>[role,x.provider]))}:{}),budget:v('budget'),maxJPY:v('maxJPY'),destination:v('destination'),requirements:v('requirements'),
    classification:v('classification'),approveBy:v('acceptUntil')};
}
export function trialSummary(j,proposal,a,ev) {
  return {id:j.id,state:jobState(j.state),goal:a.items.find(x=>x.key==='goal')?.value??null,due:validTime(j.due)?j.due:null,
    attempt:proposal.attempt,approval:a,...trialFields(a),records:publicEvents(ev,0),source:'workspace-trial-proposal + jobs'};
}

export function specifications(id,drafts,legacyDrafts,validateDraft=()=>false,detail=true) {
  const versions=[[drafts.get(id)??[],'b3Draft'],[legacyDrafts.get(id)??[],'pureMessage.proposal']];
  return versions.flatMap(([rows,source])=>(detail?rows:rows.slice(-1)).map((d,i,selected)=>{
    const p=parseRecord(d.raw), b=source==='b3Draft'?p:p?.brief, current=i===selected.length-1;
    const rawCriteria=b?.criteria;
    const candidates=source==='b3Draft'&&Array.isArray(rawCriteria)?rawCriteria.map(c=>({id:c?.id,requirement:c?.requirement,required:true,
      cases:Array.isArray(c?.cases)?c.cases.map(v=>({input:v?.input,expect:v?.reject===true?{rejected:true}:v?.reject===false?deserializeExpected(v.expectedJSON):null})):null})):rawCriteria;
    const acceptance=detail?acceptanceRecords(candidates):null;
    return {dialogId:id,revision:Number.isSafeInteger(d.rev)?d.rev:null,current,recordedAt:null,
      readiness:p?'recorded':'invalid',ready:current&&!!p&&validateDraft(p,source),goal:text(p?.goal),output:text(b?.output),
      ...(detail?{requirements:Array.isArray(b?.requirements)?b.requirements.map(x=>text(x?.description)):null,
        constraints:text(p?.constraints),open:text(p?.open),acceptance:acceptance&&!sensitiveValue(acceptance)?acceptance:null}:{}),source};
  }));
}
function deserializeExpected(value) {
  if (typeof value!=='string') return null;
  try { return {out:JSON.parse(value)}; } catch { return null; }
}