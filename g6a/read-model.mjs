import {randomUUID} from 'node:crypto';
import {KIND,MARGIN} from './approval.mjs';
import {approvalInfo,hashText,parseRecord,sensitive} from './read-consent.mjs';
import {groupRequests} from './read-links.mjs';
import {withExplicit} from './read-identity.mjs';
import {manageRequest,requestManagementAvailable} from './request-management.mjs';
import {markDelivery,markResume,m2Version} from './m2-records.mjs';
import {changesView,projectObservation,progressView} from './m2-view.mjs';
import {approvalSummary,attentionFor,attemptState,boundaryState,deliveryRecords,jobState,maintenance,planState,publicEvents,specifications,state,trialSummary} from './read-status.mjs';

const campaign='g7b2-public-pure';
const ledgers=['g5b5-ledger-l1','g5b2-ledger-l2','g5b5-ledger-l3'];
const kinds=['start','worker-phase','measurement','verification','delivery-failed','integration','workspace-resource-approval','workspace-qualification','workspace-trial-hold','execution-boundary'];
export const validRecordId=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(v);
const tagged=(source,fields)=>({...fields,source});
const validTime=v=>Number.isSafeInteger(v)&&v>0;
const safeText=v=>typeof v==='string'&&!sensitive(v)?v:null;
const sha=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)?v:null;
const attentionViews=['decisions','deliveries','errors','held','other'];
const searchable=v=>typeof v==='string'?v.normalize('NFKC').toLowerCase():'';
function matchesRequestSearch(summary,query) {
  const needle=searchable(query);
  return [summary.title,summary.goal,summary.id].some(value=>searchable(value).includes(needle));
}
function attentionView(key,category) {
  if(category==='decide') return 'decisions';
  if(category==='arrived') return 'deliveries';
  if(['held','held-deadline'].includes(key)) return 'held';
  return category==='degraded'?'errors':'other';
}
function attentionEntries(status,target,also=[]) {
  return attentionFor(status,target).map(entry=>{
    const views=[...new Set([attentionView(status.key,entry.category),...also])];
    return {...entry,stateKey:status.key,view:views[0],views};
  });
}
function workspaceAttentionState(summary) {
  if(summary?.state==='held'&&summary.holdReason==='verification')return state('verification-failed','workspace-held + 独立検収の記録');
  const key={draft:'approve',approved:'awaiting-start',running:'working',held:'held',delivered:'delivered'}[summary?.state];
  return key?state(key,'normal-workspace.summary.state='+summary.state):null;
}
function index(rows,key) {
  const result=new Map();
  for (const r of rows) { const k=r[key]; if (!result.has(k)) result.set(k,[]); result.get(k).push(r); }
  return result;
}

// Scope is supplied by the host Core, not by the caller or by links in the database.
// All SQL runs on a single connection in one synchronous deferred read transaction.
export function createReadModel(db,{b3=false,trial=false,activeJob,publicPlans,archives=()=>[],validateProject=()=>false,validateDraft=()=>false,verifyOfflineBinding,offline=false,normalConsultationReady,legacyCreateBefore}={}) {
  const context=(all,observedAt)=>({all,schema:new Set(all("select name from sqlite_schema where type in ('table','trigger')").map(x=>x.name)),observedAt,b3,trial,activeJob,publicPlans,archives,validateProject,validateDraft,verifyOfflineBinding,offline,normalConsultationReady,legacyCreateBefore});
  function read(resource,opts={},workspaceSummaries) {
    let queryCount=0;
    const all=(sql,...params)=>{queryCount++;return db.prepare(sql).all(...params);};
    db.exec('BEGIN DEFERRED');
    try {
      const ctx=context(all,Date.now());
      if(['attention','requests','requests-search','detail'].includes(resource)&&workspaceSummaries)ctx.workspaceSummaries=workspaceSummaries();
      const snapshot={id:randomUUID(),observedAt:ctx.observedAt};
      const version=ctx.schema.has('m2_schema')?all('select version from m2_schema')[0]?.version??null:null;
      const identityVersion=ctx.schema.has('m3_schema')?all('select version from m3_schema')[0]?.version??null:null;
      const result=derive(ctx,resource,opts);
      return result===null?null:{schemaVersion:1,identityVersion,observationVersion:version,snapshot,...result};
    } finally {
      db.exec('ROLLBACK');
      // Optional fixture instrumentation, never a response field. Scope callbacks are measured separately.
      opts.metrics?.({queryCount});
    }
  }
  function write(resource,opts) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const ctx=context((sql,...values)=>db.prepare(sql).all(...values),Date.now());
      if(!ctx.schema.has('m2_schema')||db.prepare('select version from m2_schema').get()?.version!==m2Version) return null;
      const maintenance=resource==='maintenance-delete-empty';
      const organize=resource==='manage-request'&&['archive','restore','rename'].includes(opts.action);
      const targets=(maintenance||organize)&&requestManagementAvailable(ctx.schema)?derive(ctx,'management-targets',{}):null;
      const result=resource==='resume'?markResume(db,opts.token):
        resource==='delivery-access'&&derive(ctx,'delivery-target',opts)?markDelivery(db,opts.id,opts.digest,opts.action):
        targets?manageRequest(db,ctx,maintenance?'delete-empty':opts.action,opts,id=>targets.has(id)):null;
      if(!result)return null;
      db.exec('COMMIT');
      return result;
    } finally {if(db.isTransaction) db.exec('ROLLBACK');}
  }
  return {read,write};
}

function derive(ctx,resource,opts) {
  const {all,schema,observedAt:now,b3,trial,activeJob,publicPlans,archives,validateProject,validateDraft,verifyOfflineBinding,offline,normalConsultationReady,workspaceSummaries}=ctx;
  const rows=(table,sql,...params)=>schema.has(table)?all(sql,...params):[];
  const dialogs=rows('pureDialog','select campaign,id,created,due,project from pureDialog where campaign in (?,?) order by rowid',campaign,campaign+'-fresh')
    .map(r=>({...r,source:'pureDialog'}));
  if (b3) dialogs.push(...rows('b3Chat','select id from b3Chat order by rowid').map(r=>({...r,source:'b3Chat'})));
  const dialogById=new Map();
  for (const d of dialogs) if (validRecordId(d.id)) {
    if (dialogById.has(d.id)) dialogById.get(d.id).ambiguous=true;
    else dialogById.set(d.id,d);
  }
  const links=b3?rows('b3Contract','select id,job,rev from b3Contract'):[];
  const carries=b3?rows('b3Carry','select id,parent,rev from b3Carry'):[];
  const draftRows=b3?rows('b3Draft','select id,rev,raw,digest,source from b3Draft order by id,rev'):[];
  const drafts=index(draftRows,'id');
  const proposals=rows('pureMessage',"select d.id,m.seq+1 rev,m.proposal raw from pureMessage m join pureDialog d using(campaign) where d.campaign in (?,?) and m.reply is not null and m.proposal is not null order by m.seq",campaign,campaign+'-fresh');
  const legacyDrafts=index(proposals,'id');
  const slot=rows('slot','select a from slot where k=1')[0];
  const projectSlots=new Set(rows('orch_normal_lanes','select a from orch_normal_lanes').map(row=>row.a));
  const executing=rows('jobs',"select id from jobs where state in ('approved','running') limit 2");
  const quarantine=schema.has('r22_dialog_slot');
  const qualified=rows('attempts',"select j,count(*) n,min(state) state from attempts where j in (?,?,?) group by j",...ledgers);
  const qualifications=ledgers.map(id=>({level:ledgers.indexOf(id)+1,status:qualified.some(q=>q.j===id&&q.n===1&&q.state==='verified')?'verified':'unconfirmed',source:'attempts（既存の資格確認）'}));
  const dialogGrant=rows('jobs',"select 1 from jobs where id like 'g6e3-ledger-%' and state='draft' limit 1").length>0;
  const active=activeJob?.()??null;
  const publicInbox=b3?archives():[];
  const archiveTitles=new Map(publicInbox.map(a=>[a.j,safeText(a.displayTitle)]));
  const jobs=new Map();
  const currentIds=new Set();
  for(const j of publicPlans?.()??(active?[{...active,current:true}]:[])) if(validRecordId(j.id)){
    if(j.current)currentIds.add(j.id);
    jobs.set(j.id,{...j,access:j.current?'active':'history',contract:parseRecord(j.body)});
  }
  if (b3) for (const j of rows('b3Contract',`select jobs.id,body,approval,approvedAt,due,state from jobs join b3Contract on jobs.id=b3Contract.job
    where case when json_valid(body) then json_type(body,'$.source.parentJob') not in ('null') else 0 end order by b3Contract.rowid`)) {
    if (validRecordId(j.id)&&!jobs.has(j.id)) jobs.set(j.id,{...j,access:'amendment',contract:parseRecord(j.body)});
  }
  const successors=b3&&jobs.size?rows('plan_successors',`with recursive lineage(job) as (select value from json_each(?) union select p.predecessor from plan_successors p join lineage l on l.job=p.job)
    select p.job,p.id,p.rev,p.predecessor,p.kind,j.body,j.state,j.approval,j.approvedAt,j.due
    from plan_successors p join lineage l on l.job=p.job join jobs j on j.id=p.predecessor`,JSON.stringify([...jobs.values()].filter(j=>j.access!=='amendment').map(j=>j.id))):[];
  for(const row of successors){
    links.push({id:row.id,job:row.job,rev:row.rev});
    if(validRecordId(row.predecessor)&&!jobs.has(row.predecessor))jobs.set(row.predecessor,{id:row.predecessor,body:row.body,state:row.state,approval:row.approval,approvedAt:row.approvedAt,due:row.due,access:'history',contract:parseRecord(row.body)});
  }
  for (const a of publicInbox) if (validRecordId(a.j)&&!jobs.has(a.j)) jobs.set(a.j,{id:a.j,state:'delivered',access:'archive',contract:null});
  const trialRows=trial?rows('events',`select project,seq,data from events where kind='workspace-trial-proposal' order by seq desc`)
    .flatMap(r=>{const p=parseRecord(r.data);return p?.campaign==='r26-public-edit'&&validRecordId(r.project)?[{id:r.project,seq:r.seq,review:sha(p.review),attempt:validRecordId(p.a)?p.a:null}]:[];}):[];
  const latest=trialRows[0];
  const trialIdSet=new Set(trialRows.map(x=>x.id)), trialIds=[...trialIdSet];
  const trialJobs=trialIds.length?rows('jobs',`select id,state,approval,approvedAt,due,case when id=? then body end body from jobs where id in (select value from json_each(?))`,latest.id,JSON.stringify(trialIds)):[];
  const q=trialJobs.find(x=>x.id===latest?.id);
  if (q) q.contract=parseRecord(q.body);
  const detailIds=JSON.stringify([...jobs.values()].filter(j=>j.access!=='archive').map(j=>j.id).concat(q?[q.id]:[]));
  const inbox=index(rows('inbox','select j,kind,digest from inbox where j in (select value from json_each(?))',JSON.stringify([...jobs.keys(),...trialIds])),'j');
  const attemptRows=rows('attempts',`select a,j,state from attempts where state='unknown' or j in (select value from json_each(?)) or j in (select value from json_each(?))`,detailIds,JSON.stringify([...dialogById.keys(),campaign]));
  const attempts=index(attemptRows,'j');
  const ownAttempts=new Map();
  for (const m of rows('pureMessage','select d.id,m.a from pureMessage m join pureDialog d using(campaign) where d.campaign in (?,?)',campaign,campaign+'-fresh')) {
    ownAttempts.set(m.a,ownAttempts.has(m.a)?null:m.id);
  }
  const localReleases=new Map(rows('localRelease','select attempt,at from localRelease').map(x=>[x.attempt,x.at]));
  const events=index(rows('events',`select project,seq,kind,data from events where project in (select value from json_each(?)) and kind in (select value from json_each(?)) order by seq`,detailIds,JSON.stringify(kinds)),'project');
  const rawObservations=rows('m2_observations',`select * from m2_observations where
    (subject='plan' and id in (select value from json_each(?))) or
    (subject='plan' and kind='delivered' and id in (select value from json_each(?))) or
    (subject='dialog' and id in (select value from json_each(?))) or
    (subject='attempt' and id in (select value from json_each(?))) order by seq`,
    JSON.stringify([...jobs.values()].filter(j=>j.access!=='archive').map(j=>j.id).concat(q?[q.id]:[])),JSON.stringify([...jobs.keys(),...trialIds]),
    JSON.stringify([...dialogById.keys()]),JSON.stringify(attemptRows.filter(a=>jobs.get(a.j)?.access&&jobs.get(a.j).access!=='archive'||trialIdSet.has(a.j)||dialogById.has(a.j)||a.j===campaign&&dialogById.has(ownAttempts.get(a.a))).map(a=>a.a)));
  const bySubject=index(rawObservations.map(r=>({...r,key:r.subject+':'+r.id})),'key');
  const eventBySeq=new Map([...events.values()].flat().map(e=>[e.seq,{...parseRecord(e.data)}]));
  const forSubject=(subject,id)=>(bySubject.get(subject+':'+id)??[]).map(r=>projectObservation(r,now,eventBySeq)).filter(Boolean);
  const timestamp=(subject,id,kind,ref)=>{
    const record=(bySubject.get(subject+':'+id)??[]).find(r=>r.kind===kind&&(ref===undefined||ref===r.ref));
    return validTime(record?.at)&&record.at<=now?record.at:null;
  };
  const deliveryAccess=index(rows('m2_delivery_access',`select id,digest,action,at from m2_delivery_access where id in (select value from json_each(?))`,JSON.stringify([...jobs.keys(),...trialIds])),'id');
  function deliveriesFor(j,trial=false) {
    const records=deliveryRecords(j,j.access==='archive'?publicInbox.filter(x=>x.j===j.id):inbox.get(j.id)??[],events.get(j.id)??[],trial);
    return records.map(d=>{
      const access=action=>(deliveryAccess.get(d.id)??[]).find(r=>r.action===action&&r.digest===d.digest)?.at??null;
      return {...d,recordedAt:timestamp('plan',d.id,'delivered',d.digest),viewedAt:access('viewed'),confirmedAt:access('confirmed')};
    });
  }
  if(resource==='delivery-target') {
    const id=opts.id, j=jobs.get(id), t=trialJobs.find(x=>x.id===id);
    return !!(j&&deliveriesFor(j).some(d=>d.href&&d.digest===opts.digest)||t&&deliveriesFor(t,true).some(d=>d.href&&d.digest===opts.digest));
  }

  function approval(j,qualification=false) {
    const reasons=[],unverified=[],b=j.contract,kind=qualification?KIND.qualification:KIND.project;
    if (j.state!=='draft') reasons.push('not-draft');
    if (j.approval!=null) reasons.push('already-approved');
    if (!validTime(j.due)||b?.due!==j.due) reasons.push('deadline-unconfirmed');
    else if (now>=j.due-MARGIN[kind]) reasons.push('approval-expired');
    if (slot||executing.some(x=>x.id!==j.id)) reasons.push('slot-occupied');
    if (qualification) {
      if (trialJobs.some(x=>x.approval!=null)) reasons.push('trial-already-used');
      if (!latest.attempt||!latest.review||b?.revision!==1||b.projectId!==j.id) reasons.push('trial-binding-invalid');
      if (!quarantine) reasons.push('trial-quarantine-policy-unconfirmed');
      unverified.push('native-resource-review-not-recomputed');
    } else {
      if (j.access!=='active') reasons.push('not-current-project');
      if(successors.some(x=>x.job===j.id)&&attemptRows.some(a=>a.state==='unknown')) reasons.push('external-unsettled');
      if (quarantine) reasons.push('external-quarantine');
      if (qualifications.some(x=>x.status!=='verified')||!dialogGrant) reasons.push('qualification-unconfirmed');
      if (!b||b.projectId!==j.id||!validateProject(b)) reasons.push('contract-invalid');
      // Full bound() may read session logs/files; dev() reads a native executable and work area.
      if (offline&&j.access==='active'&&verifyOfflineBinding) {
        if (!verifyOfflineBinding(j)) reasons.push('source-binding-invalid');
      } else unverified.push('source-binding-not-revalidated');
      if (!offline) unverified.push('native-preflight-not-run');
    }
    const info=approvalInfo(kind,j,b,qualification?latest:null,reasons,unverified);
    if(qualification&&info.approvedAt){
      const matches=(events.get(j.id)??[]).some(event=>{
        if(event.kind!=='workspace-resource-approval')return false;
        const record=parseRecord(event.data);
        return record?.decision==='one-start-only'&&record.a===latest.attempt&&record.review===latest.review;
      });
      if(!matches)info.approvedAt=null;
    }
    return info;
  }

  let groups=groupRequests(dialogById,jobs,links,carries,drafts,legacyDrafts);
  if(schema.has('m3_schema')&&['requests','requests-search','detail','attention','changes','system','resolve-dialog','management-targets'].includes(resource)) {
    const members=rows('request_members',`select kind,record_id,request_id,evidence,recorded_at from request_members
      where (kind='dialog' and record_id in (select value from json_each(?)))
      or (kind='job' and record_id in (select value from json_each(?)))`,JSON.stringify([...dialogById.keys()]),
      JSON.stringify([...jobs.values()].filter(j=>j.access!=='archive').map(j=>j.id)));
    if(members.length) {
      const ids=JSON.stringify([...new Set(members.map(m=>m.request_id))]);
      const known=new Map(rows('requests','select id,created_at from requests where id in (select value from json_each(?))',ids).map(r=>[r.id,r.created_at]));
      const relations=rows('request_relations',`select from_id,to_id,kind,recorded_at from request_relations where from_id in (select value from json_each(?)) and to_id in (select value from json_each(?))`,ids,ids);
      groups=withExplicit(groups,dialogById,jobs,drafts,known,members,relations);
    }
  }
  if(resource==='resolve-dialog') {
    const id=groups.owner.get('dialog:'+opts.id);
    return id?{id}:null;
  }
  const summaries=new Map(), attention=[];
  const unlinked=[];
  const unknownByRequest=new Map();
  const unsettled=[];
  for (const a of attemptRows) if (a.state==='unknown') {
    const plan=jobs.get(a.j)?.access!=='archive'&&jobs.has(a.j)?a.j:null;
    const dialog=a.j===campaign?ownAttempts.get(a.a):dialogById.has(a.j)?a.j:null;
    const group=groups.owner.get(plan?'job:'+plan:dialog?'dialog:'+dialog:'');
    const visible=group||trialIdSet.has(a.j);
    const x=tagged('attempts.state',{
      ...(visible&&validRecordId(a.a)?{id:a.a}:{}),...(plan?{planId:plan}:{}),...(dialog&&group?{dialogId:dialog}:{}),
      ...(trialIdSet.has(a.j)?{trialId:a.j}:{}),state:'unknown',holdsSlot:slot?.a===a.a||projectSlots.has(a.a),
      ...(visible?{observedAt:timestamp('attempt',a.a,'external-unknown')}:{}),
      ...(visible&&localReleases.has(a.a)?{localRelease:tagged('localRelease.at',{at:validTime(localReleases.get(a.a))?localReleases.get(a.a):null})}:{})});
    if (visible) unsettled.push(x); else unlinked.push(x);
    if (group) {
      if (!unknownByRequest.has(group)) unknownByRequest.set(group,[]);
      unknownByRequest.get(group).push(x);
    }
  }

  const trialApproval=q?approval(q,true):null;
  if (resource==='approval') {
    if (opts.kind===KIND.qualification && q?.id===opts.id) return {approval:{...trialApproval,attempt:latest.attempt}};
    const j=jobs.get(opts.id);
    return opts.kind===KIND.project&&j&&j.access!=='archive'?{approval:approval(j)}:null;
  }
  const projectApprovals=[...currentIds].map(id=>approval(jobs.get(id)));
  const projectApproval=projectApprovals.length===1?projectApprovals[0]:null;
  const blockReasons=[];
  if (quarantine) blockReasons.push(tagged('sqlite_schema.r22_dialog_slot',{kind:'quarantine',reason:'external-quarantine'}));
  if (!normalConsultationReady&&(qualifications.some(x=>x.status!=='verified')||!dialogGrant)) blockReasons.push(tagged('attempts + jobs',{kind:'qualification',reason:'qualification-unconfirmed'}));
  if (slot) blockReasons.push(tagged('slot',{kind:'resource',reason:'slot-occupied'}));
  if (projectApprovals.some(p=>p.state==='draft')) {
    if(projectApprovals.some(p=>p.state==='draft'&&!p.complete)) blockReasons.push(tagged('R2.12 §1',{kind:'consent',reason:'consent-incomplete'}));
    for(const why of new Set(projectApprovals.filter(p=>p.state==='draft'&&p.compatibility).map(p=>p.compatibility))) blockReasons.push(tagged('契約版／実行プロファイル',{kind:'consent',reason:why}));
  }
  if (projectApprovals.some(p=>p.existingBoundary.status==='unknown')) blockReasons.push(tagged('承認時のみ検証される条件',{kind:'unknown',reason:'boundary-not-fully-observed'}));
  // A closed, unused B2 enrollment has no pending owner action. Keep the
  // evidence in System; this affects neither eligibility nor execution checks.
  const legacyClosed=!b3&&!trial&&!offline&&!normalConsultationReady&&!dialogs.length&&!active&&
    Number.isSafeInteger(ctx.legacyCreateBefore)&&ctx.legacyCreateBefore>0&&now>=ctx.legacyCreateBefore;
  const system={qualifications:normalConsultationReady?[]:qualifications,dialogGrant:tagged('jobs',{present:dialogGrant}),localSlot:tagged('slot',{state:slot?'occupied':'free'}),
    ...(legacyClosed?{legacyConsultationClosedAt:ctx.legacyCreateBefore}:{}),
    ...(normalConsultationReady?{normalConsultation:tagged('通常Workspaceの運用設定',{ready:normalConsultationReady()===true})}:{}),
    developmentBlocked:tagged('sqlite_schema.r22_dialog_slot',{value:quarantine}),blockReasons,
    multipleBlockers:blockReasons.length>1,unsettled,unlinkedUnknown:{count:unlinked.length,holdingSlot:unlinked.filter(x=>x.holdsSlot).length,source:'attempts.state + slot'},
    projectApproval:projectApproval&&approvalSummary(projectApproval),projectApprovals:projectApprovals.map(approvalSummary),
    trialView:q?{...trialSummary(q,latest,trialApproval,events.get(q.id)??[]),createdAt:timestamp('plan',q.id,'plan-created'),
      executionBoundary:boundaryState(publicEvents(events.get(q.id)??[],now)),observations:forSubject('plan',q.id),progress:progressView(forSubject('plan',q.id),now),deliveries:deliveriesFor(q,true)}:null,
    trialHistory:trialJobs.map(t=>({id:t.id,state:jobState(t.state),deliveries:deliveriesFor(t,true),source:'workspace-trial-proposal + jobs + inbox'})),
    maintainer:{role:null,source:'保守担当の設定記録なし'},
  };
  if (resource==='system') return {system};

  const plans=new Map();
  for (const [id,j] of jobs) {
    const ev=events.get(id)??[], a=j.access==='archive'?null:approval(j);
    const deliveries=deliveriesFor(j);
    const approvedAt=validTime(j.approvedAt)&&typeof j.body==='string'&&j.approval===hashText(id+j.body)?j.approvedAt:null;
    const observations=publicEvents(ev,now);
    const runs=(attempts.get(id)??[]).filter(x=>validRecordId(x.a)).map(x=>tagged('attempts.j',{id:x.a,state:attemptState(x.state),observations:forSubject('attempt',x.a)}));
    const records=j.access==='archive'?[]:forSubject('plan',id), progress=progressView([...records,...runs.flatMap(r=>r.observations)].sort((x,y)=>x.seq-y.seq),now,j.contract?.stageLimits);
    plans.set(id,{id,recordedState:jobState(j.state),due:validTime(j.due)?j.due:null,approvedAt,approval:a,
      createdAt:timestamp('plan',id,'plan-created'),predecessor:successors.find(x=>x.job===id)?.predecessor??null,progress,records,executionBoundary:boundaryState(observations),
      observations,runs,deliveries,publication:publicationView(j,observations,deliveries,slot),state:planState(j,a,observations,runs,deliveries,inbox.get(id)??[],now,approvedAt,progress),source:'jobs + attempts + events + inbox + m2_observations'});
  }
  if(resource==='changes') {
    const base=rows('m2_resume','select token,at,watermark from m2_resume where token=?',opts.token)[0];
    if(!base)return null;
    const visibleDeliveries=new Set([...plans.values()].flatMap(p=>p.deliveries).concat(system.trialHistory.flatMap(t=>t.deliveries)).map(d=>d.id+':'+d.digest));
    const changes=rawObservations.flatMap(r=>{
      if(r.kind==='delivered'&&!visibleDeliveries.has(r.id+':'+r.ref))return [];
      if(!['plan-created','spec-created','planning:started','detailing:started','implementation:started','verification-result','held','delivered','external-unknown'].includes(r.kind))return [];
      const ob=projectObservation(r,now,eventBySeq);
      if(!ob||r.kind==='verification-result'&&ob.pass!==false)return [];
      return [{...ob,target:{kind:r.subject,id:r.id},...(r.kind==='spec-created'?{revision:Number(r.ref.split(':')[1])||null}:{})}];
    });
    const derived=[...plans.values()].concat(q?[{...q,approvedAt:trialApproval.approvedAt,recordedState:q.state,approval:trialApproval}]:[]).flatMap(p=>{
      const until=p.approval?.items.find(i=>i.key==='acceptUntil')?.value, target={kind:'plan',id:p.id};
      return [...(validTime(p.approvedAt)?[{kind:'approved',target,observedAt:p.approvedAt,source:'jobs.approvedAt'}]:[]),
        ...(p.recordedState==='draft'&&validTime(until)?[{kind:'approval-expired',target,observedAt:until,source:'承認受付期限（導出、記録時刻ではない）'}]:[])];
    });
    return changesView(base,now,changes,derived,unlinked.length>0||unsettled.some(x=>x.observedAt===null)||[...plans.values()].some(p=>p.createdAt===null||p.progress?.freshness==='clock-unconfirmed')||draftRows.some(d=>timestamp('dialog',d.id,'spec-created','b3:'+d.rev)===null)||proposals.some(d=>timestamp('dialog',d.id,'spec-created','pure:'+d.rev)===null));
  }
  const canOrganize=g=>g.identity==='explicit'&&!g.issues.length;
  if(resource==='management-targets')return new Set(groups.requests.filter(canOrganize).map(g=>g.id));
  const managed=b3&&requestManagementAvailable(schema), displayRows=managed&&['requests','requests-search','attention','detail'].includes(resource)?new Map(all('select id,title,archived from request_display').map(row=>[row.id,row])):new Map();
  for (const g of groups.requests) {
    if (resource==='detail'&&g.id!==opts.id) continue;
    const ps=g.jobs.map(id=>plans.get(id)), us=unknownByRequest.get(g.id)??[];
    // No cross-conversation creation timestamp exists. Display the current authorized plan when present;
    // retain other plan states separately, never guess an ordering from due or UUID.
    const candidates=ps.filter(p=>currentIds.has(p.id));
    const current=candidates.length===1?candidates[0]:candidates.length===0&&ps.length===1?ps[0]:null;
    const specs=g.dialogs.flatMap(id=>specifications(id,drafts,legacyDrafts,validateDraft,resource==='detail')).map(s=>({...s,
      recordedAt:timestamp('dialog',s.dialogId,'spec-created',(s.source==='b3Draft'?'b3:':'pure:')+s.revision)}));
    const ready=!ps.length&&specs.some(s=>s.current&&s.ready);
    const base=current?.state??(ps.length>1?state('undetermined','jobs（計画順序を確定できない）'):ready?state('plan-ready','仕様の現行版'):state('consult','対話記録'));
    // The normal-workspace summary is supplied by its owner inside this same read transaction.
    // It can replace only this request's synthetic base attention, never plan history or maintenance.
    const workspace=['attention','requests','requests-search','detail'].includes(resource)&&workspaceSummaries instanceof Map?workspaceSummaries.get(g.id):null;
    const attentionBase=workspaceAttentionState(workspace)??base;
    const display=us.length?state('external-unknown','attempts.state=unknown'):base;
    const goal=current?.approval?.items.find(i=>i.key==='goal')?.value??specs.find(s=>s.current&&s.goal)?.goal??null;
    const relations=groups.relations.get(g.id)??[];
    const entries=ps.filter(p=>workspace?p.id!==workspace.id:p!==current).flatMap(p=>attentionEntries(p.state,{requestId:g.id,planId:p.id},p.recordedState==='held'?['held']:[]));
    // A held job with later failure evidence has one default row (the failure), while its recorded
    // hold remains visible through the held filter. Unknown records never acquire the error view.
    const held=(workspace?workspace.state:current?.recordedState)==='held';
    entries.push(...attentionEntries(attentionBase,{requestId:g.id,...(workspace?.id?{planId:workspace.id}:current?{planId:current.id}:{})},held?['held']:[]));
    for (const u of us) entries.push(maintenance({requestId:g.id,...u},u.holdsSlot));
    if (g.issues.length) entries.push(...attentionEntries(state('membership-unknown',g.issues),{requestId:g.id}));
    const meta=displayRows.get(g.id), title=meta?.title??safeText(workspace?.title)??goal??archiveTitles.get(current?.id)??null;
    for(const entry of entries){entry.requestLabel=meta?.title??archiveTitles.get(entry.target.planId)??title;entry.requestKey=g.id.slice(-10);
      if(entry.category==='arrived') {
        const delivery=ps.find(p=>p.id===entry.target.planId)?.deliveries[0];
        entry.deliveryStatus=delivery?.confirmedAt?'confirmed':delivery?.viewedAt?'viewed':'unconfirmed';
        if(validTime(delivery?.recordedAt))entry.deliveredAt=delivery.recordedAt;
      }}
    attention.push(...entries);
    const summary={id:g.id,identity:g.identity,title,goal,archived:meta?.archived===1,canOrganize:managed&&canOrganize(g),state:display,planCount:ps.length,currentPlanId:current?.id??null,
      conversationCount:g.dialogs.length,unsettledCount:us.length,attention:entries,source:g.source,
      relationKinds:[...new Set(relations.map(r=>r.kind))],
      ...(g.identity==='explicit'?{logicalRequestId:g.id,createdAt:g.createdAt}:{logicalRequestId:null})};
    summaries.set(g.id,summary);
    if (resource==='detail') {
      const dialogIds=JSON.stringify(g.dialogs);
      const turns=index([...(b3?rows('b3Turn','select id,seq,input,reply from b3Turn where id in (select value from json_each(?)) and reply is not null order by seq',dialogIds):[]),
        ...rows('pureMessage','select d.id,m.seq,m.input,m.reply from pureMessage m join pureDialog d using(campaign) where d.id in (select value from json_each(?)) and d.campaign in (?,?) and m.reply is not null order by m.seq',dialogIds,campaign,campaign+'-fresh')],'id');
      return {request:{...summary,conversations:g.dialogs.map(id=>{const d=dialogById.get(id);return {id,source:d.source,createdAt:d.created??timestamp('dialog',id,'dialog-created'),
        turns:(turns.get(id)??[]).map(t=>({seq:t.seq,input:safeText(t.input),reply:safeText(t.reply),recordedAt:null,source:d.source==='b3Chat'?'b3Turn':'pureMessage'}))};}),
        handovers:g.dialogs.flatMap(id=>groups.handovers.get(id)??[]),specifications:specs,plans:ps,relations,unsettled:us,membership:g.membership??[],membershipIssues:g.issues}};
    }
  }
  if (resource==='detail') return null;
  if (unlinked.length) attention.push(maintenance({system:true,count:unlinked.length},unlinked.some(x=>x.holdsSlot)));
  for (const u of unsettled) if (u.trialId) attention.push(maintenance({system:true,...u},u.holdsSlot));
  if (q?.state==='draft') attention.push(...attentionEntries(state(trialApproval.displayAllowed?'approve':'blocked','workspace-trial-proposal + 承認判定'),{trialId:q.id,approvalKind:KIND.qualification}));
  const actionable=legacyClosed?blockReasons.filter(b=>b.reason!=='qualification-unconfirmed'):blockReasons;
  if (actionable.length) attention.push(...attentionEntries(state('system-block',actionable),{system:true}));
  if (resource==='attention') {
    for (const entry of attention) if(!entry.view) Object.assign(entry,{view:'other',views:['other']});
    const ordered=attention.sort((a,b)=>a.priority-b.priority), legacy=ordered.filter(a=>a.deliveryStatus!=='confirmed');
    const selected=opts.view?ordered.filter(a=>a.views.includes(opts.view)):legacy;
    if(opts.view==='deliveries')selected.sort((a,b)=>(b.deliveredAt??0)-(a.deliveredAt??0));
    return {...page(selected,'attention',opts),
      counts:Object.fromEntries(['decide','arrived','working','unknown','degraded','maintenance','waiting'].map(k=>[k,legacy.filter(a=>a.category===k).length])),
      viewCounts:Object.fromEntries(attentionViews.map(k=>[k,ordered.filter(a=>a.views.includes(k)).length]))};
  }
  const scoped=[...summaries.values()].filter(r=>r.archived===!!opts.archived&&
    (resource!=='requests-search'||(!opts.identity||r.identity===opts.identity)&&matchesRequestSearch(r,opts.query))).sort((a,b)=>a.id.localeCompare(b.id));
  const list=page(scoped,'requests',opts);
  return {...list,...(resource==='requests-search'?{searchApplied:true}:{}),management:managed};
}

function publicationView(job,observations,deliveries,slot) {
  const v=observations.findLast(e=>e.kind==='verification');
  if(v?.pass!==true||deliveries.length)return null;
  const failed=observations.findLast(e=>e.kind==='delivery-failed');
  return {state:failed&&job.state==='held'?'not-delivered':'unconfirmed',reason:failed?.reason??null,
    localSlot:slot?(slot.a===failed?.attemptId?'held-by-this-attempt':'occupied'):'free',settlement:'not-evaluated'};
}

function page(xs,key,{offset=0,limit=50}) {
  const items=xs.slice(offset,offset+limit);
  return {[key]:items,total:xs.length,nextOffset:offset+items.length<xs.length?offset+items.length:null};
}
