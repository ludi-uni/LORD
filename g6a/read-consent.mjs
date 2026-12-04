import {createHash} from 'node:crypto';
import {KIND, MARGIN} from './approval.mjs';
import {CONSENT_VERSION,matchesConsent} from './consent-contract.mjs';

export const hashText = value => createHash('sha256').update(value).digest('hex');
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function parseRecord(value) {
  try { const parsed = JSON.parse(value); return object(parsed) ? parsed : null; } catch { return null; }
}
const text = v => typeof v === 'string' && v.trim().length > 0;
const list = (v, test = text) => Array.isArray(v) && v.length > 0 && v.every(test);
const positive = v => Number.isSafeInteger(v) && v > 0;
const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const exactNone = v => object(v) && v.none === true && Object.keys(v).length === 1;
const safePath = v => text(v) && /^(?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\/?$/u.test(v) && !v.split('/').some(s => s === '.' || s === '..');
const validOps = v => list(v, x => ['read','add','edit','delete'].includes(x));
const scalar = v => v === null || ['string','boolean'].includes(typeof v) || Number.isFinite(v);
const jsonValue = (v,depth=0) => depth<12 && (scalar(v) || (Array.isArray(v) ? v.every(x=>jsonValue(x,depth+1)) : object(v)&&Object.values(v).every(x=>jsonValue(x,depth+1))));
// Supplemental redaction; record/field authorization is the primary boundary.
export const sensitive = v => /-----BEGIN|[A-Za-z]:[\\/]|(?:sk-|ghp_|AKIA)[A-Za-z0-9_-]{10,}|(?:password|api[_-]?key|secret|token|authorization)\s*[:=]|https?:\/\/[^/\s]*@/i.test(v);
export const sensitiveValue = v => typeof v==='string' ? sensitive(v) : v!==null&&typeof v==='object' && Object.entries(v).some(([k,x])=>/^(password|secret|token|api[_-]?key|authorization)$/i.test(k)||sensitiveValue(x));
function expected(v) {
  return object(v) && Object.keys(v).length === 1 && (Object.hasOwn(v, 'out') ? jsonValue(v.out) : v.rejected === true);
}
const criterion = v => object(v) && text(v.id) && text(v.requirement) && list(v.cases, c => object(c) && scalar(c.input) && expected(c.expect));
export function acceptanceRecords(value, qualification=false) {
  if (!list(value,c=>criterion(c)&&(qualification||typeof c.required==='boolean')) || (!qualification&&!value.some(c=>c.required))) return null;
  return value.map(c=>({id:c.id,requirement:c.requirement,required:qualification||c.required,cases:c.cases.map(({input,expect})=>({input,expect}))}));
}

// R2.12 §1.3, in specification order. Only public, explicitly projected fields leave this module.
export function consentItems(kind, job, body, trial = null) {
  const b = body ?? {}, qualification = kind === KIND.qualification, publicBody = ['PUBLIC','synthetic'].includes(b.classification);
  const r = b.revision, version = typeof job.body === 'string' && positive(r) && (!qualification || r === 1 && digest(trial?.review))
    ? {revision:r, consentVersion:b.consentVersion===CONSENT_VERSION?CONSENT_VERSION:null, digest:hashText(job.body), ...(qualification ? {review:trial.review} : {})} : undefined;
  const due = positive(b.due) && b.due === job.due ? b.due : undefined;
  const requirements = qualification ? b.requirements : b.brief?.requirements;
  const acceptance = qualification ? b.mandatory : b.brief?.criteria;
  const scope = b.scope;
  const rawEffects = qualification ? b.externalEffects : b.execution?.externalEffects;
  const targets = b.externalEffectTargets;
  const items = [];
  function item(key, field, raw, valid, {none=false, map=v=>v, bodyField=true, applicable=true, withheld=false} = {}) {
    let status = !applicable ? 'na' : raw == null ? 'unknown' : exactNone(raw) ? (none ? 'none' : 'unknown') : valid(raw) ? 'present' : 'unknown';
    const value = status === 'present' ? map(raw) : null;
    if (['present','none'].includes(status) && (withheld || bodyField && (!publicBody || sensitiveValue(value)))) status='withheld';
    items.push({key, status, required:applicable, value:status === 'present' ? value : null, source:field});
  }
  item('target','jobs.id',job.id,text,{bodyField:false});
  item('goal','jobs.body.notes.goal',b.notes?.goal,text);
  item('version',qualification ? 'jobs.body + workspace-trial-proposal.review' : 'jobs.body',version,object,{bodyField:false});
  item('outputs','jobs.body.execution.outputs',b.execution?.outputs,v=>list(v,safePath),{applicable:!qualification});
  item('requirements',qualification ? 'jobs.body.requirements' : 'jobs.body.brief.requirements',requirements,
    v=>list(v,x=>object(x)&&text(x.description)),{map:v=>v.map(x=>x.description)});
  item('constraints','jobs.body.constraints',b.constraints,list,{none:true});
  item('scope','jobs.body.scope.path',scope,v=>list(v,x=>safePath(x?.path)),{none:true,map:v=>v.map(x=>x.path)});
  item('ops','jobs.body.scope.ops',scope,v=>list(v,x=>safePath(x?.path)&&validOps(x?.ops)),{none:true,map:v=>v.map(({path,ops})=>({path,ops}))});
  item('acceptance',qualification ? 'jobs.body.mandatory' : 'jobs.body.brief.criteria',acceptance,
    v=>!!acceptanceRecords(v,qualification),{map:v=>acceptanceRecords(v,qualification)});
  item('notVerified','jobs.body.notVerified',b.notVerified,list);
  const routeModels=v=>object(v)&&list(Object.values(v));
  if(b.consentVersion===CONSENT_VERSION) {
    const p=b.routeProviders;
    item('routes','jobs.body.routes + routeProviders',b.routes,v=>routeModels(v)&&routeModels(p)&&Object.keys(v).length===Object.keys(p).length&&Object.keys(v).every(k=>Object.hasOwn(p,k)),
      {map:v=>Object.fromEntries(Object.entries(v).map(([role,model])=>[role,{model,provider:p[role]}]))});
  } else item('routes','jobs.body.routes',b.routes,routeModels);
  item('budget','jobs.body.budget',b.budget,positive);
  item('maxJPY','jobs.body.maxJPY',b.maxJPY,v=>Number.isFinite(v)&&v>=0);
  item('workDue','jobs.body.due + jobs.due',due,positive,{bodyField:false});
  item('acceptUntil','承認APIの受付余裕 + jobs.due',due == null ? undefined : due-MARGIN[kind],positive,{bodyField:false});
  item('destination','jobs.body.destination',b.destination,text);
  item('content','jobs.body.transmission.content',b.transmission?.content,list);
  item('classification','jobs.body.classification',b.classification,v=>['PUBLIC','synthetic'].includes(v),{bodyField:false});
  item('effects',qualification ? 'jobs.body.externalEffects' : 'jobs.body.execution.externalEffects',
    rawEffects===false ? {none:true} : rawEffects===true ? true : undefined, v=>v===true&&list(targets),{none:true,map:()=>({external:true,targets})});
  item('irreversible','jobs.body.irreversible',b.irreversible,list,{none:true});
  item('tools','jobs.body.tools',b.tools,list,{none:true});
  const tools = items.at(-1), ok = i => i.status==='present'||i.status==='none';
  if (!Object.hasOwn(b,'tools') && items.filter(i=>['scope','ops','destination','effects'].includes(i.key)).every(ok)) tools.required=false;
  return items;
}

export function assessConsent(kind,job,body,trial=null) {
  const items=consentItems(kind,job,body,trial);
  const gaps=items.filter(i=>i.required&&!['present','none'].includes(i.status)).map(i=>i.key);
  const compatibility=body?.consentVersion!==CONSENT_VERSION?'consent-version-unsupported':!matchesConsent(kind,body)?'consent-execution-mismatch':null;
  return {items,gaps,complete:gaps.length===0,compatibility};
}
export function requireConsent(kind,job,body,trial=null) {
  const result=assessConsent(kind,job,body,trial);
  if(job.id!==body?.projectId||!result.complete||result.compatibility) throw Error('consent is incomplete or incompatible with execution');
  return result;
}

export function approvalInfo(kind, job, body, trial, reasons, unverified) {
  const {items,gaps,complete,compatibility}=assessConsent(kind,job,body,trial);
  const boundary = reasons.length ? 'blocked' : unverified.length ? 'unknown' : 'allowed';
  const rawNotes=body?.notes?.constraints;
  const legacyConstraintNote=text(rawNotes)&&['PUBLIC','synthetic'].includes(body?.classification)&&!sensitive(rawNotes)
    ? {value:rawNotes,source:'jobs.body.notes.constraints',countsTowardCompleteness:false} : null;
  return {kind,id:job.id, state:['draft','approved','running','held','delivered','failed','rejected'].includes(job.state)?job.state:null,
    items,gaps,complete,compatibility,legacyConstraintNote,
    approvedAt:typeof job.body==='string'&&job.approval===hashText(job.id+job.body)&&Number.isSafeInteger(job.approvedAt)&&job.approvedAt>0?job.approvedAt:null,
    existingBoundary:{status:boundary,reasons,unverified}, displayAllowed:boundary==='allowed'&&complete&&!compatibility,
    blockers:[...reasons,...unverified,...(compatibility?[compatibility]:[]),...(gaps.length ? ['consent-incomplete'] : [])],
    afterApproval:{source:'LORD の処理（契約の値ではない）',description:kind===KIND.qualification
      ? '試験専用の資源を予約し、資格化試験を開始します。' : '承認された計画を実行し、独立検収に合格した成果物だけを納品します。'}};
}
