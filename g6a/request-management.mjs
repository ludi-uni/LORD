import {explicitId} from './request-identity.mjs';

// Explicit, additive migration. The live server never runs it implicitly.
export function migrateRequestManagement(db){
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('select id from requests limit 0').all();
    db.exec(`create table if not exists request_display(id text primary key not null references requests(id), title text, archived integer not null check(archived in(0,1)));
      create table if not exists request_empty_deletions(id text primary key not null, dialog text unique not null, deleted_at integer not null);`);
    db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e;}
}
const guards=[['b3Turn','id'],['b3Draft','id'],['b3Contract','id or job'],['b3Carry','id or parent'],['pureDialog','id or project'],['jobs','id'],['attempts','j'],['inbox','j'],['plan_successors','id or job or predecessor'],['request_plan_roots','request_id or job'],['request_relations','from_id or to_id'],['request_members','record_id']];
export function requestManagementAvailable(schema){return schema.has('request_display')&&schema.has('request_empty_deletions');}
export function emptyRequest(all,schema,id){
  if(!requestManagementAvailable(schema)||!explicitId(id)||!['b3Chat','b3Turn','b3Draft','b3Contract','m2_observations','request_members','request_relations','attempts','jobs','events','inbox','plan_successors','request_plan_roots'].every(x=>schema.has(x)))return null;
  const members=all('select kind,record_id,evidence from request_members where request_id=?',id);
  if(members.length!==1||members[0].kind!=='dialog'||members[0].evidence!=='new-consultation')return null;
  const dialog=members[0].record_id;
  if(!all('select 1 from b3Chat where id=? and thread is null',dialog).length)return null;
  for(const [table,columns] of guards){
    if(!schema.has(table))continue;
    const where=columns.split(' or ').map(c=>`${c} in (?1,?2)`).join(' or ');
    const sql=`select 1 from ${table} where (${where})${table==='request_members'?" and not (kind='dialog' and record_id=?2 and request_id=?1)":''} limit 1`;
    // Repeated parameters use a CTE with two anonymous bind parameters (node:sqlite).
    if(all('with target(r,d) as (values(?,?)) '+sql.replaceAll('?1','(select r from target)').replaceAll('?2','(select d from target)'),id,dialog).length)return null;
  }
  if(all("select 1 from m2_observations where (id in (?,?) or ref in (?,?)) and not (subject='dialog' and id=? and kind='dialog-created' and ref='') limit 1",id,dialog,id,dialog,dialog).length)return null;
  if(all('select 1 from events where project in (?,?) or instr(data,?)>0 or instr(data,?)>0 limit 1',id,dialog,id,dialog).length)return null;
  if(all('select 1 from jobs where instr(body,?)>0 or instr(body,?)>0 limit 1',id,dialog).length||
    all('select 1 from b3Draft where instr(raw,?)>0 or instr(raw,?)>0 limit 1',id,dialog).length)return null;
  return dialog;
}
export function manageRequest(db,ctx,action,{id,title,ids},visible){
  const {schema,all}=ctx;
  if(!requestManagementAvailable(schema)||!ctx.b3)return null;
  if(action==='delete-empty'){
    if(!Array.isArray(ids)||ids.length===0||ids.length>50||new Set(ids).size!==ids.length)return null;
    const targets=ids.map(id=>visible(id)?[id,emptyRequest(all,schema,id)]:[id,null]);if(targets.some(([,dialog])=>!dialog))return null;
    for(const [id,dialog] of targets){
      db.prepare('insert into request_empty_deletions values(?,?,?)').run(id,dialog,Date.now());
      db.prepare('delete from request_display where id=?').run(id);
      db.prepare('delete from request_members where request_id=?').run(id);
      db.prepare('delete from b3Chat where id=?').run(dialog);
      db.prepare('delete from requests where id=?').run(id);
    }
    return {deleted:targets.length};
  }
  if(!explicitId(id)||!visible(id))return null;
  if(action==='rename'){
    if(typeof title!=='string'||title!==title.trim()||title.length<1||title.length>120||/[\p{C}\u2028\u2029]/u.test(title))return null;
    db.prepare('insert into request_display values(?,?,0) on conflict(id) do update set title=excluded.title').run(id,title);
  }else if(['archive','restore'].includes(action)){
    db.prepare('insert into request_display values(?,null,?) on conflict(id) do update set archived=excluded.archived').run(id,action==='archive'?1:0);
  }else return null;
  return {ok:true};
}
