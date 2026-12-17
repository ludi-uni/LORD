import {check,isDigest,manifest,safePath,verifyManifest} from './tree-store-v2.mjs';
import {canonicalDigest,canonicalValue,validRef} from './runner-profile.mjs';
import {compilePrivateProbe,privateArgv} from './private-acceptance.mjs';

export const reviewCriteria=['coverage','interpretation','feasibility','independence','discrimination','strictness','unverifiable','permissions-budget'];
export const methodStatus=Object.freeze({regression:'implemented','new-test':'implemented',cli:'implemented',http:'planned',static:'implemented',build:'implemented','change-property':'implemented',performance:'planned',manual:'owner-only'});
const kinds=['feature','bug','regression','performance','refactor','already-met','static'];
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(x);
const plain=o=>o&&Object.getPrototypeOf(o)===Object.prototype;
const compact=o=>o&&Buffer.byteLength(JSON.stringify(o))<=128*1024;
export const equal=(a,b)=>canonicalDigest(a)===canonicalDigest(b);
const exact=(o,keys)=>check(plain(o)&&Object.keys(o).sort().join(' ')===keys.split(' ').sort().join(' '),'invalid-plan-shape',keys);
const disclosure=['hidden','summary','public'];
export const safeId=x=>{check(id(x),'invalid-acceptance-id'); return x;};

export function checkAuthority(a) {
  const {context,rules,approval}=a;
  exact(context,'project goal plan task requirements');
  for(const ref of [context.project,context.goal,context.plan,context.task])check(validRef(ref),'invalid-context-ref');
  check(Array.isArray(context.requirements)&&context.requirements.length>0&&context.requirements.length<=32,'invalid-requirements');
  const ids=new Set();
  for(const req of context.requirements) {
    exact(req,'id kind text'); safeId(req.id);
    check(kinds.includes(req.kind)&&typeof req.text==='string'&&req.text.length>0&&req.text.length<=4096&&!ids.has(req.id),'invalid-requirement',req.id); ids.add(req.id);
  }
  check(compact(context)&&compact(rules),'oversized-authority');
  const allowedActor=approval?.actor==='fixture-owner'||approval?.actor==='system-goal-delegation'&&approval.id===approval.delegation&&isDigest(approval.humanDigest)&&isDigest(approval.ruleDigest);
  check(allowedActor&&id(approval.id)&&approval.contextDigest===canonicalDigest(context)&&approval.rulesDigest===canonicalDigest(rules)&&Number.isSafeInteger(approval.deadline),'unbound-fixture-approval');
  for(const key of ['maxChecks','maxVersions','maxRuns'])check(Number.isSafeInteger(rules[key])&&rules[key]>0&&rules[key]<=96,'invalid-approved-limit',key);
  check(Array.isArray(rules.routes)&&rules.routes.length<=64&&Array.isArray(rules.capabilities),'invalid-approved-routes');
  check(isDigest(rules.scopeDigest)&&typeof rules.allowRebase==='boolean'&&typeof rules.allowStrengthen==='boolean','invalid-revision-rules');
  return structuredClone({context,rules,approval});
}
export function compilePlan(value,{context,rules,baseline,number,oracleStore,profiles}) {
  exact(value,'checks');
  check(compact(value)&&Array.isArray(value.checks)&&value.checks.length>0&&value.checks.length<=rules.maxChecks,'invalid-check-list');
  const used=new Set();
  const checks=value.checks.map(raw=>{
    const v={disclosure:'summary',...raw};
    const inline=Object.hasOwn(v,'oracleData'), privateMode=Object.hasOwn(v,'privateProbe');
    exact(v,privateMode?'id requirement route privateProbe disclosure':inline?'id requirement route oracleData positive negative disclosure':'id requirement route oracle positive negative disclosure');
    safeId(v.id); check(!used.has(v.id),'duplicate-check',v.id); used.add(v.id);
    const req=context.requirements.find(r=>r.id===v.requirement), route=rules.routes.find(r=>r.id===v.route);
    check(req&&route&&Object.hasOwn(methodStatus,route.method),'unapproved-requirement-or-route',v.id);
    check(disclosure.includes(v.disclosure)&&disclosure.indexOf(v.disclosure)<=disclosure.indexOf(route.maxDisclosure),'disclosure-unapproved',v.id);
    check(privateMode?route.calibration==='baseline-control'&&route.phase==='acceptance'&&v.disclosure!=='public':route.calibration!=='baseline-control','private-route-shape-mismatch');
    if(!privateMode)check(isDigest(v.positive)&&isDigest(v.negative)&&v.positive!==v.negative&&v.positive!==baseline.digest&&v.negative!==baseline.digest&&route.controls.includes(v.positive)&&route.controls.includes(v.negative),'unapproved-controls',v.id);
    const protection=route.protected.map(p=>{
      safePath(p);const e=baseline.files.find(e=>e.path===p);check(e,'protected-baseline-file-missing',p);return e;
    });
    check(route.capabilities.every(c=>rules.capabilities.includes(c)),'required-capability-missing',v.id);
    const implemented=methodStatus[route.method]==='implemented', structural=route.method==='change-property';
    check(!implemented||structural||validRef(route.profile),'invalid-approved-profile',v.id);
    const operand=structural?safePath(route.operand):null;
    if(implemented&&!structural) {
      check(['tests','stdout','artifacts','private-probe'].includes(route.oracleKind),'invalid-oracle-adapter',v.id);
      if(profiles) {
        const command=profiles.resolve(route.profile).commands[route.phase];
        check(command&&(route.oracleKind!=='tests'||route.phase==='test')&&(route.oracleKind!=='artifacts'||command.artifacts.length>0)&&
          (!privateMode||route.oracleKind==='private-probe'&&equal(command.argv,privateArgv)&&command.parser==='node-tap'&&command.minTests===2&&command.setupArgv.length===0&&command.artifacts.length===0),'profile-phase-not-applicable',v.id);
      }
    }
    const inputs=(route.inputs??[]).map(safePath);
    if(privateMode) {
      check(profiles&&['cli','new-test','regression'].includes(route.method),'private-profile-not-bound');
      const packed=compilePrivateProbe({probe:v.privateProbe,entry:route.entry,kind:req.kind,oracleStore});
      v.oracle=packed.oracle;v.privateOverlay=packed.overlay;v.calibration='baseline-control';delete v.privateProbe;
    }
    if(inline) {
      validateOracle(v.oracleData,v.id);
      const bytes=Buffer.from(JSON.stringify(canonicalValue(v.oracleData))), hash=oracleStore.put(bytes);
      v.oracle={path:`oracle-${hash}.json`,size:bytes.length,sha256:hash};delete v.oracleData;
    }
    const item={...v,requirementKind:req.kind,method:route.method,profile:route.profile??null,phase:route.phase??null,protection,inputs,operand,
      capabilities:route.capabilities,oracleKind:structural?'structure':route.oracleKind??null};
    const o=loadOracle(item,oracleStore);
    if(['feature','bug'].includes(req.kind))check(o.baseline!=='pass','baseline-must-identify-target-defect',v.id);
    if(req.kind==='already-met'||req.kind==='refactor'&&!['static','change-property'].includes(route.method))check(o.baseline==='pass','baseline-invariant-must-pass',v.id);
    if(req.kind==='static')check(['static','change-property'].includes(route.method),'static-method-required',v.id);
    if(req.kind==='performance')check(route.method==='performance','measurement-method-required',v.id);
    if(req.kind==='regression')check(route.method==='regression','regression-method-required',v.id);
    if(req.kind==='regression'&&o.baseline!=='pass')check(o.baseline!==o.negative,'known-failure-needs-distinct-negative',v.id);
    return item;
  }).sort((a,b)=>a.id<b.id?-1:1);
  for(const r of context.requirements) {
    const matching=checks.filter(c=>c.requirement===r.id);
    check(matching.length>0,'uncovered-requirement',r.id);
    if(r.kind==='refactor')check(matching.some(c=>c.method==='change-property'||c.method==='static')&&matching.some(c=>['cli','regression','new-test'].includes(c.method)),'refactor-needs-behavior-and-structure',r.id);
  }
  const body={version:1,number,context,baselineDigest:baseline.digest,checks,limits:{maxRuns:rules.maxRuns}};
  return {...body,digest:canonicalDigest(body)};
}
export function loadOracle(item,store) {
  const r=item.oracle;
  exact(r,'path size sha256'); safePath(r.path);
  check(Number.isSafeInteger(r.size)&&r.size>0&&r.size<=16384,'invalid-oracle-size',item.id);
  const oracle=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(store.get(r)));
  return validateOracle(oracle,item.id);
}
function validateOracle(oracle,id) {
  exact(oracle,'expected baseline negative');
  check(isDigest(oracle.negative)&&(oracle.baseline==='pass'||isDigest(oracle.baseline)),'invalid-calibration-expectation',id);
  check(isDigest(oracle.expected)&&oracle.expected!==oracle.negative&&(oracle.baseline==='pass'||oracle.baseline!==oracle.expected),'invalid-oracle-expectation',id);
  return oracle;
}
export function changePolicy(previous,next,rules) {
  if(!previous)return 'initial';
  if(!equal(previous.context,next.context))return 'owner-decision';
  const comparable=(item,rebase)=>rebase?{...item,protection:item.protection.map(x=>x.path)}:item;
  const rebase=previous.baselineDigest!==next.baselineDigest;
  if(rebase&&!rules.allowRebase)return 'owner-decision';
  for(const old of previous.checks) {
    const newer=next.checks.find(c=>c.id===old.id);
    if(!newer||!equal(comparable(old,rebase),comparable(newer,rebase)))return 'owner-decision';
  }
  const extra=next.checks.length>previous.checks.length;
  if(extra&&!rules.allowStrengthen)return 'owner-decision';
  return rebase?'recalibrate':extra?'strengthen':'same';
}
export function effectiveTree(candidate,checkSpec,limits) {
  const verified=verifyManifest(candidate,limits);
  const files=new Map(verified.files.map(e=>[e.path,e]));
  const restored=[];
  for(const entry of checkSpec.protection) {
    if(!files.has(entry.path)||!equal(files.get(entry.path),entry))restored.push(entry.path);
    files.set(entry.path,entry);
  }
  return {tree:manifest([...files.values()],limits),restored};
}