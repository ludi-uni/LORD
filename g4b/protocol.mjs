import {workers,workerChoice} from './worker-policy.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
export const hash=b=>createHash('sha256').update(b).digest('hex');
export const routes=JSON.parse(fs.readFileSync(new URL('./routes.json',import.meta.url)));
// Preserve the G4-B default allowlist. New roles require an explicit approved priority list.
const defaultPriority=[...routes].sort((a,b)=>a.priority-b.priority||a.id.localeCompare(b.id)).map(r=>r.id);
import {hierarchyRoutes} from './hierarchy-fixture.mjs';
import {workspaceRoutes} from './workspace-profile.mjs';routes.push(...hierarchyRoutes,...workspaceRoutes);
export const profiles=JSON.parse(fs.readFileSync(new URL('./provider-profiles.json',import.meta.url)));
for(const [driver,p] of Object.entries(profiles)){
  if(driver==='codex')continue;
  const base={driver,role:p.role,classification:'synthetic',costRevision:2,maxJPY:p.maxJPY,priority:10,capabilities:['ranges-v1']};
  routes.push({...base,id:driver+'-replay',model:driver+'-fixture',destination:'offline',qualified:true}, {...base,id:driver+'-native',model:p.model,destination:p.destination,qualified:p.enabled&&p.qualification.includes('LIVE_QUALIFIED')&&!p.qualification.includes('BLOCKED')});
}
for(const [driver,p] of Object.entries(workers)){
 const base={driver,role:p.role,classification:'synthetic',costRevision:2,maxJPY:p.maxJPY,priority:p.priority,capabilities:['ranges-v1']};
 routes.push({...base,id:driver+'-replay',model:driver+'-fixture',destination:'offline',qualified:true},{...base,id:driver+'-native',model:p.model,destination:p.destination,qualified:false});
}
export function select(contract,priority=defaultPriority) {
  assert.ok(Object.keys(contract).every(k=>['classification','destination','role','model','capability','costRevision','maxJPY','attempt','worker'].includes(k)));assert.ok(contract.model===null||typeof contract.model==='string'&&contract.model.length>0);assert.ok(Array.isArray(priority)&&priority.every(id=>typeof id==='string'));
  const {classification,destination,role,model,capability,costRevision,maxJPY}=contract;
  const chosen=contract.worker?workerChoice(contract):null;
  const eligible=routes.filter(r=>(chosen?r.driver===chosen:!Object.hasOwn(workers,r.driver))&&priority.includes(r.id)&&r.qualified&&classification==='synthetic'&&r.classification===classification&&r.destination===destination&&r.role===role&&(!model||r.model===model)&&r.capabilities.includes(capability)&&costRevision===2&&r.costRevision===costRevision&&r.maxJPY===maxJPY&&maxJPY===0);
  assert.ok(eligible.length,'no qualified route');return eligible.sort((a,b)=>priority.indexOf(a.id)-priority.indexOf(b.id)||a.priority-b.priority)[0];
}
export const ops=['describe','availability','start','status','collect','cancel','health'];
export async function* frames(stream){let tail=Buffer.alloc(0),total=0;for await(const chunk of stream){total+=chunk.length;assert.ok(total<=524288);tail=Buffer.concat([tail,chunk]);let i;while((i=tail.indexOf(10))>=0){assert.ok(i<=160000);yield JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(tail.subarray(0,i)));tail=tail.subarray(i+1)}assert.ok(tail.length<=160000)}assert.equal(tail.length,0)}
export const send=(s,obj)=>s.write(JSON.stringify(obj)+'\n');
