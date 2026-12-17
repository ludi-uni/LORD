import {canonicalDigest as h} from './runner-profile.mjs';
import {check,manifest,safePath,sha256} from './tree-store-v2.mjs';

export const privateResult=Object.freeze({pass:h({privateProbe:'pass'}),baseline:h({privateProbe:'target-baseline'}),mismatch:h({privateProbe:'target-mismatch'})});
export const privateArgv=Object.freeze(['/usr/local/bin/node','--test','--test-reporter=tap','/oracle/probe.test.mjs']);
// Fixed owner harness; the generated artifact is data, never a shell command, test program, or host path.
const harness=String.raw`import test from 'node:test';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const cfg=JSON.parse(fs.readFileSync(new URL('./probe.json',import.meta.url),'utf8'));
const matches=(a,b)=>Buffer.from(a).equals(Buffer.from(b));
let healthy=false;
test('LORD_HARNESS_CONTROL',()=>{
  if(!matches(cfg.expected,cfg.expected)||matches(cfg.expected,cfg.expected+'!'))throw Error('LORD_HARNESS_BROKEN');
  healthy=true;
});
test('LORD_TARGET_PROBE',()=>{
  if(!healthy||!fs.existsSync('/src/'+cfg.entry))throw Error('LORD_ENVIRONMENT');
  const r=spawnSync(process.execPath,['--permission','--allow-fs-read=/src','--allow-fs-read=/src/*','/src/'+cfg.entry,...cfg.args],{
    cwd:'/src',env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:'/tmp'},timeout:3000,maxBuffer:32768});
  if(r.error||r.signal||r.status!==0)throw Error('LORD_ENVIRONMENT');
  if(!matches(r.stdout,cfg.expected))throw Error(matches(r.stdout,cfg.baselineOutput??'')&&cfg.baselineOutput!==null?'LORD_EXPECTED_BASELINE':'LORD_TARGET_MISMATCH');
});
`;
const string=(v,n)=>typeof v==='string'&&v.isWellFormed()&&!v.includes('\0')&&Buffer.byteLength(v)<=n;
function save(store,path,data) {
  const b=Buffer.from(data);return {path,mode:'100644',size:b.length,sha256:store.put(b)};
}
export function compilePrivateProbe({probe,entry,kind,oracleStore}) {
  check(probe&&Object.keys(probe).sort().join(' ')==='args baselineOutput expected','invalid-private-probe');
  check(Array.isArray(probe.args)&&probe.args.length<=16&&probe.args.every(x=>string(x,1500))&&string(probe.expected,10000)&&
    (probe.baselineOutput===null||string(probe.baselineOutput,10000)&&probe.baselineOutput!==probe.expected),'invalid-private-probe');
  check(['feature','bug','regression','already-met'].includes(kind),'unsupported-private-calibration-kind');
  check(['feature','bug'].includes(kind)=== (probe.baselineOutput!==null),'invalid-private-baseline-observation');
  safePath(entry);check(entry.endsWith('.mjs')||entry.endsWith('.js'),'invalid-private-entry');
  const data=save(oracleStore,'probe.json',JSON.stringify({entry,args:probe.args,expected:probe.expected,baselineOutput:probe.baselineOutput}));
  const script=save(oracleStore,'probe.test.mjs',harness), overlay=manifest([data,script],oracleStore.limits);
  const oracle=save(oracleStore,'oracle.json',JSON.stringify({expected:privateResult.pass,baseline:probe.baselineOutput===null?'pass':privateResult.baseline,negative:privateResult.mismatch}));
  const {mode,...ref}=oracle;
  return {overlay,oracle:ref};
}
export function privateObservation(r) {
  if(r.privateOverlayUnchanged!==true||r.logs?.truncated||r.verdict.counts?.tests!==2)return null;
  const bytes=Buffer.from(r.logs.stdout.data,'base64');
  check(bytes.length===r.logs.stdout.size&&sha256(bytes)===r.logs.stdout.sha256,'private-runner-log-integrity');
  const tap=bytes.toString('utf8');
  if(!/^ok 1 - LORD_HARNESS_CONTROL\r?$/m.test(tap))return null;
  if(r.verdict.pass&&/^ok 2 - LORD_TARGET_PROBE\r?$/m.test(tap))return privateResult.pass;
  if(r.verdict.reason!=='test-failed'||!/^not ok 2 - LORD_TARGET_PROBE\r?$/m.test(tap))return null;
  if(/error: 'LORD_EXPECTED_BASELINE'/.test(tap))return privateResult.baseline;
  if(/error: 'LORD_TARGET_MISMATCH'/.test(tap))return privateResult.mismatch;
  return null;
}