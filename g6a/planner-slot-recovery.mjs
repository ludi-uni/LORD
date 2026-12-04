import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {plannerRecoveryTarget,plannerRecoveryGuardPins,plannerRecoveryOriginalHoldSql} from './planner-recovery-target.mjs';

export const plannerRecoveryVersion='LORD-planner-slot-recovery/v1';
export {plannerRecoveryTarget};
export const plannerRecoveryEvents=Object.freeze({
  prepared:'planner-slot-recovery-prepared',
  released:'planner-slot-recovery-released',
});
const originalHoldDigest=plannerRecoveryGuardPins.r22_hold_active;
const fixedGuardDigests=Object.freeze({r22_dialog_slot:plannerRecoveryGuardPins.r22_dialog_slot,r22_no_transfer:plannerRecoveryGuardPins.r22_no_transfer});
const MAX_REVIEW_MS=10*60*1000;
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const q=(c,sql,...args)=>c.q(sql,...args);
const insist=(condition,message)=>assert.ok(condition,message);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&JSON.stringify(Object.keys(value).sort())===JSON.stringify([...keys].sort());
const normalizePath=value=>String(value??'').replaceAll('/','\\').toLowerCase();
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

// Exact candidate for a separately reviewed policy transition. This module
// exports the SQL for recognition only; it never installs or removes triggers.
export const plannerRecoveryGateSql=plannerRecoveryOriginalHoldSql.replace(' BEGIN SELECT RAISE',` AND NOT (OLD.a='${plannerRecoveryTarget.attempt}' AND EXISTS (SELECT 1 FROM events e JOIN attempts a ON a.a=OLD.a AND a.j='${plannerRecoveryTarget.run}' JOIN orch_stages s ON s.attempt=a.a AND s.run='${plannerRecoveryTarget.run}' AND s.role='planner' JOIN orch_runs r ON r.id=s.run AND r.project='${plannerRecoveryTarget.project}' JOIN jobs j ON j.id=r.id WHERE e.project='${plannerRecoveryTarget.run}' AND e.kind='${plannerRecoveryEvents.released}' AND json_extract(e.data,'$.version')='${plannerRecoveryVersion}' AND json_extract(e.data,'$.attempt')='${plannerRecoveryTarget.attempt}' AND json_extract(e.data,'$.job')='${plannerRecoveryTarget.run}' AND length(json_extract(e.data,'$.reviewDigest'))=64 AND json_extract(e.data,'$.reviewDigest') NOT GLOB '*[^0-9a-f]*' AND length(json_extract(e.data,'$.snapshotDigest'))=64 AND json_extract(e.data,'$.snapshotDigest') NOT GLOB '*[^0-9a-f]*' AND length(json_extract(e.data,'$.billingDigest'))=64 AND json_extract(e.data,'$.billingDigest') NOT GLOB '*[^0-9a-f]*' AND json_extract(e.data,'$.external')='unknown' AND json_extract(e.data,'$.jobDisposition')='held' AND json_extract(e.data,'$.attemptDisposition')='unknown' AND (json_extract(e.data,'$.billingKind') IN ('provider-final','enforced-zero-cap') OR (json_extract(e.data,'$.billingKind')='owner-accepted-unknown-cost' AND length(json_extract(e.data,'$.costDecisionId'))=36 AND substr(json_extract(e.data,'$.costDecisionId'),9,1)='-' AND substr(json_extract(e.data,'$.costDecisionId'),14,1)='-' AND substr(json_extract(e.data,'$.costDecisionId'),19,1)='-' AND substr(json_extract(e.data,'$.costDecisionId'),24,1)='-' AND replace(json_extract(e.data,'$.costDecisionId'),'-','') NOT GLOB '*[^0-9a-f]*' AND json_extract(e.data,'$.costDecisionRun')='${plannerRecoveryTarget.run}' AND json_extract(e.data,'$.costDecisionAttempt')='${plannerRecoveryTarget.attempt}' AND json_extract(e.data,'$.costDecisionOwnerSid')=json_extract(e.data,'$.ownerSid') AND json_extract(e.data,'$.costDecisionSnapshotDigest')=json_extract(e.data,'$.snapshotDigest') AND json_extract(e.data,'$.costDecisionAttested')=1 AND EXISTS (SELECT 1 FROM events i WHERE i.project='${plannerRecoveryTarget.run}' AND i.kind='planner-slot-recovery-gate-installed' AND json_extract(i.data,'$.billingKind')='owner-accepted-unknown-cost' AND json_extract(i.data,'$.costDecisionId')=json_extract(e.data,'$.costDecisionId') AND json_extract(i.data,'$.costDecisionRun')=json_extract(e.data,'$.costDecisionRun') AND json_extract(i.data,'$.costDecisionAttempt')=json_extract(e.data,'$.costDecisionAttempt') AND json_extract(i.data,'$.costDecisionOwnerSid')=json_extract(e.data,'$.costDecisionOwnerSid') AND json_extract(i.data,'$.costDecisionSnapshotDigest')=json_extract(e.data,'$.costDecisionSnapshotDigest') AND json_extract(i.data,'$.costDecisionIssuedAt')=json_extract(e.data,'$.costDecisionIssuedAt') AND json_extract(i.data,'$.costDecisionAttested')=1))) AND json_extract(e.data,'$.firstBoot')<>json_extract(e.data,'$.currentBoot') AND json_extract(e.data,'$.expiresAt')-json_extract(e.data,'$.issuedAt')=${MAX_REVIEW_MS} AND json_extract(e.data,'$.releasedAt') BETWEEN json_extract(e.data,'$.issuedAt') AND json_extract(e.data,'$.expiresAt') AND EXISTS (SELECT 1 FROM events p WHERE p.seq=json_extract(e.data,'$.preparedEventSeq') AND p.project='${plannerRecoveryTarget.run}' AND p.kind='${plannerRecoveryEvents.prepared}' AND json_extract(p.data,'$.version')='${plannerRecoveryVersion}' AND json_extract(p.data,'$.attempt')='${plannerRecoveryTarget.attempt}' AND json_extract(p.data,'$.snapshotDigest')=json_extract(e.data,'$.snapshotDigest')) AND a.state='unknown' AND a.raw IS NULL AND a.proof='{}' AND a.externalRef IS NULL AND s.output IS NULL AND j.state='held' AND j.approval='${plannerRecoveryTarget.approval}' AND (SELECT count(*) FROM events x WHERE x.project='${plannerRecoveryTarget.run}' AND x.kind='${plannerRecoveryEvents.released}')=1)) BEGIN SELECT RAISE`);

function checkHost(host){
  insist(exact(host,['dbPath','dbIdentity','ownerSid','hostId','bootId','observedAt']),'Host evidence shape is invalid.');
  insist(normalizePath(host.dbPath)===normalizePath(plannerRecoveryTarget.dbPath),'Database path is not the pinned database.');
  insist(exact(host.dbIdentity,['volumeSerial','fileId'])&&String(host.dbIdentity.volumeSerial).length>0&&String(host.dbIdentity.fileId).length>0,'Stable database file identity is required.');
  insist(typeof host.ownerSid==='string'&&/^S-1-\d+(?:-\d+)+$/.test(host.ownerSid),'Current Windows owner SID is invalid.');
  insist(typeof host.hostId==='string'&&/^[a-f0-9]{64}$/i.test(host.hostId)&&uuid(host.bootId),'Host hash and boot identifier must be OS-collected.');
  insist(Number.isSafeInteger(host.observedAt)&&host.observedAt>0&&Math.abs(Date.now()-host.observedAt)<=5*60*1000,'Clock evidence is invalid or outside the allowed skew.');
  return {dbPath:normalizePath(host.dbPath),dbIdentity:{volumeSerial:String(host.dbIdentity.volumeSerial),fileId:String(host.dbIdentity.fileId)},ownerSid:host.ownerSid,hostId:host.hostId.toLowerCase(),bootId:host.bootId.toLowerCase(),observedAt:host.observedAt};
}
function checkBillingBoundary(value,approvedAt,preparedAt,ownerSid,snapshotDigest){
  insist(value&&typeof value==='object'&&!Array.isArray(value),'A separately verified billing boundary is required.');
  if(value.kind==='owner-accepted-unknown-cost'){
    const keys=['kind','run','attempt','ownerSid','snapshotDigest','decisionId','issuedAt','attestation'];
    insist(exact(value,keys),'Unknown-cost owner decision shape is invalid.');
    insist(value.run===plannerRecoveryTarget.run&&value.attempt===plannerRecoveryTarget.attempt&&value.ownerSid===ownerSid,'Unknown-cost decision is not bound to the exact run, attempt, and owner.');
    insist(value.snapshotDigest===snapshotDigest&&/^[a-f0-9]{64}$/i.test(value.snapshotDigest??''),'Unknown-cost decision is not bound to the reviewed snapshot.');
    insist(uuid(value.decisionId)&&Number.isSafeInteger(value.issuedAt)&&value.issuedAt>=preparedAt&&value.issuedAt<=Date.now()+60_000,'Unknown-cost decision identifier or issue time is invalid.');
    insist(value.attestation===`I ACCEPT UNKNOWN COST FOR ${plannerRecoveryTarget.run} / ${plannerRecoveryTarget.attempt}`,'Owner did not explicitly accept unknown cost for this exact run and attempt.');
    return {kind:value.kind,run:value.run,attempt:value.attempt,ownerSid:value.ownerSid,snapshotDigest:value.snapshotDigest.toLowerCase(),decisionId:value.decisionId.toLowerCase(),issuedAt:value.issuedAt,attestation:value.attestation};
  }
  const common=['attempt','ownerSid','kind','evidenceDigest','sourceRef','verifiedAt'];
  insist(value.attempt===plannerRecoveryTarget.attempt&&value.ownerSid===ownerSid,'Billing evidence is not bound to the exact attempt and owner.');
  insist(/^[a-f0-9]{64}$/i.test(value.evidenceDigest??'')&&typeof value.sourceRef==='string'&&value.sourceRef.trim().length>0&&Number.isSafeInteger(value.verifiedAt)&&value.verifiedAt>=preparedAt&&value.verifiedAt<=Date.now()+60_000,'Billing evidence is missing, stale, or malformed.');
  if(value.kind==='provider-final'){
    insist(exact(value,[...common,'providerStatus','usageDigest','finalAmount'])&&['completed','cancelled','failed'].includes(value.providerStatus),'Provider terminal evidence must state a final status.');
    insist(/^[a-f0-9]{64}$/i.test(value.usageDigest??'')&&typeof value.finalAmount==='string'&&/^\d+(?:\.\d{1,6})?\s+[A-Z]{3}$/.test(value.finalAmount),'Final usage and amount evidence is required.');
    return {attempt:value.attempt,ownerSid:value.ownerSid,kind:value.kind,evidenceDigest:value.evidenceDigest.toLowerCase(),sourceRef:value.sourceRef,verifiedAt:value.verifiedAt,providerStatus:value.providerStatus,usageDigest:value.usageDigest.toLowerCase(),finalAmount:value.finalAmount};
  }
  insist(value.kind==='enforced-zero-cap'&&exact(value,[...common,'control','capCurrency','maxAdditionalCost','effectiveAt','effectiveUntil','coversAttempt']),'Billing evidence must be a verified final receipt or a hard zero additional-spend cap.');
  insist(typeof value.control==='string'&&value.control.trim()&&/^[A-Z]{3}$/.test(value.capCurrency??'')&&value.maxAdditionalCost===0&&Number.isSafeInteger(value.effectiveAt)&&value.effectiveAt>0&&value.effectiveAt<=approvedAt&&(value.effectiveUntil===null||Number.isSafeInteger(value.effectiveUntil)&&value.effectiveUntil>Date.now())&&value.coversAttempt===plannerRecoveryTarget.attempt,'The spend cap does not bound the original attempt interval.');
  return {attempt:value.attempt,ownerSid:value.ownerSid,kind:value.kind,evidenceDigest:value.evidenceDigest.toLowerCase(),sourceRef:value.sourceRef,verifiedAt:value.verifiedAt,control:value.control,capCurrency:value.capCurrency,maxAdditionalCost:0,effectiveAt:value.effectiveAt,effectiveUntil:value.effectiveUntil,coversAttempt:value.coversAttempt};
}

function readSnapshot(c){
  const t=plannerRecoveryTarget;
  const run=q(c,'select r.id,r.project,r.contract,r.created,j.body,j.state,j.approval,j.approvedAt,j.approver,j.due from orch_runs r join jobs j using(id) where r.id=?',t.run);
  insist(run&&run.project===t.project&&run.state==='held'&&run.approval===t.approval&&run.approver==='paired-web-owner','Pinned approved held job changed.');
  const contract=JSON.parse(run.contract),body=JSON.parse(run.body);
  insist(hash(run.id+run.body)===t.approval&&hash(run.contract)===t.contractDigest&&body.type==='project-orchestration'&&body.project===t.project&&body.contractDigest===t.contractDigest,'Approved contract binding changed.');
  insist(contract.projectId===t.project&&typeof contract.normalPermissionId==='string'&&contract.classification==='oss'&&run.due===contract.due,'Normal project permission binding changed.');
  insist(contract.stageAccess?.planner==='none'&&contract.routes?.length===4,'Planner route or stage count changed.');
  const planner=contract.routes[0];
  insist(planner.role==='planner'&&planner.kind==='cli'&&planner.connection==='claude'&&planner.model==='opus'&&planner.destination==='Anthropic / Claude Code'&&planner.permission?.target==='なし'&&Array.isArray(planner.permission.operations)&&planner.permission.operations.length===0&&JSON.stringify(planner.permission.shares)===JSON.stringify(['依頼本文']),'Pinned planner is no longer Claude Opus TEXT ONLY with no project access.');
  insist(contract.routes[1]?.role==='instructor'&&contract.routes[2]?.role==='worker'&&contract.routes[3]?.role==='reviewer','Later-stage route order changed.');
  const project=q(c,'select data from orch_projects where id=?',t.project),normal=q(c,'select run,project,permission,contract,digest,started from orch_normal_approvals where run=?',t.run);
  insist(project&&normal&&normal.project===t.project&&normal.permission===contract.normalPermissionId&&normal.contract===run.contract&&normal.digest===t.approval&&normal.started===1,'Normal approval record changed.');
  const projectData=JSON.parse(project.data);
  insist(projectData.normalPermissionId===contract.normalPermissionId&&projectData.classification===contract.classification&&projectData.roles?.planner==='claude'&&projectData.roleModels?.planner==='opus'&&JSON.stringify(projectData.roles)===JSON.stringify(contract.projectSnapshot?.roles)&&JSON.stringify(projectData.roleModels)===JSON.stringify(contract.projectSnapshot?.roleModels)&&projectData.permissionGeneration===contract.projectSnapshot?.permissionGeneration,'Approved project preset changed.');
  const stages=c.db.prepare('select rowid,run,role,attempt,output from orch_stages where run=? order by rowid').all(t.run);
  insist(stages.length===1&&stages[0].role==='planner'&&stages[0].attempt===t.attempt&&stages[0].output===null,'Planner must be the only recorded stage and have no output.');
  const attempts=c.db.prepare('select a,j,p,state,raw,proof,externalRef from attempts where j=? order by rowid').all(t.run);
  insist(attempts.length===1&&attempts[0].a===t.attempt&&attempts[0].p==='planner'&&attempts[0].state==='unknown'&&attempts[0].raw===null&&attempts[0].proof==='{}'&&attempts[0].externalRef===null,'Exact planner attempt is not the sole unknown attempt.');
  insist(q(c,'select a from slot where k=1')?.a===t.attempt,'Exact planner attempt does not own the sole slot.');
  insist(!q(c,"select 1 from jobs where state in ('approved','running')")&&!q(c,"select 1 from attempts where state in ('reserved','sending')"),'Another active job or attempt exists.');
  insist(!q(c,'select 1 from localRelease where attempt=?',t.attempt),'This attempt has already been released.');
  insist(!q(c,'select 1 from events where project=? and kind=?',t.run,plannerRecoveryEvents.released),'This attempt was already released.');
  const triggers=c.db.prepare("select name,sql from sqlite_schema where type='trigger' order by name").all();
  const byName=Object.fromEntries(triggers.map(x=>[x.name,x.sql]));
  insist(byName.r22_dialog_slot&&byName.r22_no_transfer&&byName.r22_hold_active,'Required slot guards are missing.');
  insist(hash(byName.r22_hold_active)===originalHoldDigest||byName.r22_hold_active===plannerRecoveryGateSql,'The hold guard changed or an unknown recovery gate is installed.');
  for(const [name,digest] of Object.entries(fixedGuardDigests))insist(hash(byName[name])===digest,`Pinned ${name} guard changed.`);
  const pinnedTriggers={r22_hold_active:originalHoldDigest,...fixedGuardDigests};
  return {run:{id:run.id,project:run.project,contract:run.contract,body:run.body,approval:run.approval,approvedAt:run.approvedAt,approver:run.approver,due:run.due,state:run.state},normal:{project:normal.project,permission:normal.permission,digest:normal.digest,started:normal.started},stages,attempts,slot:t.attempt,projectDataDigest:hash(project.data),pinnedTriggers};
}
function preparedEvents(c){return c.db.prepare('select seq,kind,data,project from events where project=? and kind=? order by seq').all(plannerRecoveryTarget.run,plannerRecoveryEvents.prepared);}
function stableHostDigest(host){return hash({dbPath:host.dbPath,dbIdentity:host.dbIdentity,ownerSid:host.ownerSid,hostId:host.hostId});}
function assertPrepared(c,host,snapshot){
  const rows=preparedEvents(c);insist(rows.length===1,'Exactly one prepared audit event is required.');
  const data=JSON.parse(rows[0].data),h=checkHost(host);
  insist(data.version===plannerRecoveryVersion&&data.attempt===plannerRecoveryTarget.attempt&&data.job===plannerRecoveryTarget.run&&data.snapshotDigest===hash(snapshot)&&data.hostBindingDigest===stableHostDigest(data.host)&&Number.isSafeInteger(data.observedAt)&&rows[0].project===plannerRecoveryTarget.run,'Prepared audit event binding changed.');
  insist(h.dbPath===data.host.dbPath&&JSON.stringify(h.dbIdentity)===JSON.stringify(data.host.dbIdentity)&&h.ownerSid===data.host.ownerSid&&h.hostId===data.host.hostId&&h.bootId!==data.host.bootId&&h.observedAt>data.observedAt,'A verified new boot on the same host and DB is required.');
  return {row:rows[0],data,preparedHost:data.host};
}
function gateState(c,snapshot){
  const row=q(c,"select sql from sqlite_schema where type='trigger' and name='r22_hold_active'");
  return !!row&&row.sql===plannerRecoveryGateSql&&snapshot.pinnedTriggers.r22_hold_active===originalHoldDigest;
}
function binding(host,snapshot,prepared){
  const h=checkHost(host);
  insist(hash(snapshot)===prepared.data.snapshotDigest,'Database snapshot differs from the prepared audit.');
  insist(h.dbPath===prepared.preparedHost.dbPath&&JSON.stringify(h.dbIdentity)===JSON.stringify(prepared.preparedHost.dbIdentity)&&h.ownerSid===prepared.preparedHost.ownerSid&&h.hostId===prepared.preparedHost.hostId&&h.bootId!==prepared.preparedHost.bootId&&h.observedAt>prepared.data.observedAt,'New boot or stable machine/database binding was not proven.');
  return h;
}

export function probePlannerSlotRecovery(c,{host}){
  const h=checkHost(host),snapshot=readSnapshot(c);
  const releaseGateAvailable=gateState(c,snapshot);
  insist(preparedEvents(c).length===0,'Recovery preparation already exists.');
  return {version:plannerRecoveryVersion,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,snapshotDigest:hash(snapshot),hostBindingDigest:stableHostDigest(h),releaseGateAvailable,blockerCodes:releaseGateAvailable?[]:['distinct-release-gate-not-installed']};
}

export function plannerSlotRecoveryStatus(c,{host}){
  const h=checkHost(host),snapshot=readSnapshot(c),rows=preparedEvents(c),gate=gateState(c,snapshot);
  if(rows.length>1)return {prepared:false,releaseGateAvailable:gate,blockerCodes:['duplicate-prepared-audits']};
  if(rows.length===0)return {prepared:false,releaseGateAvailable:gate,blockerCodes:['not-prepared',...(!gate?['distinct-release-gate-not-installed']:[])]};
  let data;try{data=JSON.parse(rows[0].data)}catch{return {prepared:false,releaseGateAvailable:gate,blockerCodes:['invalid-prepared-audit']};}
  const matches=data.version===plannerRecoveryVersion&&data.attempt===plannerRecoveryTarget.attempt&&data.job===plannerRecoveryTarget.run&&data.snapshotDigest===hash(snapshot)&&data.hostBindingDigest===stableHostDigest(data.host)&&stableHostDigest(h)===data.hostBindingDigest;
  if(!matches)return {prepared:true,releaseGateAvailable:gate,blockerCodes:['prepared-binding-changed']};
  const newBoot=h.bootId!==data.host.bootId&&h.observedAt>data.observedAt;
  return {prepared:true,newBootObserved:newBoot,snapshotDigest:hash(snapshot),releaseGateAvailable:gate,blockerCodes:[...(!newBoot?['new-boot-not-proven']:[]),...(!gate?['distinct-release-gate-not-installed']:[])]};
}

export function recordPlannerRecoveryPrepared(c,{host},probe){
  const h=checkHost(host),snapshot=readSnapshot(c);
  insist(probe?.version===plannerRecoveryVersion&&probe.snapshotDigest===hash(snapshot)&&probe.hostBindingDigest===stableHostDigest(h)&&probe.attempt===plannerRecoveryTarget.attempt,'Probe is stale or bound to another host/database.');
  return c.tx(()=>{
    insist(!q(c,'select 1 from events where project=? and kind in (?,?)',plannerRecoveryTarget.run,plannerRecoveryEvents.prepared,plannerRecoveryEvents.released),'Recovery was already prepared or released.');
    insist(hash(readSnapshot(c))===probe.snapshotDigest,'State changed before preparation.');
    const data={version:plannerRecoveryVersion,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,snapshotDigest:probe.snapshotDigest,hostBindingDigest:probe.hostBindingDigest,observedAt:h.observedAt,host:{dbPath:h.dbPath,dbIdentity:h.dbIdentity,ownerSid:h.ownerSid,hostId:h.hostId,bootId:h.bootId}};
    insist(c.u('insert into events(kind,data,project) values(?,?,?)',plannerRecoveryEvents.prepared,JSON.stringify(data),plannerRecoveryTarget.run).changes===1,'Prepared audit was not recorded.');
    return {prepared:true,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,snapshotDigest:probe.snapshotDigest,observedAt:h.observedAt};
  });
}

export function reviewPlannerSlotRecovery(c,{host},billingBoundary,{now=Date.now()}={}){
  const h=checkHost(host),snapshot=readSnapshot(c),prepared=assertPrepared(c,h,snapshot),checkedHost=binding(host,snapshot,prepared);
  const billing=checkBillingBoundary(billingBoundary,snapshot.run.approvedAt,prepared.data.observedAt,checkedHost.ownerSid,hash(snapshot));
  insist(Number.isSafeInteger(now)&&Math.abs(Date.now()-now)<=60_000&&now>=checkedHost.observedAt,'Review clock is invalid.');
  const issuedAt=now,expiresAt=issuedAt+MAX_REVIEW_MS;
  const releaseGateAvailable=gateState(c,snapshot);
  const plan={version:plannerRecoveryVersion,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,snapshotDigest:hash(snapshot),preparedEventSeq:prepared.row.seq,preparedAt:prepared.data.observedAt,firstBoot:prepared.preparedHost.bootId,currentBoot:checkedHost.bootId,hostBindingDigest:hash({...checkedHost,observedAt:undefined}),billingDigest:hash(billing),billingKind:billing.kind,...(billing.kind==='owner-accepted-unknown-cost'?{costDecisionId:billing.decisionId,costDecisionRun:billing.run,costDecisionAttempt:billing.attempt,costDecisionOwnerSid:billing.ownerSid,costDecisionSnapshotDigest:billing.snapshotDigest,costDecisionIssuedAt:billing.issuedAt,costDecisionAttested:true}:{}),issuedAt,expiresAt,releaseGateAvailable};
  const reviewDigest=hash(plan);
  return {...plan,reviewDigest,applicable:plan.releaseGateAvailable,blockerCodes:plan.releaseGateAvailable?[]:['distinct-release-gate-not-installed']};
}

export function releasePlannerSlotRecovery(c,{host},billingBoundary,review,{confirmDigest,now=Date.now()}={}){
  insist(review&&review.version===plannerRecoveryVersion&&confirmDigest===review.reviewDigest,'Owner confirmation does not match this review.');
  insist(Number.isSafeInteger(now)&&now>=review.issuedAt&&now<=review.expiresAt&&review.expiresAt-review.issuedAt===MAX_REVIEW_MS,'Review confirmation is expired or invalid.');
  return c.tx(()=>{
    const h=checkHost(host),snapshot=readSnapshot(c),prepared=assertPrepared(c,h,snapshot),checkedHost=binding(host,snapshot,prepared);
    const billing=checkBillingBoundary(billingBoundary,snapshot.run.approvedAt,prepared.data.observedAt,checkedHost.ownerSid,hash(snapshot));
    if(billing.kind==='owner-accepted-unknown-cost'){
      const installed=q(c,"select data from events where project=? and kind='planner-slot-recovery-gate-installed' order by seq desc limit 1",plannerRecoveryTarget.run);
      insist(installed,'Unknown-cost decision has no installed-gate acceptance record.');
      const accepted=JSON.parse(installed.data);
      insist(accepted.billingKind===billing.kind&&accepted.costDecisionId===billing.decisionId&&accepted.costDecisionRun===billing.run&&accepted.costDecisionAttempt===billing.attempt&&accepted.costDecisionOwnerSid===billing.ownerSid&&accepted.costDecisionSnapshotDigest===billing.snapshotDigest&&accepted.costDecisionIssuedAt===billing.issuedAt&&accepted.costDecisionAttested===true&&accepted.ownerSid===billing.ownerSid,'Installed gate was accepted under a different owner decision.');
    }
    insist(hash(snapshot)===review.snapshotDigest&&hash(billing)===review.billingDigest&&hash({...checkedHost,observedAt:undefined})===review.hostBindingDigest,'Review bindings changed.');
    const plan={version:plannerRecoveryVersion,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,snapshotDigest:hash(snapshot),preparedEventSeq:prepared.row.seq,preparedAt:prepared.data.observedAt,firstBoot:prepared.preparedHost.bootId,currentBoot:checkedHost.bootId,hostBindingDigest:hash({...checkedHost,observedAt:undefined}),billingDigest:hash(billing),billingKind:billing.kind,...(billing.kind==='owner-accepted-unknown-cost'?{costDecisionId:billing.decisionId,costDecisionRun:billing.run,costDecisionAttempt:billing.attempt,costDecisionOwnerSid:billing.ownerSid,costDecisionSnapshotDigest:billing.snapshotDigest,costDecisionIssuedAt:billing.issuedAt,costDecisionAttested:true}:{}),issuedAt:review.issuedAt,expiresAt:review.expiresAt,releaseGateAvailable:gateState(c,snapshot)};
    insist(hash(plan)===review.reviewDigest&&gateState(c,snapshot),'Recovery gate or reviewed state changed.');
    const releaseRecord={version:plannerRecoveryVersion,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,reviewDigest:review.reviewDigest,snapshotDigest:review.snapshotDigest,preparedEventSeq:prepared.row.seq,preparedAt:prepared.data.observedAt,firstBoot:prepared.preparedHost.bootId,currentBoot:checkedHost.bootId,issuedAt:review.issuedAt,expiresAt:review.expiresAt,releasedAt:now,billingKind:billing.kind,billingDigest:hash(billing),...(billing.kind==='owner-accepted-unknown-cost'?{costDecisionId:billing.decisionId,costDecisionRun:billing.run,costDecisionAttempt:billing.attempt,costDecisionOwnerSid:billing.ownerSid,costDecisionSnapshotDigest:billing.snapshotDigest,costDecisionIssuedAt:billing.issuedAt,costDecisionAttested:true,ownerSid:billing.ownerSid}:{}),external:'unknown',actualSpend:billing.kind==='provider-final'?billing.finalAmount:'unknown',jobDisposition:'held',attemptDisposition:'unknown'};
    insist(c.u('insert into events(kind,data,project) values(?,?,?)',plannerRecoveryEvents.released,JSON.stringify(releaseRecord),plannerRecoveryTarget.run).changes===1,'Release audit was not appended.');
    insist(c.u('delete from slot where k=1 and a=?',plannerRecoveryTarget.attempt).changes===1,'Exact planner slot was not released.');
    insist(q(c,'select state from jobs where id=?',plannerRecoveryTarget.run)?.state==='held'&&q(c,'select state from attempts where a=?',plannerRecoveryTarget.attempt)?.state==='unknown','Recovery altered held job or unknown attempt state.');
    return {released:true,attempt:plannerRecoveryTarget.attempt,job:plannerRecoveryTarget.run,external:'unknown',actualSpend:releaseRecord.actualSpend,jobState:'held',attemptState:'unknown'};
  });
}

export const plannerRecoveryTestHooks=Object.freeze({stableHostDigestForTest:host=>stableHostDigest(checkHost(host))});
