import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Wall-clock time of the DB statement or of the local observation, not inferred remote time.
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const obs='m2_observations';
export const m2Version=1;
const loggedEvents={start:'launch-requested',verification:'verification-result','workspace-static-analysis':'static-result',
  'native-workspace-start':'launch-requested','workspace-turn-request':'launch-requested','workspace-turn-end':'implementation-ended',
  'measurement':'role-ended'};
const eventRef="CAST(NEW.seq AS TEXT)";
const triggerDefinitions=[
  ['job_create','jobs','AFTER INSERT','NEW.id IS NOT NULL',"'plan',NEW.id,'','plan-created'"],
  ['job_hold','jobs','AFTER UPDATE OF state',"OLD.state IS NOT NEW.state AND NEW.state='held'","'plan',NEW.id,'','held'"],
  ['b3_chat','b3Chat','AFTER INSERT','NEW.id IS NOT NULL',"'dialog',NEW.id,'','dialog-created'"],
  ['b3_draft','b3Draft','AFTER INSERT','NEW.id IS NOT NULL AND NEW.rev IS NOT NULL',"'dialog',NEW.id,'b3:'||NEW.rev,'spec-created'"],
  ['legacy_spec_insert','pureMessage','AFTER INSERT','NEW.proposal IS NOT NULL AND EXISTS(SELECT 1 FROM pureDialog WHERE campaign=NEW.campaign)',"'dialog',(SELECT id FROM pureDialog WHERE campaign=NEW.campaign),'pure:'||(NEW.seq+1),'spec-created'",'pureDialog'],
  ['legacy_spec_update','pureMessage','AFTER UPDATE OF proposal','OLD.proposal IS NULL AND NEW.proposal IS NOT NULL AND EXISTS(SELECT 1 FROM pureDialog WHERE campaign=NEW.campaign)',"'dialog',(SELECT id FROM pureDialog WHERE campaign=NEW.campaign),'pure:'||(NEW.seq+1),'spec-created'",'pureDialog'],
  ['reserve','slot','AFTER INSERT','EXISTS(SELECT 1 FROM attempts WHERE a=NEW.a)',"'attempt',NEW.a,'','slot-reserved'",'attempts'],
  ['reserve_late','attempts','AFTER INSERT','EXISTS(SELECT 1 FROM slot WHERE a=NEW.a)',"'attempt',NEW.a,'','slot-reserved'",'slot'],
  ['transfer','slot','AFTER UPDATE OF a','OLD.a IS NOT NEW.a AND EXISTS(SELECT 1 FROM attempts WHERE a=NEW.a)',"'attempt',NEW.a,'','slot-acquired-by-transfer'",'attempts'],
  ['transfer_release','slot','AFTER UPDATE OF a','OLD.a IS NOT NEW.a AND EXISTS(SELECT 1 FROM attempts WHERE a=OLD.a)',"'attempt',OLD.a,'','slot-released-by-transfer'",'attempts'],
  ['release','slot','AFTER DELETE','EXISTS(SELECT 1 FROM attempts WHERE a=OLD.a)',"'attempt',OLD.a,'','slot-released'",'attempts'],
  ['unknown','attempts','AFTER UPDATE OF state',"NEW.state='unknown' AND OLD.state IS NOT NEW.state","'attempt',NEW.a,'','external-unknown'"],
  ['unknown_insert','attempts','AFTER INSERT',"NEW.state='unknown'","'attempt',NEW.a,'','external-unknown'"],
  ['collect','attempts','AFTER UPDATE OF state',"NEW.state='collected' AND OLD.state IS NOT NEW.state","'attempt',NEW.a,'','candidate-collected'"],
  ['settle','resourceProof','AFTER UPDATE OF settled','OLD.settled IS NOT NEW.settled AND NEW.settled IS NOT NULL',"'attempt',NEW.a,'','settlement-evidence-recorded'"],
  ['settle_insert','resourceProof','AFTER INSERT','NEW.settled IS NOT NULL',"'attempt',NEW.a,'','settlement-evidence-recorded'"],
  ['delivery','inbox','AFTER INSERT',"NEW.kind='delivery' AND NEW.digest IS NOT NULL","'plan',NEW.j,NEW.digest,'delivered'"],
  ...Object.entries(loggedEvents).map(([event,kind],i)=>['event_'+i,'events','AFTER INSERT',`NEW.kind='${event}'`,`'plan',NEW.project,${eventRef},'${kind}'`]),
];

// Additive only; callable by an authorized offline migration host. Never auto-run at server startup.
// Re-run after optional feature tables are initialized to attach their missing triggers.
export function migrateM2(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS m2_schema(version INTEGER PRIMARY KEY CHECK(version=1));
      INSERT OR IGNORE INTO m2_schema VALUES(1);
      CREATE TABLE IF NOT EXISTS ${obs}(seq INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL CHECK(subject IN ('plan','dialog','attempt')), id TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL CHECK(at>0), observed INTEGER CHECK(observed IS NULL OR observed>0));
      CREATE INDEX IF NOT EXISTS m2_subject ON ${obs}(subject,id,seq);
      CREATE TABLE IF NOT EXISTS m2_delivery_access(id TEXT NOT NULL,digest TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN ('viewed','confirmed')),at INTEGER NOT NULL CHECK(at>0),PRIMARY KEY(id,digest,action));
      CREATE TABLE IF NOT EXISTS m2_resume(seq INTEGER PRIMARY KEY,token TEXT UNIQUE NOT NULL,at INTEGER NOT NULL CHECK(at>0),watermark INTEGER NOT NULL CHECK(watermark>=0));`);
    assert.deepEqual(db.prepare('select version from m2_schema').all().map(x=>x.version),[m2Version]);
    const names=new Set(db.prepare("select name from sqlite_schema where type='table'").all().map(x=>x.name));
    for (const [name,table,timing,when,values,dependency] of triggerDefinitions) if(names.has(table)&&(!dependency||names.has(dependency))) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS m2_${name} ${timing} ON ${table} WHEN ${when} BEGIN
        INSERT INTO ${obs}(subject,id,ref,kind,at) VALUES(${values},${clock}); END;`);
    }
    db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}

const stages=new Set(['planning','detailing','implementation','static','verification']);
export function observeStage(c,id,kind,ref=randomUUID(),observedAt=null) {
  const [stage,suffix]=kind.split(':');
  assert.ok(kind==='candidate-collected'||stages.has(stage)&&['started','accepted'].includes(suffix));
  // Advisory observations from external callbacks must not alter outcome or trigger a resend
  // when the observation itself cannot be written. No completion is synthesized.
  try {
    if(c.q("select 1 from sqlite_schema where type='table' and name='m2_observations'"))
      c.u(`insert into ${obs}(subject,id,ref,kind,at,observed) select 'plan',?,?,?,${clock},? where not exists(select 1 from ${obs} where subject='plan' and id=? and ref=? and kind=?)`,id,ref,kind,observedAt,id,ref,kind);
  }
  catch { /* an absent observation implies no freshness guarantee */ }
}

export function markDelivery(db,id,digest,action) {
  if(action==='confirmed'&&!db.prepare("select 1 from m2_delivery_access where id=? and digest=? and action='viewed'").get(id,digest)) return null;
  db.prepare(`insert or ignore into m2_delivery_access values(?,?,?,${clock})`).run(id,digest,action);
  return db.prepare('select at from m2_delivery_access where id=? and digest=? and action=?').get(id,digest,action);
}
export function markResume(db,id) {
  db.prepare(`insert or ignore into m2_resume(token,at,watermark) select ?,${clock},coalesce(max(seq),0) from ${obs}`).run(id);
  const current=db.prepare('select seq,token,at from m2_resume where token=?').get(id);
  const previous=db.prepare('select token,at from m2_resume where seq < ? order by seq desc limit 1').get(current.seq);
  return {current:{token:current.token,at:current.at},previous:previous?{...previous}:null};
}