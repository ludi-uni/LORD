// Narrow, one-time recovery for the pinned test planner. This does not claim
// that the provider attempt or its local process tree has been verified.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {normalRecoveryPolicyReady} from './normal-project-policy.mjs';
import {r22HoldActiveSql,pinnedRecovery} from './swe2-qualification.mjs';
import {plannerRecoveryTarget,probePlannerSlotRecovery} from './planner-slot-recovery.mjs';

const version='LORD-test-planner-slot-release/v1';
const eventKind='planner-test-slot-release';
const reviewWindow=10*60*1000;
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&JSON.stringify(Object.keys(value).sort())===JSON.stringify([...keys].sort());
const holdSql=c=>c.q("select sql from sqlite_schema where type='trigger' and name='r22_hold_active'")?.sql;

function requireBase(c,{afterRelease=false}={}){
  assert.ok(normalRecoveryPolicyReady(c),'Normal project protection is not ready.');
  assert.equal(holdSql(c),r22HoldActiveSql,'The original hold protection is not installed.');
  const legacy=c.db.prepare("select attempt from localRelease where json_extract(record,'$.revision')=?").all(pinnedRecovery.revision);
  assert.ok(legacy.length===1&&legacy[0].attempt===pinnedRecovery.attempt,'Legacy guard prerequisite changed.');
  const uses=c.q("select count(*) n from events where project=? and kind=?",plannerRecoveryTarget.run,eventKind).n;
  assert.equal(uses,afterRelease?1:0,afterRelease?'Test release audit is missing or duplicated.':'This one-time test release was already used.');
}
function checkDecision(value,host,snapshotDigest){
  const keys=['kind','run','attempt','ownerSid','snapshotDigest','decisionId','issuedAt','attestation'];
  assert.ok(exact(value,keys),'Owner decision shape is invalid.');
  assert.equal(value.kind,'owner-accepted-test-unknown-closure-and-cost');
  assert.equal(value.run,plannerRecoveryTarget.run);
  assert.equal(value.attempt,plannerRecoveryTarget.attempt);
  assert.equal(value.ownerSid,host.ownerSid);
  assert.equal(value.snapshotDigest,snapshotDigest);
  assert.ok(uuid(value.decisionId),'Owner decision identifier is invalid.');
  assert.ok(Number.isSafeInteger(value.issuedAt)&&value.issuedAt>0&&value.issuedAt<=Date.now()+60_000,'Owner decision time is invalid.');
  assert.equal(value.attestation,`I ACCEPT TEST SLOT RELEASE WITHOUT RESTART FOR ${value.run} / ${value.attempt}`);
  return {...value,decisionId:value.decisionId.toLowerCase(),snapshotDigest:value.snapshotDigest.toLowerCase()};
}
function gateSql(review){
  const t=plannerRecoveryTarget;
  const dataCheck=[
    `json_extract(e.data,'$.version')='${version}'`,
    `json_extract(e.data,'$.run')='${t.run}'`,
    `json_extract(e.data,'$.attempt')='${t.attempt}'`,
    `json_extract(e.data,'$.snapshotDigest')='${review.snapshotDigest}'`,
    `json_extract(e.data,'$.decisionId')='${review.decisionId}'`,
    `json_extract(e.data,'$.reviewDigest')='${review.reviewDigest}'`,
    `json_extract(e.data,'$.closure')='unknown'`,
    `json_extract(e.data,'$.cost')='unknown'`,
  ].join(' AND ');
  return `CREATE TRIGGER r22_hold_active BEFORE DELETE ON slot WHEN NOT (OLD.k=1 AND OLD.a='${t.attempt}' AND EXISTS(SELECT 1 FROM events e WHERE e.project='${t.run}' AND e.kind='${eventKind}' AND ${dataCheck})) BEGIN SELECT RAISE(ABORT,'test planner release requires its exact owner review'); END`;
}

export function reviewTestPlannerSlotRelease(c,{host},decision,{now=Date.now()}={}){
  const probe=probePlannerSlotRecovery(c,{host});
  requireBase(c);
  assert.equal(probe.releaseGateAvailable,false,'A separate planner recovery gate is installed.');
  const accepted=checkDecision(decision,host,probe.snapshotDigest);
  assert.ok(Number.isSafeInteger(now)&&Math.abs(Date.now()-now)<=60_000&&now>=accepted.issuedAt,'Review time is invalid.');
  const review={version,run:plannerRecoveryTarget.run,attempt:plannerRecoveryTarget.attempt,snapshotDigest:probe.snapshotDigest,hostBindingDigest:probe.hostBindingDigest,ownerSid:accepted.ownerSid,decisionId:accepted.decisionId,decisionIssuedAt:accepted.issuedAt,closure:'unknown',cost:'unknown',issuedAt:now,expiresAt:now+reviewWindow};
  return {...review,reviewDigest:hash(review)};
}

export function releaseTestPlannerSlotWithoutRestart(c,{host},decision,review,{confirmDigest,now=Date.now()}={}){
  assert.ok(review&&review.version===version&&confirmDigest===review.reviewDigest,'Owner confirmation does not match this review.');
  assert.ok(Number.isSafeInteger(now)&&now>=review.issuedAt&&now<=review.expiresAt&&review.expiresAt-review.issuedAt===reviewWindow,'Review confirmation is expired or invalid.');
  return c.tx(()=>{
    const probe=probePlannerSlotRecovery(c,{host});
    requireBase(c);
    assert.equal(probe.releaseGateAvailable,false,'A separate planner recovery gate is installed.');
    const accepted=checkDecision(decision,host,probe.snapshotDigest);
    const current={version,run:plannerRecoveryTarget.run,attempt:plannerRecoveryTarget.attempt,snapshotDigest:probe.snapshotDigest,hostBindingDigest:probe.hostBindingDigest,ownerSid:accepted.ownerSid,decisionId:accepted.decisionId,decisionIssuedAt:accepted.issuedAt,closure:'unknown',cost:'unknown',issuedAt:review.issuedAt,expiresAt:review.expiresAt};
    const digest=hash(current);
    assert.deepEqual(review,{...current,reviewDigest:digest},'Reviewed state changed.');
    const audit={...current,reviewDigest:review.reviewDigest,releasedAt:now,attestation:accepted.attestation,closure:'unknown',cost:'unknown',external:'unknown',jobDisposition:'held',attemptDisposition:'unknown'};
    assert.equal(c.u('insert into events(kind,data,project) values(?,?,?)',eventKind,JSON.stringify(audit),plannerRecoveryTarget.run).changes,1);
    c.db.exec('DROP TRIGGER r22_hold_active');
    c.db.exec(gateSql({...current,reviewDigest:digest}));
    assert.equal(c.u('delete from slot where k=1 and a=?',plannerRecoveryTarget.attempt).changes,1,'Exact test planner slot was not released.');
    c.db.exec('DROP TRIGGER r22_hold_active');
    c.db.exec(r22HoldActiveSql);
    requireBase(c,{afterRelease:true});
    assert.equal(c.q('select state from jobs where id=?',plannerRecoveryTarget.run)?.state,'held');
    assert.equal(c.q('select state from attempts where a=?',plannerRecoveryTarget.attempt)?.state,'unknown');
    return {released:true,run:plannerRecoveryTarget.run,attempt:plannerRecoveryTarget.attempt,closure:'unknown',cost:'unknown',jobState:'held',attemptState:'unknown'};
  });
}

export const plannerTestSlotReleaseEvent=eventKind;
