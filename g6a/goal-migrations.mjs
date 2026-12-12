import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {goalSchemaSql} from './goal-schema.mjs';
import {withoutProjectPermissionSchema} from './normal-project-policy.mjs';
import {isWorkspaceObject,recognizedWorkspace} from './project-workspace-schema.mjs';

const version=1;
const ledgerSql=`CREATE TABLE goal_schema_migrations (
  version INTEGER PRIMARY KEY CHECK(version>0),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  legacy_fingerprint TEXT NOT NULL CHECK(length(legacy_fingerprint)=64 AND legacy_fingerprint NOT GLOB '*[^0-9a-f]*'),
  applied_at INTEGER NOT NULL CHECK(applied_at>0)
) STRICT;`;

// Exact SQL fingerprints sourced from the documented, verified profiles.
// Review any new legacy profile before adding it here.
const profiles=new Map([
  ['d13d1f88357ccb45ccd98dab81370e332f1658101f70fcb92f476daff35b09ed','core-orchestration'],
  ['fe1803a822707a505a1a955f626883bd780a6dd7be401e74a6ead40a9fba6c1f','core-orchestration-4'],
  ['296df25ede0fe3b117cdd1b313d9433c8965afcd3178c6a0f1dedd0187c1cdc7','normal-4798-saved'],
  ['0348a89800b46b5391daeefdf0952aee1022bb2a05dc71969ef997a30c03ec25','normal-4798-current'],
  ['958762f9af6ec6669d997b3ddfdbdc55d1ac6f8c883064d4c8073c2c3fa037ce','normal-4798-4'],
  ['6d49e789644ea29c13e5fb0a8e2c9ebad109c9cd71f326f6b038cdc72b8137e5','normal-4798-carry'],
  ['dfdd0143c1c5df61bd25fb8f8f7029c7e1a37557fc21fdbfbebda7c42e6a20dd','normal-4798-carry-4'],
]);

function schema(db) {
  return db.prepare(`SELECT type,name,tbl_name,sql FROM main.sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name`).all();
}

function fingerprint(objects) {
  const ordered=objects.map(({type,name,tbl_name,sql})=>[type,name,tbl_name,sql]);
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

const isGoal=object=>object.name.startsWith('goal_') || object.tbl_name.startsWith('goal_');

function expectedFingerprint() {
  const scratch=new DatabaseSync(':memory:');
  try {
    scratch.exec(goalSchemaSql);
    scratch.exec(ledgerSql);
    return fingerprint(schema(scratch));
  } finally {
    scratch.close();
  }
}

const expectedGoalFingerprint=expectedFingerprint();


export function inspectGoalSchema(db) {
  const present=withoutProjectPermissionSchema(schema(db)), workspace=present.filter(isWorkspaceObject);
  const objects=recognizedWorkspace(workspace)?present.filter(object=>!isWorkspaceObject(object)):present;
  const existing=objects.filter(object=>!isGoal(object)), goal=objects.filter(isGoal);
  const legacyFingerprint=fingerprint(existing), goalFingerprint=fingerprint(goal);
  const identityKnown=db.prepare('PRAGMA main.application_id').get().application_id===0 &&
    db.prepare('PRAGMA main.user_version').get().user_version===0;
  const profile=identityKnown?(profiles.get(legacyFingerprint)??null):null;
  let status='unknown';
  if (identityKnown && objects.length===0) status='empty';
  if (profile && goal.length===0) status='legacy';
  if (profile && goalFingerprint===expectedGoalFingerprint) {
    const rows=db.prepare('SELECT version,fingerprint,legacy_fingerprint,applied_at FROM main.goal_schema_migrations').all();
    if (rows.length===1 && rows[0].version===version && rows[0].fingerprint===expectedGoalFingerprint &&
      profiles.has(rows[0].legacy_fingerprint) && Number.isSafeInteger(rows[0].applied_at) && rows[0].applied_at>0) {
      status='ready';
    }
  }
  return {status,profile,legacyFingerprint,goalFingerprint,version:status==='ready'?version:null};
}

function checkIntegrity(db) {
  if (db.prepare('PRAGMA main.integrity_check').get().integrity_check!=='ok') {
    throw Error('database integrity check failed');
  }
  if (db.prepare('PRAGMA main.foreign_key_check').get()) {
    throw Error('database foreign key check failed');
  }
}

function checkIdle(db) {
  const hasLanes=db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='orch_normal_lanes' AND type='table'").get();
  if (db.prepare('SELECT 1 FROM main.slot LIMIT 1').get() ||
    (hasLanes && db.prepare('SELECT 1 FROM main.orch_normal_lanes LIMIT 1').get())) {
    throw Error('execution slot or lane is occupied');
  }
  if (db.prepare("SELECT 1 FROM main.jobs WHERE state IN ('running','approved') LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM main.attempts WHERE state IN ('reserved','sending','unknown') LIMIT 1").get()) {
    throw Error('execution is live, pending or unknown');
  }
}

export function migrateGoalSchema(db,{now=Date.now}={}) {
  if (db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1) throw Error('foreign keys must be enabled');
  db.exec('BEGIN IMMEDIATE');
  try {
    const before=inspectGoalSchema(db);
    if (before.status!=='legacy' && before.status!=='ready') throw Error('unknown or uninitialized database schema');
    checkIntegrity(db);
    let result=before;
    if (before.status==='legacy') {
      checkIdle(db);
      db.exec(goalSchemaSql);
      db.exec(ledgerSql);
      const at=now();
      if (!Number.isSafeInteger(at) || at<=0) throw Error('invalid migration timestamp');
      db.prepare('INSERT INTO main.goal_schema_migrations VALUES (?,?,?,?)')
        .run(version,expectedGoalFingerprint,before.legacyFingerprint,at);
      result=inspectGoalSchema(db);
      if (result.status!=='ready' || result.legacyFingerprint!==before.legacyFingerprint) {
        throw Error('unexpected schema after GOAL migration');
      }
      checkIntegrity(db);
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
