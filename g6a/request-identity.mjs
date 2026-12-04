import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export const m3Version=1;
export const explicitId=v=>typeof v==='string'&&/^req-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const at="CAST(unixepoch('subsec')*1000 AS INTEGER)";
const has=c=>!!c.q("select 1 from sqlite_schema where type='table' and name='m3_schema'");

// No startup migration and no population from historical records. M2 is independent.
export function migrateM3(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS m3_schema(version INTEGER PRIMARY KEY CHECK(version=1));
      INSERT OR IGNORE INTO m3_schema VALUES(1);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>0));
      CREATE TABLE IF NOT EXISTS request_members(
        kind TEXT NOT NULL CHECK(kind IN ('dialog','job')), record_id TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES requests(id),
        evidence TEXT NOT NULL CHECK((kind='dialog' AND evidence IN ('new-consultation','carry-confirmed','improvement-fork')) OR (kind='job' AND evidence='contract-handoff')),
        recorded_at INTEGER NOT NULL CHECK(recorded_at>0), PRIMARY KEY(kind,record_id));
      CREATE INDEX IF NOT EXISTS request_members_request ON request_members(request_id);
      CREATE TABLE IF NOT EXISTS request_relations(
        from_id TEXT NOT NULL REFERENCES requests(id),to_id TEXT NOT NULL REFERENCES requests(id),
        kind TEXT NOT NULL CHECK(kind IN ('improvement','derivation','branch')), evidence TEXT NOT NULL CHECK(length(evidence)>0),
        recorded_at INTEGER NOT NULL CHECK(recorded_at>0),CHECK(from_id<>to_id),PRIMARY KEY(from_id,to_id));
      CREATE TRIGGER IF NOT EXISTS m3_member_parent BEFORE INSERT ON request_members
        WHEN NOT EXISTS(SELECT 1 FROM requests WHERE id=NEW.request_id)
        BEGIN SELECT RAISE(ABORT,'missing request'); END;
      CREATE TRIGGER IF NOT EXISTS m3_relation_guard BEFORE INSERT ON request_relations BEGIN
        SELECT RAISE(ABORT,'missing request') WHERE NOT EXISTS(SELECT 1 FROM requests WHERE id=NEW.from_id)
          OR NOT EXISTS(SELECT 1 FROM requests WHERE id=NEW.to_id);
        SELECT RAISE(ABORT,'cyclic request relation') WHERE NEW.from_id IN (
          WITH RECURSIVE ancestors(id) AS (SELECT NEW.to_id UNION SELECT r.to_id FROM request_relations r JOIN ancestors a ON r.from_id=a.id)
          SELECT id FROM ancestors);
      END;
      CREATE TRIGGER IF NOT EXISTS m3_member_immutable BEFORE UPDATE ON request_members BEGIN SELECT RAISE(ABORT,'immutable membership'); END;
      CREATE TRIGGER IF NOT EXISTS m3_relation_immutable BEFORE UPDATE ON request_relations BEGIN SELECT RAISE(ABORT,'immutable relation'); END;
      CREATE TRIGGER IF NOT EXISTS m3_request_immutable BEFORE UPDATE ON requests BEGIN SELECT RAISE(ABORT,'immutable request'); END;`);
    assert.deepEqual(db.prepare('select version from m3_schema').all().map(x=>x.version),[m3Version]);
    for(const [table,cols] of [['requests','id,created_at'],['request_members','kind,record_id,request_id,evidence,recorded_at'],['request_relations','from_id,to_id,kind,evidence,recorded_at']]) db.prepare(`select ${cols} from ${table} limit 0`);
    db.exec('COMMIT');
  } catch(e) {db.exec('ROLLBACK');throw e;}
}
function inTx(c){assert.equal(c.db.isTransaction,true,'identity writes require the existing operation transaction');}
function owner(c,kind,id) {
  const row=c.q('select m.request_id,r.id from request_members m left join requests r on r.id=m.request_id where m.kind=? and m.record_id=?',kind,id);
  if(row)assert.ok(row.id===row.request_id&&explicitId(row.id),'invalid recorded identity');
  return row?.id??null;
}
function member(c,kind,id,request,evidence){c.u(`insert into request_members values(?,?,?,?,${at})`,kind,id,request,evidence);}
export function newConsultation(c,dialog,evidence='new-consultation',parentDialog=null,parentJob=null) {
  if(!has(c))return null;
  inTx(c);
  const prior=parentDialog?owner(c,'dialog',parentDialog):null, bound=parentJob?owner(c,'job',parentJob):null;
  if(bound&&prior!==bound)throw Error('conflicting source membership');
  const request='req-'+randomUUID();
  c.u(`insert into requests values(?,${at})`,request);
  member(c,'dialog',dialog,request,evidence);
  if(prior&&bound)c.u(`insert into request_relations values(?,?,'improvement','improvement-fork',${at})`,request,prior);
  return request;
}
export function carryMembership(c,from,to) {
  if(!has(c))return null;
  inTx(c);
  const request=owner(c,'dialog',from);
  if(request)member(c,'dialog',to,request,'carry-confirmed');
  return request;
}
export function handoffMembership(c,dialog,job) {
  if(!has(c))return null;
  inTx(c);
  const request=owner(c,'dialog',dialog);
  if(request)member(c,'job',job,request,'contract-handoff');
  return request;
}