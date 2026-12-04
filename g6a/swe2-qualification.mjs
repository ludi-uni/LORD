import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {roles,assertQualificationSpec} from './swe2-contract.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const q=(c,sql,...args)=>c.q(sql,...args);
const fail=(condition,message='Qualification grant denied.')=>assert.ok(condition,message);

// Pinned G7-R2.2 SQL. The v2 insert trigger embeds the original PUBLIC dialog
// predicate byte-for-byte; the additional predicate is the single qualification.
const publicDialog=`EXISTS(SELECT 1 FROM attempts t JOIN b3Chat d ON d.id=t.j WHERE t.a=NEW.a AND t.state='sending' AND json_extract(t.proof,'$.grant.a')=t.a AND json_extract(t.proof,'$.grant.id')=t.j AND json_extract(t.proof,'$.grant.packet')=t.p AND json_extract(t.proof,'$.grant.provider')='openai' AND json_extract(t.proof,'$.grant.model')='gpt-6.2-sol' AND json_extract(t.proof,'$.grant.purpose')='PUBLIC Dialog' AND json_extract(t.proof,'$.grant.actor')='paired-web-owner' AND json_extract(t.proof,'$.grant.classification')='PUBLIC' AND json_extract(t.proof,'$.grant.maxJPY')=0 AND json_extract(t.proof,'$.grant.maxStarts')=1 AND json_type(t.proof,'$.grant.prior')='null' AND json_extract(t.proof,'$.grant.expires') BETWEEN unixepoch('subsec')*1000 AND unixepoch('subsec')*1000+300000)`;
export const r22InsertSql=`CREATE TRIGGER r22_dialog_slot BEFORE INSERT ON slot WHEN NOT (${publicDialog}) OR EXISTS(SELECT 1 FROM slot) BEGIN SELECT RAISE(ABORT,'external quarantine'); END`;
export const r22TransferSql=`CREATE TRIGGER r22_no_transfer BEFORE UPDATE ON slot BEGIN SELECT RAISE(ABORT,'external quarantine'); END`;
export const r22HoldActiveSql=`CREATE TRIGGER r22_hold_active BEFORE DELETE ON slot WHEN EXISTS(SELECT 1 FROM attempts t WHERE t.a=OLD.a AND t.a<> (SELECT attempt FROM localRelease WHERE json_extract(record,'$.revision')='G7-R2.2/separate') AND t.state NOT IN ('verified','rejected')) BEGIN SELECT RAISE(ABORT,'local execution not closed'); END`;
const normSql=s=>(s??'').trim().replace(/;\s*$/,'');
const schemaSql=(c,name)=>q(c,"select sql from sqlite_schema where type='trigger' and name=?",name)?.sql;
const exactTrigger=(c,name,expected)=>fail(normSql(schemaSql(c,name))===normSql(expected),`Pinned ${name} trigger does not match.`);
function assertV2Triggers(c){
  for(const name of ['r22_dialog_slot','r22_no_transfer','swe2_run_grant_immutable','swe2_run_grant_no_delete','swe2_run_slot_inserted','swe2_run_slot_deleted']){
    const expected=schemaV1().match(new RegExp(`CREATE TRIGGER ${name}[\\s\\S]*?END;`))?.[0];
    fail(!!expected&&normSql(schemaSql(c,name))===normSql(expected),`Versioned ${name} trigger does not match.`);
  }
}
const tx=(c,fn)=>c.tx(fn);
const grantRow=c=>q(c,'select * from swe2_run_qualification where singleton=1');
const grantTable=c=>!!q(c,"select 1 from sqlite_schema where type='table' and name='swe2_run_qualification'");
export const pinnedRecovery={attempt:'00000000-0000-4000-8000-000000000107',job:'g7b2-00000000-0000-4000-8000-000000000108',revision:'G7-R2.2/separate',scope:'ordinary-public-sol-dialog-only'};

function assertPinnedRecovery(c){
  const old=q(c,'select a,j,state from attempts where a=?',pinnedRecovery.attempt);
  const job=q(c,'select state from jobs where id=?',pinnedRecovery.job);
  const release=q(c,'select record from localRelease where attempt=?',pinnedRecovery.attempt);
  fail(old?.j===pinnedRecovery.job&&old.state==='unknown'&&job?.state==='held'&&!!release,'Pinned prior recovery evidence is absent or changed.');
  const data=JSON.parse(release.record);
  fail(data.attempt===pinnedRecovery.attempt&&data.job===pinnedRecovery.job&&data.revision===pinnedRecovery.revision&&data.scope===pinnedRecovery.scope&&data.external==='unknown'&&data.cost==='unsettled'&&data.providerRef===null,'Pinned prior recovery evidence does not match.');
}

function verifyRun(c,runId,now=Date.now()){
  assertPinnedRecovery(c);
  for(const [name,digest] of Object.entries({"one_run_grant_immutable": "dfba4a1edf16e70d687441737dfddecd694436c763b64182cde1f5c327e1897f", "one_run_grant_no_delete": "4fab0f8f02da79a3773669877fba5206383d52ed418db9dfaf1c01b6435b3859"})){const sql=schemaSql(c,name);fail(sql&&hash(sql)===digest,'Prior grant tombstone guard unconfirmed.')}
  const previous=q(c,"select grant_id,digest,state,run_id from one_run_qualification where singleton=1");
  fail(previous?.state==='revoked'&&previous.grant_id==='c78f5ce3b81c633a7c6e3079f2db221c0e4277b0c7945712acfc3c3e31ab90a1'&&previous.digest==='71f76e3f63262d3f7049c20f3b881b2cb905bf422f834e0f307e480d222e5372'&&previous.run_id==='orch-00000000-0000-4000-8000-000000000111','Prior qualification grant not retired.');
  const receipt=q(c,'select record from localRelease where attempt=?','00000000-0000-4000-8000-000000000112');
  fail(receipt&&hash(receipt.record)==='fafc9c4a0b80a25d2f935f299adbdaca0cd491bfb722be2482aedaeccc8d0a7f','Prior owner disposition not confirmed.');
  const old=q(c,"select j.state job,a.state attempt from jobs j join attempts a on a.j=j.id where j.id=? and a.a=?",previous.run_id,'00000000-0000-4000-8000-000000000112');
  fail(old?.job==='held'&&old.attempt==='unknown','Previous evidence differs from the owner decision.');
  const r=q(c,'select r.id,r.project,r.contract,r.created,j.body,j.state,j.approval,j.due from orch_runs r join jobs j using(id) where r.id=?',runId);
  fail(!!r,'Qualification run not found.');
  const spec=JSON.parse(r.contract);assertQualificationSpec(spec);
  const digest=hash(r.id+r.body),contractHash=hash(r.contract);
  fail(r.due===spec.due&&Number.isSafeInteger(r.due)&&r.due>now,'Qualification expiry is invalid.');
  fail(r.approval===null||r.approval===digest,'Run approval does not match its pinned digest.');
  return {runId:r.id,projectId:r.project,contractHash,digest,expiresAt:r.due,firstStage:roles[0],firstSequence:0,grantId:hash(`LORD-one-run-swe2-medium-v2\0${r.id}\0${digest}`),version:1,contract:r.contract,body:r.body,spec,state:r.state};
}

export function reviewOneRun(c,runId,{now=Date.now()}={}){
  const b=verifyRun(c,runId,now);
  fail(b.state==='draft'&&(!grantTable(c)||!grantRow(c)),'Only a draft without an existing lifetime grant can be reviewed.');
  return Object.fromEntries(Object.entries(b).filter(([k])=>!['contract','body','spec','state'].includes(k)));
}

export function bindingForArmed(c,runId,{now=Date.now()}={}){
  const b=verifyRun(c,runId,now),g=grantRow(c);
  fail(b.state==='draft'&&g?.state==='armed'&&g.run_id===b.runId&&g.project_id===b.projectId&&g.contract_hash===b.contractHash&&g.contract===b.contract&&g.digest===b.digest&&g.expires_at===b.expiresAt&&g.first_stage===b.firstStage&&g.grant_id===b.grantId,'No matching armed one-use grant exists.');
  return Object.fromEntries(Object.entries(b).filter(([k])=>!['contract','body','spec','state'].includes(k)));
}

export function isEligible(c,runId,{now=Date.now()}={}){
  try{
    const b=verifyRun(c,runId,now),g=grantRow(c);
    return !!g&&g.state==='armed'&&g.run_id===b.runId&&g.project_id===b.projectId&&g.contract_hash===b.contractHash&&g.contract===b.contract&&g.digest===b.digest&&g.expires_at===b.expiresAt&&g.first_stage===b.firstStage&&g.grant_id===b.grantId&&b.state==='draft'&&now<g.expires_at;
  }catch{return false;}
}

function schemaV1(){
  return `CREATE TABLE swe2_run_qualification(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), grant_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL, project_id TEXT NOT NULL, contract_hash TEXT NOT NULL,
    contract TEXT NOT NULL,
    digest TEXT NOT NULL, expires_at INTEGER NOT NULL, first_stage TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('armed','active','spent','revoked')),
    created_at INTEGER NOT NULL, consumed_at INTEGER, first_attempt TEXT
  );
  CREATE TRIGGER swe2_run_grant_immutable BEFORE UPDATE ON swe2_run_qualification
  WHEN OLD.singleton<>NEW.singleton OR OLD.grant_id<>NEW.grant_id OR OLD.run_id<>NEW.run_id OR OLD.project_id<>NEW.project_id OR OLD.contract_hash<>NEW.contract_hash OR OLD.contract<>NEW.contract OR OLD.digest<>NEW.digest OR OLD.expires_at<>NEW.expires_at OR OLD.first_stage<>NEW.first_stage OR OLD.created_at<>NEW.created_at OR OLD.consumed_at IS NOT NEW.consumed_at AND NOT (OLD.state='armed' AND NEW.state='active' AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) OR OLD.first_attempt IS NOT NEW.first_attempt AND NOT (OLD.state='active' AND NEW.state='active' AND OLD.first_attempt IS NULL AND NEW.first_attempt IS NOT NULL) OR NOT ((OLD.state='armed' AND NEW.state IN ('active','revoked')) OR (OLD.state='active' AND NEW.state IN ('spent','revoked')) OR (OLD.state='active' AND NEW.state='active' AND OLD.first_attempt IS NULL AND NEW.first_attempt IS NOT NULL))
  BEGIN SELECT RAISE(ABORT,'qualification grant immutable'); END;
  CREATE TRIGGER swe2_run_grant_no_delete BEFORE DELETE ON swe2_run_qualification BEGIN SELECT RAISE(ABORT,'qualification tombstone is permanent'); END;
  CREATE TRIGGER r22_dialog_slot BEFORE INSERT ON slot
  WHEN NOT (${publicDialog}) AND NOT EXISTS(
    SELECT 1 FROM swe2_run_qualification g JOIN orch_runs r ON r.id=g.run_id JOIN jobs j ON j.id=r.id
    JOIN attempts a ON a.a=NEW.a JOIN orch_stages s ON s.attempt=a.a AND s.run=r.id
    WHERE g.singleton=1 AND g.state='active' AND j.state='running' AND j.approval=g.digest AND j.due=g.expires_at AND r.project=g.project_id AND r.contract=g.contract AND json_extract(j.body,'$.contractDigest')=g.contract_hash
      AND a.j=g.run_id AND a.state='reserved' AND s.role=g.first_stage AND json_extract(r.contract,'$.routes[0].role')=g.first_stage
      AND g.first_attempt IS NULL AND g.consumed_at<=unixepoch('subsec')*1000 AND unixepoch('subsec')*1000<g.expires_at)
  OR EXISTS(SELECT 1 FROM slot)
  BEGIN SELECT RAISE(ABORT,'external quarantine'); END;
  CREATE TRIGGER r22_no_transfer BEFORE UPDATE ON slot
  WHEN NOT EXISTS(
    SELECT 1 FROM swe2_run_qualification g JOIN orch_runs r ON r.id=g.run_id JOIN jobs j ON j.id=r.id
    JOIN attempts olda ON olda.a=OLD.a JOIN orch_stages olds ON olds.attempt=olda.a AND olds.run=r.id
    JOIN attempts newa ON newa.a=NEW.a JOIN orch_stages news ON news.attempt=newa.a AND news.run=r.id
    WHERE g.singleton=1 AND g.state='active' AND j.state='running' AND j.approval=g.digest AND j.due=g.expires_at AND r.project=g.project_id AND r.contract=g.contract AND json_extract(j.body,'$.contractDigest')=g.contract_hash
      AND olda.j=g.run_id AND olda.state='verified' AND length(trim(coalesce(olds.output,'')))>0
      AND newa.j=g.run_id AND newa.state='reserved'
      AND CAST((SELECT key FROM json_each(r.contract,'$.routes') WHERE json_extract(value,'$.role')=olds.role) AS INTEGER)+1
          =CAST((SELECT key FROM json_each(r.contract,'$.routes') WHERE json_extract(value,'$.role')=news.role) AS INTEGER)
      AND unixepoch('subsec')*1000<g.expires_at)
  BEGIN SELECT RAISE(ABORT,'external quarantine'); END;
  CREATE TRIGGER swe2_run_slot_inserted AFTER INSERT ON slot
  WHEN EXISTS(SELECT 1 FROM swe2_run_qualification g JOIN attempts a ON a.a=NEW.a JOIN orch_stages s ON s.attempt=a.a WHERE g.state='active' AND g.first_attempt IS NULL AND g.run_id=a.j AND s.role=g.first_stage)
  BEGIN UPDATE swe2_run_qualification SET first_attempt=NEW.a WHERE singleton=1 AND state='active' AND first_attempt IS NULL; END;
  CREATE TRIGGER swe2_run_slot_deleted AFTER DELETE ON slot
  WHEN EXISTS(SELECT 1 FROM swe2_run_qualification g JOIN attempts a ON a.a=OLD.a WHERE g.state='active' AND g.run_id=a.j)
  BEGIN UPDATE swe2_run_qualification SET state=CASE WHEN (SELECT state FROM attempts WHERE a=OLD.a)='verified' THEN 'spent' ELSE 'revoked' END WHERE singleton=1 AND state='active'; END;`;
}

function installInside(c){
  exactTrigger(c,'r22_hold_active',r22HoldActiveSql);
  c.db.exec(`CREATE TABLE IF NOT EXISTS swe2_run_guard_version(version INTEGER PRIMARY KEY CHECK(version=1));
    INSERT OR IGNORE INTO swe2_run_guard_version VALUES(1);`);
  const version=q(c,'select version from swe2_run_guard_version');fail(version?.version===1,'Unknown qualification guard version.');
  const g=grantTable(c)?grantRow(c):null;
  const installed=schemaSql(c,'r22_dialog_slot');
  const expectedV2=normSql(schemaV1().match(/CREATE TRIGGER r22_dialog_slot[\s\S]*?END;/)?.[0]);
  if(installed!==undefined&&normSql(installed)===expectedV2){
    assertV2Triggers(c);
    return;
  }
  exactTrigger(c,'r22_dialog_slot',r22InsertSql);exactTrigger(c,'r22_no_transfer',r22TransferSql);
  fail(!g,'Cannot install a fresh qualification guard over an existing grant.');
  c.db.exec(`DROP TRIGGER r22_dialog_slot; DROP TRIGGER r22_no_transfer; ${schemaV1()}`);
}

export function armReviewedOneRun(c,binding,{confirmOwner}={}){
  fail(typeof confirmOwner==='function'&&confirmOwner(binding)===true,'Explicit local owner confirmation is required.');
  return tx(c,()=>{
    const current=reviewOneRun(c,binding.runId);
    assert.deepEqual(current,binding,'Reviewed run changed before grant issuance.');
    fail(!q(c,'select 1 from slot')&&!q(c,"select 1 from jobs where state in ('approved','running')")&&!q(c,"select 1 from attempts where state in ('reserved','sending')"),'The shared executor is not idle.');
    installInside(c);
    const pinned=verifyRun(c,binding.runId);
    c.u(`INSERT INTO swe2_run_qualification(singleton,grant_id,run_id,project_id,contract_hash,contract,digest,expires_at,first_stage,state,created_at)
      VALUES(1,?,?,?,?,?,?,?,?,'armed',?)`,binding.grantId,binding.runId,binding.projectId,binding.contractHash,pinned.contract,binding.digest,binding.expiresAt,binding.firstStage,Date.now());
    return {armed:true,grantId:binding.grantId,expiresAt:binding.expiresAt};
  });
}

export function consumeOneRunGrant(c,binding,{now=Date.now()}={}){
  const g=grantRow(c);fail(isEligibleForApproval(c,binding,now,g),'One-use grant is absent, expired, or does not match this run.');
  fail(c.u("UPDATE swe2_run_qualification SET state='active',consumed_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE singleton=1 AND state='armed' AND expires_at>?",now).changes===1,'Grant was already consumed.');
}
function isEligibleForApproval(c,b,now,g){
  try{const fresh=verifyRun(c,b.runId,now);return !!g&&g.state==='armed'&&fresh.state==='running'&&fresh.projectId===b.projectId&&fresh.contractHash===b.contractHash&&fresh.digest===b.digest&&fresh.expiresAt===b.expiresAt&&fresh.grantId===b.grantId&&now<g.expires_at&&g.run_id===b.runId&&g.project_id===b.projectId&&g.contract_hash===b.contractHash&&g.digest===b.digest&&g.expires_at===b.expiresAt&&g.grant_id===b.grantId;}catch{return false;}
}

export function checkOneRunGrant(c,b,{now=Date.now()}={}){
  const g=grantRow(c);fail(g?.state==='active'&&now<g.expires_at,'Qualification grant is not active.');
  const current=verifyRun(c,b.runId,now);fail(current.projectId===b.projectId&&current.contractHash===b.contractHash&&current.digest===b.digest&&current.expiresAt===b.expiresAt,'Qualification contract changed.');
  const seq=b.sequence;fail(Number.isSafeInteger(seq)&&seq>=0&&current.spec.routes[seq]?.role===b.stage,'Qualification stage sequence changed.');
  fail(g.run_id===b.runId&&g.project_id===b.projectId&&g.contract_hash===b.contractHash&&g.digest===b.digest&&g.expires_at===b.expiresAt,'Qualification grant binding changed.');
  if(b.transition===true){
    fail(seq>0&&b.predecessorSequence===seq-1&&typeof b.predecessorAttemptId==='string','Immediate predecessor binding is required.');
    const prev=q(c,'select a.state,s.output,s.role from attempts a join orch_stages s on s.attempt=a.a where a.a=? and a.j=? and s.run=?',b.predecessorAttemptId,b.runId,b.runId);
    fail(prev?.state==='verified'&&typeof prev.output==='string'&&prev.output.trim()&&prev.role===current.spec.routes[seq-1].role,'Predecessor is not complete and persisted.');
    fail(q(c,'select a from slot where k=1')?.a===b.predecessorAttemptId,'Shared execution slot changed.');
  }else{
    fail(typeof b.attemptId==='string','Stage attempt is required.');
    const row=q(c,'select a.state,s.role from attempts a join orch_stages s on s.attempt=a.a where a.a=? and a.j=? and s.run=?',b.attemptId,b.runId,b.runId);
    fail(['reserved','sending'].includes(row?.state)&&row.role===b.stage&&q(c,'select a from slot where k=1')?.a===b.attemptId,'Active stage or shared slot changed.');
    if(seq===0)fail(g.first_attempt===b.attemptId,'First attempt does not match the one-use claim.');
    else{
      fail(b.predecessorSequence===seq-1&&typeof b.predecessorAttemptId==='string','Exact predecessor sequence is required.');
      const prev=q(c,'select a.state,s.output,s.role from attempts a join orch_stages s on s.attempt=a.a where a.a=? and a.j=? and s.run=?',b.predecessorAttemptId,b.runId,b.runId);
      fail(prev?.state==='verified'&&typeof prev.output==='string'&&prev.output.trim()&&prev.role===current.spec.routes[seq-1].role,'Stage predecessor is not complete and persisted.');
    }
  }
  return true;
}

export function restoreOneRunQualification(c,{now=Date.now(),confirmOwner}={}){
  return tx(c,()=>{
    const g=grantRow(c);fail(!!g,'No qualification grant is installed.');
    fail(!q(c,'select 1 from slot'),'Cannot restore guards while the shared slot is occupied.');
    fail(!q(c,"select 1 from jobs where state in ('approved','running')")&&!q(c,"select 1 from attempts where state in ('reserved','sending')")&&!q(c,"select 1 from attempts where j=? and state='unknown'",g.run_id),'Cannot restore guards while an execution is active or unresolved.');
    fail(g.state==='spent'||g.state==='revoked'||(['armed','active'].includes(g.state)&&now>=g.expires_at)||g.state==='armed'&&typeof confirmOwner==='function'&&confirmOwner(g)===true,'Only a spent, revoked, expired grant or explicitly cancelled unused grant can be restored.');
    assertV2Triggers(c);
    c.db.exec('DROP TRIGGER r22_dialog_slot; DROP TRIGGER r22_no_transfer; DROP TRIGGER swe2_run_slot_inserted; DROP TRIGGER swe2_run_slot_deleted;');
    c.db.exec(`${r22InsertSql};${r22TransferSql};`);
    if(g.state==='armed'||g.state==='active')c.u("UPDATE swe2_run_qualification SET state='revoked' WHERE singleton=1 AND state IN ('armed','active')");
    return {restored:true,state:g.state==='armed'||g.state==='active'?'revoked':g.state};
  });
}
