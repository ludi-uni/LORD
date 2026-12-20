import {check,digest,isDigest,safePath} from './tree-store-v2.mjs';
import {inspectionByParser,qualityParser,qualityReport} from './inspection-checks.mjs';

export const phases=['prepare','test','build','static-check','acceptance'];
export const layers=['common','toolchain','project'];
const inputs=['runtime','image','profile','input','cache'];
const name=x=>typeof x==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(x);
const plain=x=>x && Object.getPrototypeOf(x)===Object.prototype;
const exact=(o,keys)=>check(plain(o)&&Object.keys(o).sort().join(' ')===keys.split(' ').sort().join(' '),'invalid-profile-fields',keys);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const text=(s,max=4096)=>typeof s==='string'&&s.length>0&&s.length<=max&&!s.includes('\0')&&s.isWellFormed();
const distinct=a=>new Set(a).size===a.length;
export function canonicalValue(v) {
  if(Array.isArray(v)) return v.map(canonicalValue);
  if(plain(v)) return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonicalValue(v[k])]));
  return v;
}
export const canonicalDigest=v=>digest(canonicalValue(v));
export const makeRef=(ref,version,digest)=>({ref,version,digest});
export function validRef(r) {
  return plain(r)&&Object.keys(r).length===3&&text(r.ref,128)&&integer(r.version,1,Number.MAX_SAFE_INTEGER)&&isDigest(r.digest);
}
export function compileProfile(raw) {
  exact(raw,'id version image environment network writable generated prepare commands capabilities');
  check(name(raw.id)&&integer(raw.version,1,Number.MAX_SAFE_INTEGER),'invalid-profile-id');
  exact(raw.image,'id platform maskedVolumes');
  check(/^sha256:[a-f0-9]{64}$/.test(raw.image.id)&&/^linux\/(amd64|arm64)$/.test(raw.image.platform),'invalid-image-pin');
  const masks=raw.image.maskedVolumes;
  check(Array.isArray(masks)&&masks.length<=8&&distinct(masks)&&masks.every(p=>typeof p==='string'&&/^\/(?:projects|home\/[a-z0-9_-]+\/\.[a-z0-9_-]+)$/.test(p)), 'invalid-image-volume-masks');
  exact(raw.environment,'os tools');
  check(raw.environment.os==='linux'&&Array.isArray(raw.environment.tools)&&raw.environment.tools.length>0&&raw.environment.tools.length<=16&&raw.environment.tools.every(x=>text(x,128)),'invalid-toolchain');
  check(raw.network==='none','network-not-approved');
  check(JSON.stringify(raw.writable)===JSON.stringify(['/tmp','/out'])&&JSON.stringify(raw.generated)===JSON.stringify(['/out']),'invalid-write-regions');
  exact(raw.prepare,'requiredPaths cache');
  check(Array.isArray(raw.prepare.requiredPaths)&&raw.prepare.requiredPaths.length<=32&&distinct(raw.prepare.requiredPaths),'invalid-required-paths');
  raw.prepare.requiredPaths.forEach(safePath);
  if(raw.prepare.cache!==null) check(validRef(raw.prepare.cache),'invalid-cache-ref');
  check(plain(raw.commands)&&Object.keys(raw.commands).length>0&&Object.keys(raw.commands).every(k=>phases.includes(k)),'invalid-phases');
  for(const [phase,c] of Object.entries(raw.commands)) {
    exact(c,c?.parser===qualityParser?'argv setupArgv cwd limits parser minTests artifacts inspectionSteps':'argv setupArgv cwd limits parser minTests artifacts');
    const argv=a=>Array.isArray(a)&&a.length>0&&a.length<=64&&a.every(x=>text(x))&&/^\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+$/.test(a[0]);
    check(argv(c.argv) && (argv(c.setupArgv)||(Array.isArray(c.setupArgv)&&c.setupArgv.length===0)),'invalid-argv',phase);
    check(c.cwd==='.'||safePath(c.cwd),'invalid-cwd',phase);
    exact(c.limits,'wallMs cpuMillis memoryMiB pids tmpMiB outMiB logBytes');
    for(const [k,min,max] of [['wallMs',100,300000],['cpuMillis',100,4000],['memoryMiB',32,2048],['pids',8,256],['tmpMiB',1,512],['outMiB',1,64],['logBytes',1024,1024*1024]]) {
      check(integer(c.limits[k],min,max),'invalid-limit',k);
    }
    const inspection=c.parser===qualityParser?qualityReport(c.inspectionSteps):inspectionByParser(c.parser);
    if(inspection)
      check(phase==='test'&&c.minTests===inspection.steps.length,'invalid-parser',phase);
    else
      check(['test','acceptance'].includes(phase)?['node-tap','pytest-terminal'].includes(c.parser)&&integer(c.minTests,1,1000000):c.parser==='exit-code'&&c.minTests===0,'invalid-parser',phase);
    check(Array.isArray(c.artifacts)&&c.artifacts.length<=16&&distinct(c.artifacts),'invalid-artifacts',phase);
    for(const a of c.artifacts) check(typeof a==='string'&&/^[a-z0-9][a-z0-9_.-]{0,94}$/.test(a)&&safePath(a),'invalid-artifact-name',phase);
  }
  if(raw.commands.prepare) check(raw.prepare.requiredPaths.length>0,'prepare-needs-lock');
  check(Array.isArray(raw.capabilities)&&raw.capabilities.length<=64&&distinct(raw.capabilities.map(x=>x?.id)),'invalid-capabilities');
  for(const c of raw.capabilities) {
    exact(c,'id layer depends');
    check(name(c.id)&&layers.includes(c.layer)&&Array.isArray(c.depends)&&distinct(c.depends)&&c.depends.every(x=>inputs.includes(x)),'invalid-capability');
    const needed=c.layer==='common'?['runtime']:c.layer==='toolchain'?['runtime','image','profile']:['profile','input'];
    check(needed.every(x=>c.depends.includes(x)),'missing-capability-dependency',c.id);
  }
  const profile=canonicalValue(raw), ref=makeRef(profile.id,profile.version,canonicalDigest(profile));
  return {profile,ref};
}
export function ownerProfiles(declarations) {
  const registered=new Map();
  for(const raw of declarations) {
    const {profile,ref}=compileProfile(raw), k=`${ref.ref}:${ref.version}`;
    check(!registered.has(k),'duplicate-profile-version',k);
    registered.set(k,{profile,ref});
  }
  return Object.freeze({resolve(ref) {
    check(validRef(ref),'invalid-profile-ref');
    const value=registered.get(`${ref.ref}:${ref.version}`);
    check(value?.ref.digest===ref.digest,'unregistered-profile-or-digest-mismatch');
    return structuredClone(value.profile);
  }});
}
export function capabilityStatus(profile,observed,fingerprints) {
  return profile.capabilities.map(c=>{
    const proof=observed.find(e=>e.id===c.id&&e.layer===c.layer&&validRef(e.evidence)&&
      c.depends.every(k=>isDigest(fingerprints[k])&&e.fingerprints?.[k]===fingerprints[k]));
    return {...c,status:proof?'confirmed':'declared',evidence:proof?.evidence??null};
  });
}
