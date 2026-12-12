import assert from 'node:assert/strict';
import {plannerRecoveryGateSql} from './planner-slot-recovery.mjs';
import {r22InsertSql,r22TransferSql,r22HoldActiveSql} from './swe2-qualification.mjs';

const order=['planner','instructor','worker','reviewer'];
// These presets still identify historical grants and the protected legacy slot.
// New project permissions bind the actual host-registered routes instead.
export function isNormalPreset(routes){
  return routes?.length===order.length&&order.every((role,i)=>{
    const s=routes[i],worker=role==='worker';
    if(s.role!==role||s.kind!=='cli')return false;
    if(role==='planner')return (s.connection==='codex'&&s.model==='gpt-6.2-sol'&&s.destination==='OpenAI / Codex')||
      (s.connection==='claude'&&s.model==='opus'&&s.destination==='Anthropic / Claude Code');
    return s.connection===(worker?'devin':'codex')&&s.model===(worker?'swe-2-medium':'gpt-6.2-sol')&&
      s.destination===(worker?'Cognition / Devin CLI':'OpenAI / Codex');
  });
}
const isPreviousPreset=routes=>routes?.length===order.length&&order.every((role,i)=>{
 const s=routes[i],worker=role==='worker';
 return s.role===role&&s.kind==='cli'&&s.connection===(worker?'devin':'codex')&&s.model===(worker?'swe-2-medium':'gpt-6.2-sol')&&s.destination===(worker?'Cognition / Devin CLI':'OpenAI / Codex');
});
const table="CREATE TABLE orch_normal_approvals(run TEXT PRIMARY KEY,project TEXT NOT NULL,permission TEXT NOT NULL,contract TEXT NOT NULL,digest TEXT NOT NULL,started INTEGER NOT NULL DEFAULT 0 CHECK(started IN(0,1)))";
export const normalLaneTable="CREATE TABLE orch_normal_lanes(a TEXT PRIMARY KEY, run TEXT NOT NULL UNIQUE REFERENCES orch_runs(id), project TEXT NOT NULL REFERENCES orch_projects(id))";
const joinScope=`FROM orch_normal_approvals g JOIN orch_runs r ON r.id=g.run JOIN jobs j ON j.id=g.run
 JOIN orch_projects p ON p.id=g.project JOIN attempts a ON a.a=NEW.a AND a.j=g.run
 JOIN orch_stages s ON s.run=g.run AND s.attempt=a.a AND s.role=a.p`;
const approvalConditions=`r.project=g.project AND json_extract(r.contract,'$.projectId')=p.id AND r.contract=g.contract
 AND json_extract(r.contract,'$.normalPermissionId')=g.permission AND json_extract(p.data,'$.normalPermissionId')=g.permission
 AND json_extract(r.contract,'$.classification')=json_extract(p.data,'$.classification')
 AND coalesce(json_extract(r.contract,'$.projectSnapshot.permissionGeneration'),0)=coalesce(json_extract(p.data,'$.permissionGeneration'),0)
 AND j.approval=g.digest AND j.approver='paired-web-owner' AND j.state='running' AND a.state='reserved'
 AND j.due=json_extract(r.contract,'$.due') AND j.due>unixepoch('subsec')*1000`;
const contractConditions=approvalConditions+" AND json_array_length(r.contract,'$.routes')=4";
// The project configuration, frozen stage and permitted destination must agree.
function stageCondition(role, index, connection, model, destination){
  const stage=field=>"json_extract(r.contract,'$.routes["+index+"]."+field+"')";
  return `${stage('role')}='${role}' AND ${stage('kind')}='cli'
    AND ${stage('connection')}='${connection}' AND ${stage('model')}='${model}' AND ${stage('destination')}='${destination}'
    AND json_extract(p.data,'$.roles.${role}')='${connection}' AND json_extract(p.data,'$.roleModels.${role}')='${model}'
    AND EXISTS(SELECT 1 FROM orch_connections dest,json_each(dest.classes) cls WHERE dest.id='${connection}' AND cls.value=json_extract(p.data,'$.classification'))`;
}
const stages=order.map((role,index)=>{
  if(role==='worker')return stageCondition(role,index,'devin','swe-2-medium','Cognition / Devin CLI');
  const codex=stageCondition(role,index,'codex','gpt-6.2-sol','OpenAI / Codex');
  if(role!=='planner')return codex;
  const opus=stageCondition(role,index,'claude','opus','Anthropic / Claude Code');
  return `((${codex}) OR (${opus}))`;
});
const valid=[contractConditions,...stages].join(' AND ');
const first=`EXISTS(SELECT 1 ${joinScope} WHERE ${valid} AND g.started=0 AND s.role='planner')`;
const next=`EXISTS(SELECT 1 ${joinScope} JOIN attempts prev ON prev.a=OLD.a AND prev.j=g.run
 JOIN orch_stages prior ON prior.run=g.run AND prior.attempt=prev.a AND prior.role=prev.p
 WHERE ${valid} AND g.started=1 AND prev.state='verified' AND length(trim(prior.output))>0 AND
 ((prior.role='planner' AND s.role='instructor') OR (prior.role='instructor' AND s.role='worker') OR (prior.role='worker' AND s.role='reviewer')))`;
// The historical slot protection remains pinned byte-for-byte. Only normal lanes
// accept an approval-relative deadline and a reviewed transition into a new round.
const withLease=conditions=>conditions.replace("j.due=json_extract(r.contract,'$.due')",`(
   (json_type(r.contract,'$.executionLeaseMs') IS NULL AND j.due=json_extract(r.contract,'$.due')) OR
   (json_extract(r.contract,'$.executionLeaseMs')=86400000 AND j.approvedAt<=json_extract(r.contract,'$.due')
    AND j.due=j.approvedAt+86400000 AND j.due<=json_extract(r.contract,'$.executionDue')))`);
const stageHistory='(SELECT run,role,attempt,output,0 AS iteration FROM orch_stages UNION ALL SELECT run,role,attempt,output,iteration FROM orch_goal_iterations)';
// Only the project owner can select from registered adapters. Recheck the exact
// ordered routes captured on opt-in (including kind, destination and version),
// project model defaults, allowed list and live classification at every handoff.
const routeCount="json_array_length(r.contract,'$.routes')";
const orderedRoles=sequence=>sequence.map((role,i)=>`json_extract(r.contract,'$.routes[${i}].role')='${role}'`).join(' AND ');
const routeField=field=>`json_extract(route.value,'$.${field}')`;
const projectField=field=>`json_extract(p.data,'$.${field}.'||${routeField('role')})`;
const pinnedRoutes=`json_type(p.data,'$.normalRoutes')='array'
 AND json_array_length(p.data,'$.normalRoutes')=${routeCount}
 AND ((${routeCount}=3 AND json_type(p.data,'$.roles.instructor') IS NULL AND json_type(r.contract,'$.goalMode') IS NULL AND ${orderedRoles(['planner','worker','reviewer'])})
   OR (${routeCount}=4 AND ${orderedRoles(order)}))
 AND NOT EXISTS(SELECT 1 FROM json_each(r.contract,'$.routes') route WHERE NOT coalesce((
   json_remove(route.value,'$.permission')=json_extract(p.data,'$.normalRoutes['||route.key||']')
   AND ${routeField('kind')} IN ('cli','sdk','api')
   AND ${routeField('connection')}=${projectField('roles')}
   AND json_type(route.value,'$.model') IN ('text','null')
   AND json_type(p.data,'$.roleModels.'||${routeField('role')}) IN ('text','null')
   AND ${routeField('model')} IS ${projectField('roleModels')}
   AND EXISTS(SELECT 1 FROM json_each(p.data,'$.allowed') perm WHERE perm.value=${routeField('connection')})
   AND EXISTS(SELECT 1 FROM orch_connections dest,json_each(dest.classes) cls
     WHERE dest.id=${routeField('connection')} AND cls.value=json_extract(p.data,'$.classification'))
 ),0))`;
const scopedValid=`${withLease(approvalConditions)} AND ((${pinnedRoutes}) OR
 (json_type(p.data,'$.normalRoutes') IS NULL AND ${routeCount}=4 AND ${stages.join(' AND ')}))`;
function laneGuards(previous=false){
const leasedValid=previous?withLease(valid):scopedValid;
const normalFirst=first.replace(valid,leasedValid);
const fromPlanner=previous?"s.role='instructor'":`((${routeCount}=3 AND s.role='worker') OR (${routeCount}=4 AND s.role='instructor'))`;
const normalNext=`EXISTS(SELECT 1 ${joinScope.replace('JOIN orch_stages s','JOIN '+stageHistory+' s')}
 JOIN attempts prev ON prev.a=OLD.a AND prev.j=g.run
 JOIN ${stageHistory} prior ON prior.run=g.run AND prior.attempt=prev.a AND prior.role=prev.p
 WHERE ${leasedValid} AND g.started=1 AND prev.state='verified' AND length(trim(prior.output))>0
 AND (s.iteration=0 OR (json_extract(r.contract,'$.goalMode')=1 AND s.iteration BETWEEN 1 AND 7
   AND EXISTS(SELECT 1 FROM orch_goal_runs goal WHERE goal.run=g.run AND goal.iteration=s.iteration
     AND goal.state='working' AND goal.review IS NOT NULL)))
 AND ((prior.iteration=s.iteration AND ((prior.role='planner' AND ${fromPlanner}) OR
   (prior.role='instructor' AND s.role='worker') OR (prior.role='worker' AND s.role='reviewer')))
   OR (prior.role='reviewer' AND s.role='instructor' AND s.iteration=prior.iteration+1)))`;
const laneInsert=`CREATE TRIGGER orch_normal_lane_insert BEFORE INSERT ON orch_normal_lanes WHEN NOT (${normalFirst} AND NEW.run=(SELECT j FROM attempts WHERE a=NEW.a) AND NEW.project=(SELECT project FROM orch_runs WHERE id=NEW.run)) BEGIN SELECT RAISE(ABORT,'normal project lane denied'); END`;
const laneTransfer=`CREATE TRIGGER orch_normal_lane_transfer BEFORE UPDATE ON orch_normal_lanes WHEN NOT (${normalNext} AND NEW.run=OLD.run AND NEW.project=OLD.project) BEGIN SELECT RAISE(ABORT,'normal project lane denied'); END`;
return {
  insert:laneInsert.replace(`(${normalFirst} AND`, `(${laneConflicts(false)} AND ${normalFirst} AND`),
  transfer:laneTransfer.replace(`(${normalNext} AND`, `(${laneConflicts(true)} AND ${normalNext} AND`)
};
}
const marker="CREATE TRIGGER orch_normal_claim AFTER INSERT ON orch_normal_lanes WHEN EXISTS(SELECT 1 FROM orch_stages s JOIN orch_normal_approvals g ON g.run=s.run WHERE s.attempt=NEW.a AND s.role='planner') BEGIN UPDATE orch_normal_approvals SET started=1 WHERE run=(SELECT run FROM orch_stages WHERE attempt=NEW.a) AND started=0; END";
const legacyMarker="CREATE TRIGGER orch_normal_claim AFTER INSERT ON slot WHEN EXISTS(SELECT 1 FROM orch_stages s JOIN orch_normal_approvals g ON g.run=s.run WHERE s.attempt=NEW.a AND s.role='planner') BEGIN UPDATE orch_normal_approvals SET started=1 WHERE run=(SELECT run FROM orch_stages WHERE attempt=NEW.a) AND started=0; END";
const laneDelete="CREATE TRIGGER orch_normal_lane_hold BEFORE DELETE ON orch_normal_lanes WHEN EXISTS(SELECT 1 FROM attempts t WHERE t.a=OLD.a AND t.state NOT IN ('verified','rejected')) BEGIN SELECT RAISE(ABORT,'normal project lane active'); END";
// The pinned legacy slot triggers stay byte-for-byte intact. This separate guard
// keeps their one-at-a-time path disjoint from normal-project lanes.
const legacyExclusion="CREATE TRIGGER orch_normal_legacy_exclusion BEFORE INSERT ON slot WHEN EXISTS(SELECT 1 FROM orch_normal_lanes) OR EXISTS(SELECT 1 FROM orch_stages s JOIN orch_normal_approvals g ON g.run=s.run WHERE s.attempt=NEW.a) BEGIN SELECT RAISE(ABORT,'normal project lanes are active'); END";
const folderPath=alias=>`lower(replace(json_extract(${alias}.contract,'$.projectSnapshot.folder.path'),'/','\\'))`;
const oldPath=folderPath('other'),newPath=folderPath('current');
const laneConflicts=transfer=>`NOT EXISTS(SELECT 1 FROM slot)
 AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.id<>NEW.run AND j.state IN ('running','approved')
   AND NOT EXISTS(SELECT 1 FROM orch_normal_lanes l WHERE l.run=j.id))
 AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.j<>NEW.run AND a.state IN ('reserved','sending')
   AND NOT EXISTS(SELECT 1 FROM orch_normal_lanes l WHERE l.a=a.a))
 AND ${transfer?'1':'(SELECT count(*) FROM orch_normal_lanes)<coalesce((SELECT limit_count FROM orch_parallel_settings WHERE singleton=1),0)'}
 AND NOT EXISTS(SELECT 1 FROM orch_normal_lanes l WHERE ${transfer?'l.run<>NEW.run AND ':''}l.project=NEW.project)
 AND NOT EXISTS(SELECT 1 FROM orch_normal_lanes l JOIN orch_runs other ON other.id=l.run JOIN orch_runs current ON current.id=NEW.run
   WHERE ${transfer?'l.run<>NEW.run AND ':''}json_extract(other.contract,'$.projectSnapshot.folder.root')=json_extract(current.contract,'$.projectSnapshot.folder.root')
   AND (${oldPath}=${newPath} OR instr(${oldPath},${newPath}||'\\')=1 OR instr(${newPath},${oldPath}||'\\')=1))`;
const {insert:guardedLaneInsert,transfer:guardedLaneTransfer}=laneGuards();
// The base GOAL schema already includes orch_normal_lanes. Only remove the
// complete, exact opt-in extension from its fingerprint, never an unknown guard.
const projectPermissionSchema=new Map([
  ['orch_normal_approvals',['table','orch_normal_approvals',table]],
  ['orch_normal_claim',['trigger','orch_normal_lanes',marker]],
  ['orch_normal_lane_insert',['trigger','orch_normal_lanes',guardedLaneInsert]],
  ['orch_normal_lane_transfer',['trigger','orch_normal_lanes',guardedLaneTransfer]],
  ['orch_normal_lane_hold',['trigger','orch_normal_lanes',laneDelete]],
  ['orch_normal_legacy_exclusion',['trigger','slot',legacyExclusion]]
]);
export function withoutProjectPermissionSchema(objects){
  const extension=objects.filter(o=>projectPermissionSchema.has(o.name));
  if(extension.length!==projectPermissionSchema.size||!extension.every(o=>{
    const [type,owner,sql]=projectPermissionSchema.get(o.name);
    return o.type===type&&o.tbl_name===owner&&o.sql===sql;
  }))return objects;
  return objects.filter(o=>!projectPermissionSchema.has(o.name));
}
const protectedInsert=r22InsertSql.replace(' OR EXISTS(SELECT 1 FROM slot)', ' AND NOT '+first+' OR EXISTS(SELECT 1 FROM slot)');
const protectedTransfer=r22TransferSql.replace(' BEFORE UPDATE ON slot BEGIN',' BEFORE UPDATE ON slot WHEN NOT '+next+' BEGIN');
const shape=(c,name)=>c.q('select sql from sqlite_schema where name=?',name)?.sql;
const norm=s=>s?.trim().replace(/;$/,'');
const previousValid=`r.project=g.project AND json_extract(r.contract,'$.projectId')=p.id AND r.contract=g.contract
 AND json_extract(r.contract,'$.normalPermissionId')=g.permission AND json_extract(p.data,'$.normalPermissionId')=g.permission
 AND json_extract(r.contract,'$.classification')=json_extract(p.data,'$.classification')
 AND coalesce(json_extract(r.contract,'$.projectSnapshot.permissionGeneration'),0)=coalesce(json_extract(p.data,'$.permissionGeneration'),0)
 AND j.approval=g.digest AND j.approver='paired-web-owner' AND j.state='running' AND a.state='reserved'
 AND j.due=json_extract(r.contract,'$.due') AND j.due>unixepoch('subsec')*1000
 AND json_array_length(r.contract,'$.routes')=4 AND `+order.map((role,i)=>{
 const key=(field)=>"json_extract(r.contract,'$.routes["+i+"]."+field+"')";
 const id=role==='worker'?'devin':'codex',model=role==='worker'?'swe-2-medium':'gpt-6.2-sol',destination=role==='worker'?'Cognition / Devin CLI':'OpenAI / Codex';
 return `${key('role')}='${role}' AND ${key('connection')}='${id}' AND ${key('model')}='${model}'
   AND ${key('kind')}='cli' AND ${key('destination')}='${destination}'
   AND json_extract(p.data,'$.roles.${role}')='${id}' AND json_extract(p.data,'$.roleModels.${role}')='${model}'
   AND EXISTS(SELECT 1 FROM orch_connections dest,json_each(dest.classes) cls WHERE dest.id='${id}' AND cls.value=json_extract(p.data,'$.classification'))`;
}).join(' AND ');
const previousFirst=`EXISTS(SELECT 1 ${joinScope} WHERE ${previousValid} AND g.started=0 AND s.role='planner')`;
const previousNext=`EXISTS(SELECT 1 ${joinScope} JOIN attempts prev ON prev.a=OLD.a AND prev.j=g.run
 JOIN orch_stages prior ON prior.run=g.run AND prior.attempt=prev.a AND prior.role=prev.p
 WHERE ${previousValid} AND g.started=1 AND prev.state='verified' AND length(trim(prior.output))>0 AND
 ((prior.role='planner' AND s.role='instructor') OR (prior.role='instructor' AND s.role='worker') OR (prior.role='worker' AND s.role='reviewer')))`;
export function previousNormalProjectPolicyShapes(){
 return {approvals:table,claim:marker,dialogSlot:r22InsertSql.replace(' OR EXISTS(SELECT 1 FROM slot)', ' AND NOT '+previousFirst+' OR EXISTS(SELECT 1 FROM slot)'),
  noTransfer:r22TransferSql.replace(' BEFORE UPDATE ON slot BEGIN',' BEFORE UPDATE ON slot WHEN NOT '+previousNext+' BEGIN')};
}
// Recovery tools also operate on installations predating project lanes.
export function normalRecoveryPolicyReady(c){
 if(normalProjectPolicyReady(c)&&legacySlotReady(c))return true;
 return !shape(c,'orch_normal_lanes')&&norm(shape(c,'orch_normal_approvals'))===table&&
  norm(shape(c,'orch_normal_claim'))===norm(legacyMarker)&&norm(shape(c,'r22_dialog_slot'))===norm(protectedInsert)&&
  norm(shape(c,'r22_no_transfer'))===norm(protectedTransfer)&&
  [norm(r22HoldActiveSql),norm(plannerRecoveryGateSql)].includes(norm(shape(c,'r22_hold_active')));
}
function legacySlotReady(c){
 return [norm(r22HoldActiveSql),norm(plannerRecoveryGateSql)].includes(norm(shape(c,'r22_hold_active')))&&
   norm(shape(c,'r22_dialog_slot'))===norm(protectedInsert)&&norm(shape(c,'r22_no_transfer'))===norm(protectedTransfer);
}
function standardSlot(c){
 return !c.q("select 1 from sqlite_schema where name='localRelease' or name glob 'r22_*'");
}
function knownLanes(c,guards){
 return norm(shape(c,'orch_normal_lanes'))===normalLaneTable&&
   norm(shape(c,'orch_normal_lane_insert'))===norm(guards.insert)&&norm(shape(c,'orch_normal_lane_transfer'))===norm(guards.transfer)&&
   norm(shape(c,'orch_normal_lane_hold'))===norm(laneDelete)&&norm(shape(c,'orch_normal_legacy_exclusion'))===norm(legacyExclusion);
}
export function normalProjectPolicyReady(c){
 return norm(shape(c,'orch_normal_approvals'))===table&&norm(shape(c,'orch_normal_claim'))===norm(marker)&&
   (standardSlot(c)||legacySlotReady(c))&&knownLanes(c,{insert:guardedLaneInsert,transfer:guardedLaneTransfer});
}
export function installNormalProjectPolicy(c){
 return c.tx(()=>{
   if(normalProjectPolicyReady(c))return;
   const lanesExist=!!c.q("select 1 from sqlite_schema where type='table' and name='orch_normal_lanes'");
   assert.ok(!c.q('select 1 from slot')&&(!lanesExist||!c.q('select 1 from orch_normal_lanes'))&&!c.q("select 1 from jobs where state in ('approved','running')")&&!c.q("select 1 from attempts where state in ('sending','reserved')"),'Execution is active');
   // Normal local and Access databases have no historical R2.2 qualification
   // system. Install project-only guards, without introducing any trial grants.
   if(standardSlot(c)){
     assert.equal(norm(shape(c,'orch_normal_lanes')),normalLaneTable,'Unexpected project lane table');
     assert.ok(!c.q("select 1 from sqlite_schema where name glob 'orch_normal_*' and name<>'orch_normal_lanes'"),'Unexpected project permission policy');
     assert.ok(!c.q("select 1 from orch_projects where json_extract(data,'$.normalPermissionId') is not null"),'Unexpected permission before initial policy installation');
     c.db.exec([table,guardedLaneInsert,guardedLaneTransfer,laneDelete,legacyExclusion,marker].join(';'));
     assert.ok(normalProjectPolicyReady(c),'Project permission policy installation unconfirmed');
     return;
   }
   // Upgrade only the two recognized project lane guards. Keep the legacy
   // slot, recovery policy and all existing approvals exactly as installed.
   if(legacySlotReady(c)&&norm(shape(c,'orch_normal_approvals'))===table&&norm(shape(c,'orch_normal_claim'))===norm(marker)&&knownLanes(c,laneGuards(true))){
     c.db.exec(['DROP TRIGGER orch_normal_lane_insert','DROP TRIGGER orch_normal_lane_transfer',guardedLaneInsert,guardedLaneTransfer].join(';'));
     assert.ok(normalProjectPolicyReady(c),'Project lane upgrade unconfirmed');
     return;
   }
   const previous=previousNormalProjectPolicyShapes(),previousInsert=previous.dialogSlot,previousTransfer=previous.noTransfer;
   for(const [name,expected] of Object.entries({r22_hold_active:r22HoldActiveSql}))assert.equal(norm(shape(c,name)),norm(expected),'Unknown base protection: '+name);
   const oldApproval=shape(c,'orch_normal_approvals'),oldClaim=shape(c,'orch_normal_claim');
   const codexOnlyUpgrade=norm(shape(c,'r22_dialog_slot'))===norm(previousInsert);
   if(oldApproval||oldClaim){
     assert.equal(norm(oldApproval),norm(table),'Unknown project permission table');
     assert.ok([norm(marker),norm(legacyMarker)].includes(norm(oldClaim)),'Unknown project permission claim trigger');
     assert.ok([norm(protectedInsert),norm(previousInsert)].includes(norm(shape(c,'r22_dialog_slot'))),'Unknown previous normal permission guard');
     assert.ok([norm(protectedTransfer),norm(previousTransfer)].includes(norm(shape(c,'r22_no_transfer'))),'Unknown previous normal transfer guard');
     if(lanesExist)assert.ok(knownLanes(c,laneGuards(true))||knownLanes(c,laneGuards()),'Unknown previous project lane guard');
   }else{
     assert.ok(!c.q("select 1 from sqlite_schema where name glob 'orch_normal_*' and name<>'orch_normal_lanes'"),'Unexpected project permission policy');
     if(lanesExist)assert.equal(norm(shape(c,'orch_normal_lanes')),normalLaneTable,'Unexpected project lane table');
     assert.ok(!c.q("select 1 from orch_projects where json_extract(data,'$.normalPermissionId') is not null"),'Unexpected permission before initial policy installation');
     for(const [name,expected] of Object.entries({r22_dialog_slot:r22InsertSql,r22_no_transfer:r22TransferSql}))assert.equal(norm(shape(c,name)),norm(expected),'Unknown base protection: '+name);
   }
   assert.ok(protectedInsert!==r22InsertSql&&protectedTransfer!==r22TransferSql);
   const statements=['DROP TRIGGER r22_dialog_slot','DROP TRIGGER r22_no_transfer'];
   if(!oldApproval)statements.push(table);
   if(oldClaim)statements.push('DROP TRIGGER orch_normal_claim');
   for(const name of ['orch_normal_lane_insert','orch_normal_lane_transfer','orch_normal_lane_hold','orch_normal_legacy_exclusion'])statements.push('DROP TRIGGER IF EXISTS '+name);
   statements.push('DROP TABLE IF EXISTS orch_normal_lanes',normalLaneTable,protectedInsert,protectedTransfer,guardedLaneInsert,guardedLaneTransfer,laneDelete,legacyExclusion,marker);
   c.db.exec(statements.join(';'));
   // Old grants could only have been issued for the Codex/Codex/Devin/Codex preset.
   // Revoke anything else, including grants attached to a newly changed planner route.
   for(const row of codexOnlyUpgrade?c.db.prepare('select id,data from orch_projects').all():[]){
     const p=JSON.parse(row.data);
     if(!p.normalPermissionId)continue;
     const routes=order.map(role=>{const id=p.roles?.[role],destination=id==='claude'?'Anthropic / Claude Code':id==='devin'?'Cognition / Devin CLI':'OpenAI / Codex';return {role,kind:'cli',connection:id,model:p.roleModels?.[role],destination};});
     if(!isPreviousPreset(routes)){delete p.normalPermissionId;p.permissionGeneration=(p.permissionGeneration??0)+1;c.db.prepare('update orch_projects set data=? where id=?').run(JSON.stringify(p),row.id);}
   }
   assert.ok(normalProjectPolicyReady(c),'Project permission policy installation unconfirmed');
 });
}
