export const types=['project-execution','provider-qualification'];
export const keys='target goal version outputs requirements constraints scope ops acceptance notVerified routes budget maxJPY workDue acceptUntil destination content classification effects irreversible tools'.split(' ');
export const recordId=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(v);
export const requestId=v=>typeof v==='string'&&/^(?:(?:derived|single)-[a-f0-9]{64}|req-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(v);
const explicitRequestId=v=>typeof v==='string'&&/^req-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
export function sourceRequestReference(value){
  const normalized=typeof value==='string'?value.trim().toLowerCase():'';
  if(explicitRequestId(normalized))return {value:normalized,full:true,suffix:normalized.slice(-10)};
  if(/^[a-f0-9]{10}$/.test(normalized))return {value:normalized,full:false,suffix:normalized};
  return null;
}
export const matchesSourceRequest=(reference,request)=>!!reference&&explicitRequestId(request)&&(reference.full?request===reference.value:request.endsWith(reference.suffix));
export const validSavedSpecificationChoice=choice=>choice&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(choice.dialogId)&&Number.isSafeInteger(choice.revision)&&choice.revision>0&&typeof choice.goal==='string'&&choice.goal.trim().length>0;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const strings=x=>Array.isArray(x)&&x.every(v=>typeof v==='string');
const rows=(x,fn=object)=>Array.isArray(x)&&x.every(fn);
const state=x=>object(x)&&typeof x.key==='string';
const req=x=>object(x)&&requestId(x.id)&&['explicit','derived','single'].includes(x.identity)&&state(x.state)&&rows(x.attention);
const attention=x=>object(x)&&object(x.target)&&typeof x.category==='string'&&typeof x.reason==='string';
const delivery=x=>object(x)&&recordId(x.id)&&digest(x.digest);
const snapshot=x=>object(x)&&x.schemaVersion===1&&object(x.snapshot)&&Number.isSafeInteger(x.snapshot.observedAt);
const page=(x,k,p)=>Number.isSafeInteger(x.total)&&rows(x[k],p)&&(x.nextOffset===null||Number.isSafeInteger(x.nextOffset));
export const authChallenge=(status,headers)=>
  status===401&&headers.get('X-LORD-Auth')==='pairing-required'?'pairing-required':
  status===403&&headers.get('X-LORD-Auth')==='access-required'?'access-required':null;
export class ApiError extends Error {constructor(status,auth=null){super('API '+status);this.status=status;this.auth=auth;}}
export const isTransientReadFailure=error=>error instanceof TypeError||error instanceof ApiError&&[502,503,504].includes(error.status);
export function watchTransientReadRecovery({transient,onRead,target=globalThis,document=globalThis.document,timers=globalThis}={}) {
  if(!transient||typeof onRead!=='function'||!target?.addEventListener||!timers?.setInterval)return()=>{};
  const recover=()=>onRead(),interval=()=>{if(!document?.hidden)onRead();};
  target.addEventListener('online',recover);target.addEventListener('focus',recover);
  const id=timers.setInterval(interval,45000);
  return()=>{target.removeEventListener('online',recover);target.removeEventListener('focus',recover);timers.clearInterval(id);};
}
export async function api(route,{body,signal}={}) {
  if(!/^[a-z][A-Za-z0-9_/?=&%-]*$/.test(route))throw new ApiError(400);
  const r=await fetch('/api/'+route,{cache:'no-store',credentials:'same-origin',redirect:'error',signal,
    ...(body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})});
  const projectWorkspace=route.startsWith('project-workspace/');
  const consultation=body&&(/^dialogs\/([a-zA-Z0-9_-]+)\/turn$/.test(route)||
    /^project-workspace\/[a-zA-Z0-9_-]+\/sessions\/[a-zA-Z0-9_-]+\/turn$/.test(route));
  const receipt=consultation&&/^[0-9a-f-]{36}$/.test(body.request)?r.headers.get('X-LORD-Consultation'):null;
  if(!r.ok){
    const error=new ApiError(r.status,authChallenge(r.status,r.headers));
    if(projectWorkspace){
      const value=await r.json().catch(()=>null);
      if(typeof value?.error==='string')error.message=value.error;
    }
    error.approvalRefused=r.status===409&&r.headers.get('X-LORD-Approval')==='refused-before-dispatch';
    if(consultation){
      error.consultationOutcome=error.auth?'not-sent':'unknown';
      if((projectWorkspace||r.status===409)&&receipt==='not-sent '+body.request)error.consultationOutcome='not-sent';
      if(r.status===409&&receipt==='reply-unavailable '+body.request)error.consultationOutcome='reply-unavailable';
    }
    throw error;
  }
  if(consultation&&receipt!=='recorded '+body.request)throw new ApiError(422);
  try{return await r.json();}catch{throw new ApiError(422);}
}
export function checked(x,kind) {
  const valid=kind==='dialogs'?rows(x,r=>object(r)&&recordId(r.id)&&rows(r.turns)&&rows(r.revisions)):
    kind==='saved-specification'?object(x)&&requestId(x.request)&&/^[a-f0-9]{64}$/.test(x.digest)&&Number.isSafeInteger(x.revision):
    kind==='created'?object(x)&&recordId(x.id):
    kind==='resume'?object(x)&&object(x.current)&&(x.previous===null||object(x.previous)&&typeof x.previous.token==='string'):
    snapshot(x)&&({requests:()=>page(x,'requests',req),attention:()=>page(x,'attention',attention)&&object(x.counts)&&['decide','arrived','working','unknown','degraded','maintenance','waiting'].every(k=>Number.isSafeInteger(x.counts[k])&&x.counts[k]>=0),
      resolved:()=>requestId(x.id),detail:()=>req(x.request)&&rows(x.request.conversations,d=>object(d)&&recordId(d.id)&&rows(d.turns))&&
        rows(x.request.specifications)&&rows(x.request.plans,p=>object(p)&&recordId(p.id)&&state(p.state)&&rows(p.deliveries,delivery)&&rows(p.observations)&&rows(p.records)&&rows(p.runs))&&rows(x.request.relations)&&rows(x.request.membership)&&rows(x.request.handovers)&&rows(x.request.unsettled),
      system:()=>object(x.system)&&rows(x.system.blockReasons)&&rows(x.system.qualifications)&&rows(x.system.unsettled)&&object(x.system.localSlot)&&object(x.system.unlinkedUnknown),
      changes:()=>rows(x.changes,r=>object(r)&&object(r.target)&&typeof r.kind==='string'),approval:()=>validApproval(x.approval)}[kind]?.());
  if(!valid)throw new ApiError(422);
  return x;
}
export async function query(route,kind,signal){return checked(await api(route,{signal}),kind);}
export function validApproval(a) {
  return object(a)&&types.includes(a.kind)&&recordId(a.id)&&typeof a.complete==='boolean'&&typeof a.displayAllowed==='boolean'&&
    (a.compatibility===null||typeof a.compatibility==='string')&&strings(a.blockers)&&strings(a.gaps)&&object(a.existingBoundary)&&
    ['allowed','unknown','blocked'].includes(a.existingBoundary.status)&&strings(a.existingBoundary.reasons)&&strings(a.existingBoundary.unverified)&&
    object(a.afterApproval)&&typeof a.afterApproval.description==='string'&&rows(a.items)&&a.items.length===keys.length&&a.items.every((i,n)=>
      i.key===keys[n]&&['present','none','withheld','unknown','na'].includes(i.status)&&typeof i.required==='boolean'&&Object.hasOwn(i,'value')&&typeof i.source==='string');
}
const stable=x=>Array.isArray(x)?x.map(stable):object(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,stable(x[k])])):x;
const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
export function approvalDiff(a,b) {
  if(!a||!b||a.kind!==b.kind||a.id!==b.id)return ['target'];
  const out=keys.filter((k,i)=>!same(a.items[i],b.items[i]));
  if(!same([a.attempt,a.state,a.complete,a.compatibility,a.displayAllowed,a.existingBoundary,a.blockers,a.gaps],[b.attempt,b.state,b.complete,b.compatibility,b.displayAllowed,b.existingBoundary,b.blockers,b.gaps]))out.push('conditions');
  return out;
}
export function readyBinding(result,a,send){
  return object(result)&&result.status==='ready'&&result.kind===a.kind&&Number.isSafeInteger(result.checkedAt)&&same(result.binding,send.body);
}
export function frozenPayload(a,{precheck=false}={}) {
  if(!validApproval(a)||a.state!=='draft'||!a.complete||a.compatibility!==null||a.gaps.length)return null;
  if(precheck) {
    if(a.existingBoundary.status==='blocked'||a.existingBoundary.reasons.length)return null;
  } else if(!a.displayAllowed||a.existingBoundary.status!=='allowed'||a.blockers.length)return null;
  return approvalBinding(a);
}
export function approvalBinding(a) {
  if(!a||!recordId(a.id)||!types.includes(a.kind)||!Array.isArray(a.items)||!a.items[2])return null;
  const attempt=a.attempt;
  const {value:v,status}=a.items[2];
  if(status!=='present'||!object(v)||!Number.isSafeInteger(v.revision)||v.revision<1||v.consentVersion!==1||!digest(v.digest))return null;
  const body={revision:v.revision,digest:v.digest,consentVersion:1};
  return a.kind===types[0]?{route:`projects/${a.id}/approve`,body}:
    recordId(attempt)&&digest(v.review)?{route:'workspace/approve',body:{id:a.id,attempt,review:v.review,...body}}:null;
}
