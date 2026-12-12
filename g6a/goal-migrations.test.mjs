import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync,backup} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Core} from '../g2/core.mjs';
import {normalOperation} from './normal-operation.mjs';
import {migrateOrchestration} from './project-orchestration.mjs';
import {inspectGoalSchema,migrateGoalSchema} from './goal-migrations.mjs';

function fixture(t,{normal=false}={}) {
  const root=mkdtempSync(path.join(os.tmpdir(),'lord-goal-migrations-')), core=new Core(root);
  t.after(()=>{core.db.close();rmSync(root,{recursive:true,force:true});});
  const app=normal?normalOperation(core):null;
  migrateOrchestration(core);
  return {db:core.db,root,app};
}

const legacySchema=db=>db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_schema
  WHERE name NOT GLOB 'goal_*' AND name NOT GLOB 'sqlite_*' ORDER BY type,name`).all();
const ledger=db=>db.prepare('SELECT * FROM goal_schema_migrations').all();
const goalObjectCount=db=>db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'goal_*'").get().n;

function oldParallel(db) {
  db.exec(`DROP TABLE orch_parallel_settings;
    CREATE TABLE orch_parallel_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1), limit_count INTEGER NOT NULL CHECK(limit_count BETWEEN 1 AND 4));
    INSERT INTO orch_parallel_settings VALUES(1,3);`);
}

test('an uninitialized DB is distinguished from an initialized empty application DB',t=>{
  const empty=new DatabaseSync(':memory:'); t.after(()=>empty.close());
  assert.equal(inspectGoalSchema(empty).status,'empty');
  assert.throws(()=>migrateGoalSchema(empty),/uninitialized/);
  assert.equal(goalObjectCount(empty),0);
  const {db}=fixture(t);
  assert.equal(inspectGoalSchema(db).profile,'core-orchestration');
  const before=legacySchema(db);
  assert.equal(migrateGoalSchema(db,{now:()=>1}).status,'ready');
  const applied=ledger(db);
  assert.equal(migrateGoalSchema(db,{now:()=>{throw Error('must not run again');}}).version,1);
  assert.deepEqual(ledger(db),applied);
  assert.deepEqual(legacySchema(db),before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,0);
});

test('old parallel settings retain their exact DDL and configured value',t=>{
  const {db}=fixture(t);
  oldParallel(db);
  assert.equal(inspectGoalSchema(db).profile,'core-orchestration-4');
  const before=legacySchema(db);
  assert.equal(migrateGoalSchema(db).status,'ready');
  assert.deepEqual(legacySchema(db),before);
  assert.equal(db.prepare('SELECT limit_count FROM orch_parallel_settings').get().limit_count,3);
});

test('normal startup and subsequent first carry remain recognized',t=>{
  const {db,app}=fixture(t,{normal:true});
  assert.equal(inspectGoalSchema(db).profile,'normal-4798-current');
  assert.equal(migrateGoalSchema(db).status,'ready');
  const {id}=app.dialogs.create();
  app.dialogs.carry(id,{sameRequest:true});
  assert.equal(inspectGoalSchema(db).profile,'normal-4798-carry');
  assert.equal(migrateGoalSchema(db).status,'ready');
});

test('unknown legacy DDL is rejected even with known names and an existing ledger',t=>{
  const {db}=fixture(t);
  db.exec('CREATE TRIGGER orch_unknown AFTER INSERT ON jobs BEGIN SELECT 1; END');
  assert.equal(inspectGoalSchema(db).status,'unknown');
  assert.throws(()=>migrateGoalSchema(db),/unknown/);
  assert.equal(goalObjectCount(db),0);
  db.exec('DROP TRIGGER orch_unknown');
  migrateGoalSchema(db);
  db.exec(`DROP TRIGGER orch_expire_execution_lease;
    CREATE TRIGGER orch_expire_execution_lease AFTER UPDATE ON jobs BEGIN SELECT 1; END;`);
  assert.equal(inspectGoalSchema(db).status,'unknown');
  assert.throws(()=>migrateGoalSchema(db),/unknown/);
  assert.equal(ledger(db).length,1);
});

test('partial GOAL DDL and a malformed ledger are rejected without repair',t=>{
  const {db}=fixture(t);
  db.exec('CREATE TABLE goal_schema_migrations (arbitrary TEXT)');
  assert.equal(inspectGoalSchema(db).status,'unknown');
  assert.throws(()=>migrateGoalSchema(db),/unknown/);
  db.exec('DROP TABLE goal_schema_migrations');
  migrateGoalSchema(db);
  db.exec('DROP TRIGGER goal_head_delete');
  assert.equal(inspectGoalSchema(db).status,'unknown');
  assert.throws(()=>migrateGoalSchema(db),/unknown/);
});

test('failure after GOAL DDL rolls back every new object and permits a clean retry',t=>{
  const {db}=fixture(t);
  const before=legacySchema(db);
  assert.throws(()=>migrateGoalSchema(db,{now:()=>{assert.ok(goalObjectCount(db)>0); return 0;}}),/timestamp/);
  assert.equal(db.isTransaction,false);
  assert.equal(goalObjectCount(db),0);
  assert.deepEqual(legacySchema(db),before);
  assert.equal(migrateGoalSchema(db).status,'ready');
});

test('occupied slots and lanes and unresolved jobs or attempts prevent initial migration',t=>{
  const {db}=fixture(t);
  for (const [insert,clear] of [
    ["INSERT INTO slot VALUES(1,'used')",'DELETE FROM slot'],
    ["INSERT INTO jobs(id,state) VALUES('j','approved')",'DELETE FROM jobs'],
    ["INSERT INTO jobs(id,state) VALUES('j','running')",'DELETE FROM jobs'],
    ...['reserved','sending','unknown'].map(state=>[`INSERT INTO attempts(a,state) VALUES('a','${state}')`,'DELETE FROM attempts']),
  ]) {
    db.exec(insert);
    assert.throws(()=>migrateGoalSchema(db),/occupied|pending or unknown/);
    assert.equal(goalObjectCount(db),0);
    db.exec(clear);
  }
  db.exec(`INSERT INTO orch_projects VALUES('project','{}');
    INSERT INTO orch_runs VALUES('run','project','{}',1,NULL);
    INSERT INTO orch_normal_lanes VALUES('attempt','run','project');`);
  assert.throws(()=>migrateGoalSchema(db),/lane is occupied/);
  assert.equal(goalObjectCount(db),0);
});

test('foreign-key enforcement and existing foreign-key integrity are required',t=>{
  const {db}=fixture(t);
  db.exec('PRAGMA foreign_keys=OFF');
  assert.throws(()=>migrateGoalSchema(db),/enabled/);
  db.exec("INSERT INTO orch_runs VALUES('orphan','missing','{}',1,NULL); PRAGMA foreign_keys=ON;");
  assert.throws(()=>migrateGoalSchema(db),/foreign key check failed/);
  assert.equal(goalObjectCount(db),0);
});

test('a concurrent writer prevents examination and migration under the write lock',t=>{
  const {db,root}=fixture(t);
  const competing=new DatabaseSync(path.join(root,'state.sqlite'),{timeout:0});
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(()=>migrateGoalSchema(competing),/locked/);
    assert.equal(goalObjectCount(competing),0);
  } finally {
    db.exec('ROLLBACK');
    competing.close();
  }
  assert.equal(migrateGoalSchema(db).status,'ready');
});

test('isolated backup restores legacy data and DDL, and migration preserves all seeded rows and digests',async t=>{
  const {db,root,app}=fixture(t,{normal:true});
  const {id}=app.dialogs.create();
  app.dialogs.carry(id,{sameRequest:true});
  db.exec(`INSERT INTO orch_projects VALUES('project','{"policy":"legacy"}');
    INSERT INTO jobs(id,body,approval,state) VALUES('run','{"contractDigest":"original"}','original-approval','completed');
    INSERT INTO orch_runs VALUES('run','project','{"frozen":true}',1,NULL);
    INSERT INTO attempts(a,j,state,proof) VALUES('a','run','verified','{"digest":"original-proof"}');
    INSERT INTO orch_stages VALUES('run','planner','a','existing output');
    INSERT INTO inbox VALUES('run','delivery','original-delivery');`);
  const objects=legacySchema(db);
  const contents=source=>objects.filter(o=>o.type==='table').map(({name})=>[
    name,source.prepare('SELECT * FROM "'+name+'" ORDER BY rowid').all(),
  ]);
  const before=contents(db), backupPath=path.join(root,'before.sqlite'), restorePath=path.join(root,'restored.sqlite');
  await backup(db,backupPath);
  assert.equal(migrateGoalSchema(db).status,'ready');
  assert.deepEqual(contents(db),before);
  assert.deepEqual(legacySchema(db),objects);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  const snapshot=new DatabaseSync(backupPath,{readOnly:true});
  try { await backup(snapshot,restorePath); } finally { snapshot.close(); }
  const restored=new DatabaseSync(restorePath);
  try {
    assert.equal(inspectGoalSchema(restored).status,'legacy');
    assert.equal(goalObjectCount(restored),0);
    assert.deepEqual(contents(restored),before);
    assert.deepEqual(legacySchema(restored),objects);
    assert.deepEqual(restored.prepare('PRAGMA foreign_key_check').all(),[]);
    assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(migrateGoalSchema(restored).status,'ready');
    assert.deepEqual(contents(restored),before);
  } finally { restored.close(); }
});
