import assert from 'node:assert/strict';

// Existing b3Contract rows remain immutable. Every successor links the current
// public plan to one newly bound contract in the same transaction as its creation.
export function migratePlanHistory(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.ok(db.prepare("select 1 from sqlite_schema where name='request_members' and type='table'").get());
    db.exec(`CREATE TABLE IF NOT EXISTS plan_successors(
      job TEXT NOT NULL PRIMARY KEY, predecessor TEXT NOT NULL UNIQUE, id TEXT NOT NULL, rev INTEGER NOT NULL CHECK(rev>0),
      kind TEXT NOT NULL CHECK(kind IN ('expired','verification-failed','improvement')), CHECK(job<>predecessor));
      CREATE TABLE IF NOT EXISTS request_plan_roots(request_id TEXT PRIMARY KEY NOT NULL, job TEXT UNIQUE NOT NULL);`);
    db.prepare('select job,predecessor,id,rev,kind from plan_successors limit 0');
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
}
export const hasHistory=c=>!!c.q("select 1 from sqlite_schema where type='table' and name='plan_successors'");
export const contractLink=(c,id)=> (hasHistory(c)?c.q('select id,rev from plan_successors where job=?',id):null)??c.q('select id,rev from b3Contract where job=?',id);
export const currentForDialog=(c,id)=> (hasHistory(c)?c.q('select job from plan_successors where id=? order by rowid desc limit 1',id):null)??c.q('select job from b3Contract where id=?',id);
export const latestSuccessor=c=>hasHistory(c)?c.q('select jobs.* from plan_successors p join jobs on jobs.id=p.job order by p.rowid desc limit 1'):null;
export const scopedPlans=c=>!!c.q("select 1 from sqlite_schema where type='table' and name='request_plan_roots'");
export const requestOf=(c,kind,id)=>c.q('select request_id from request_members where kind=? and record_id=?',kind,id)?.request_id??null;
export function publicPlanRows(c,legacyId) {
  if(!scopedPlans(c))return [];
  return c.db.prepare(`with recursive visible(id) as (
    select job from request_plan_roots union select ? where ? is not null
    union select p.job from plan_successors p join visible v on v.id=p.predecessor
    union select p.predecessor from plan_successors p join visible v on v.id=p.job
  ) select j.*,m.request_id from visible v join jobs j on j.id=v.id
    left join request_members m on m.kind='job' and m.record_id=j.id`).all(legacyId,legacyId);
}
export function currentForRequest(c,visible,request) {
  if(!request)return null;
  const candidates=visible.filter(j=>j.request_id===request&&!c.q("select 1 from plan_successors where predecessor=? and kind<>'improvement'",j.id));
  return candidates.length===1?candidates[0]:null;
}
export const wasCurrent=(c,id)=>hasHistory(c)&&!!c.q('select 1 from plan_successors where predecessor=?',id);
export function recordSuccessor(c,row) {
  assert.ok(c.db.isTransaction&&hasHistory(c));
  c.u('insert into plan_successors(job,predecessor,id,rev,kind) values(?,?,?,?,?)',row.job,row.predecessor,row.dialog,row.revision,row.kind);
}