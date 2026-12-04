import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {normalRecoveryPolicyReady} from './normal-project-policy.mjs';
import {r22HoldActiveSql,pinnedRecovery} from './swe2-qualification.mjs';
import {plannerRecoveryGateSql,plannerRecoveryTarget,reviewPlannerSlotRecovery,releasePlannerSlotRecovery} from './planner-slot-recovery.mjs';

const shape=c=>c.q("select sql from sqlite_schema where type='trigger' and name='r22_hold_active'")?.sql;
function requirePolicy(c,expected){
  assert.ok(normalRecoveryPolicyReady(c)&&shape(c)===expected,'Unexpected execution guard');
  const old=c.db.prepare("select attempt from localRelease where json_extract(record,'$.revision')=?").all(pinnedRecovery.revision);
  assert.ok(old.length===1&&old[0].attempt===pinnedRecovery.attempt,'Legacy guard prerequisite changed');
}
function replaceGuard(c,oldSql,newSql){
  requirePolicy(c,oldSql);
  c.db.exec('DROP TRIGGER r22_hold_active');
  c.db.exec(newSql);
  requirePolicy(c,newSql);
}
function audit(c,kind,data){
  assert.equal(c.u('insert into events(project,kind,data) values(?,?,?)',plannerRecoveryTarget.run,kind,JSON.stringify({attempt:plannerRecoveryTarget.attempt,...data,at:Date.now()})).changes,1);
}
function ownerDecisionBinding(billing){
  if(billing?.kind!=='owner-accepted-unknown-cost')return null;
  return {costDecisionId:billing.decisionId.toLowerCase(),costDecisionRun:billing.run,costDecisionAttempt:billing.attempt,costDecisionOwnerSid:billing.ownerSid,costDecisionSnapshotDigest:billing.snapshotDigest.toLowerCase(),costDecisionIssuedAt:billing.issuedAt,costDecisionAttested:true,ownerSid:billing.ownerSid};
}
// A second, independent confirmation of the same evidence is required to release the slot.
export function installPreparedPlannerRecoveryGate(c,context,billing,offer,confirmation){
  return c.tx(()=>{
    requirePolicy(c,r22HoldActiveSql);
    const now=Date.now();
    assert.ok(offer?.applicable===false&&confirmation===offer.reviewDigest&&now>=offer.issuedAt&&now<=offer.expiresAt,'Installation review expired or unconfirmed');
    const current=reviewPlannerSlotRecovery(c,context,billing);
    assert.ok(!current.applicable&&current.blockerCodes.length===1&&current.blockerCodes[0]==='distinct-release-gate-not-installed');
    const {issuedAt,expiresAt,reviewDigest,...immutable}=current;
    const {issuedAt:priorTime,expiresAt:priorExpiry,reviewDigest:priorDigest,...reviewed}=offer;
    assert.deepEqual(immutable,reviewed,'Installation evidence changed');
    assert.equal(priorExpiry-priorTime,expiresAt-issuedAt);
    // Recreate the offered digest with the original timestamps and freshly validated fields.
    const {reviewDigest:unused,applicable,blockerCodes,...payload}=current;
    const digest=createHash('sha256').update(JSON.stringify({...payload,issuedAt:priorTime,expiresAt:priorExpiry})).digest('hex');
    assert.equal(digest,priorDigest,'Installation review changed');
    replaceGuard(c,r22HoldActiveSql,plannerRecoveryGateSql);
    assert.equal(c.q('select a from slot where k=1')?.a,plannerRecoveryTarget.attempt);
    audit(c,'planner-slot-recovery-gate-installed',{preparedEventSeq:current.preparedEventSeq,snapshotDigest:current.snapshotDigest,...(billing.kind==='owner-accepted-unknown-cost'?ownerDecisionBinding(billing):{evidenceDigest:billing.evidenceDigest}),billingKind:billing.kind,reviewDigest:priorDigest});
    return {installed:true,released:false};
  });
}
export function restorePlannerSlotGuard(c){
  return c.tx(()=>{
    const slot=c.q('select a from slot where k=1');
    assert.ok(!slot||slot.a===plannerRecoveryTarget.attempt,'Another attempt owns the slot');
    replaceGuard(c,plannerRecoveryGateSql,r22HoldActiveSql);
    audit(c,'planner-slot-recovery-gate-restored',{});
    return {originalGuardRestored:true};
  });
}
export function releasePlannerAndRestoreGuard(c,context,billing,review,confirmation){
  return c.tx(()=>{
    const nested={...c,tx:fn=>fn()};
    requirePolicy(c,plannerRecoveryGateSql);
    const event=c.q("select data from events where project=? and kind='planner-slot-recovery-gate-installed' order by seq desc limit 1",plannerRecoveryTarget.run);
    const installed=JSON.parse(event?.data??'{}');
    assert.equal(installed.billingKind,billing.kind,'Billing decision kind differs from installation review');
    if(billing.kind==='owner-accepted-unknown-cost')assert.deepEqual(ownerDecisionBinding(billing),Object.fromEntries(Object.keys(ownerDecisionBinding(billing)).map(key=>[key,installed[key]])),'Owner unknown-cost decision differs from installation review');
    else assert.equal(installed.evidenceDigest,billing.evidenceDigest,'Evidence document differs from installation review');
    const outcome=releasePlannerSlotRecovery(nested,context,billing,review,{confirmDigest:confirmation});
    return {...outcome,...restorePlannerSlotGuard(nested)};
  });
}
