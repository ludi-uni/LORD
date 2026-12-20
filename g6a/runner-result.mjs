import {directoryCheck} from './browser-checks.mjs';
import {inspectionByParser,qualityParser,qualityReport,isCalibratedInspection} from './inspection-checks.mjs';

const text = data => new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);

// Retain the directory helpers for callers pinned to the original policy.
export const {parser:directoryParser,id:directoryCheckId,steps:directorySteps,
  counts:directoryCounts,failures:directoryFailures}=directoryCheck;

function inspectionReport(stdout,execution,check){
  const line=text(stdout), {checks}=JSON.parse(line);
  if(!Array.isArray(checks)||checks.length!==check.steps.length)return null;
  const rows=check.steps.map((id,i)=>({id,pass:checks[i]?.pass}));
  if(rows.some(c=>typeof c.pass!=='boolean')||line!==JSON.stringify({version:1,checks:rows})+'\n')return null;
  const failures=rows.filter(c=>!c.pass).map(c=>c.id);
  if(execution.exitCode!==(failures.length?1:0)||
    execution.state!==(failures.length?'nonzero-exit':'normal-exit'))return null;
  return check.counts(failures);
}

function mutationInvalidReason(stdout,execution){
  if(execution.exitCode!==1||execution.state!=='nonzero-exit')return null;
  const line=text(stdout);
  if(line===JSON.stringify({version:1,invalid:true})+'\n')return 'nonzero-exit';
  for(const reason of ['tests-invalid','candidate-failed','baseline-failed','mutation-invalid','inspection-error']){
    if(line===JSON.stringify({version:1,invalid:reason})+'\n')return reason;
  }
  return null;
}

function tap(stdout) {
  const rows=stdout.split(/\r?\n/), labels=['tests','pass','fail','cancelled','skipped','todo'];
  if(rows[0]!=='TAP version 13') return null;
  const tail=rows.filter(s=>s.trim()).slice(-8);
  if(tail.length!==8||!/^# duration_ms [0-9]+(?:\.[0-9]+)?$/.test(tail[7])||!/^# suites \d+$/.test(tail[1])) return null;
  const out={};
  for(const [i,k] of labels.entries()) {
    const m=tail[i===0?0:i+1].match(new RegExp(`^# ${k} (0|[1-9]\\d{0,8})$`));
    if(!m) return null;
    out[k]=Number(m[1]);
  }
  return out.tests===out.pass+out.fail+out.cancelled+out.skipped+out.todo?out:null;
}
function pytest(stdout) {
  const last=stdout.trimEnd().split(/\r?\n/).at(-1).replace(/^=+\s*|\s*=+$/g,'');
  const counts=last.match(/^(.+) in \d+(?:\.\d+)?s$/)?.[1];
  if(!counts) return null;
  const out={tests:0,pass:0,fail:0,cancelled:0,skipped:0,todo:0}, seen=new Set();
  if(counts==='no tests ran') return out;
  for(const item of counts.split(', ')) {
    const m=item.match(/^([1-9]\d{0,8}) (passed|failed|errors?|skipped|xfailed|xpassed|warnings?|deselected)$/);
    if(!m) return null;
    const c={passed:'pass',failed:'fail',error:'cancelled',errors:'cancelled',skipped:'skipped',xfailed:'todo',xpassed:'todo',warning:'warning',warnings:'warning',deselected:'deselected'}[m[2]];
    // xfail/xpass and skips/deselection are all disallowed, including combinations.
    if(seen.has(m[2])) return null;
    seen.add(m[2]); out[c]=(out[c]??0)+Number(m[1]);
  }
  out.tests=out.pass+out.fail+out.cancelled+out.skipped+out.todo;
  return out;
}
export function judgeResult({execution,parser,minTests,inspectionSteps,stdout,logLimited}) {
  const fail=(reason,counts=null)=>({pass:false,reason,counts});
  if(!['normal-exit','nonzero-exit'].includes(execution.state))return fail(execution.state);
  if(logLimited)return fail('result-unparseable');
  if(parser==='exit-code')return execution.exitCode===0?{pass:true,reason:'pass',counts:null}:fail('nonzero-exit');
  let counts;
  try {
    const quality=parser===qualityParser?qualityReport(inspectionSteps):undefined;
    if(parser===qualityParser&&!quality)return fail('result-unparseable');
    if(quality&&minTests!==quality.steps.length)return fail('result-unparseable');
    const inspection=quality??inspectionByParser(parser);
    if(isCalibratedInspection(inspection)){
      const reason=mutationInvalidReason(stdout,execution);
      if(reason)return fail(reason);
    }
    counts=inspection?inspectionReport(stdout,execution,inspection):(parser==='node-tap'?tap:pytest)(text(stdout));
  } catch {return fail('result-unparseable');}
  if(!counts)return fail('result-unparseable');
  if(counts.fail||counts.cancelled)return fail('test-failed',counts);
  if(counts.skipped||counts.todo||counts.deselected)return fail('test-skipped',counts);
  if(counts.tests<minTests)return fail('required-tests-not-run',counts);
  if(execution.exitCode!==0)return fail('nonzero-exit',counts);
  return {pass:true,reason:'pass',counts};
}

// The program's stdout and stderr are evidence, not an independent test oracle.
// Artifact frames are distinct from logs, checked after confirmed teardown, and never accepted delivery.
export function decodeRunnerOutput({stderr,nonce,artifactNames,maxArtifactBytes}) {
  const lines=stderr.toString('latin1').split('\n'), prefix=`LORD_RUNNER_${nonce} `;
  const diagnostics=[], artifacts=new Map(); let total=0, invalid=false, missingExecutable=false, dependencyMissing=false;
  for(const line of lines) {
    if(!line.startsWith(prefix)){diagnostics.push(line);continue;}
    const frame=line.slice(prefix.length);
    if(frame==='missing-executable'){missingExecutable=true;continue;}
    if(frame==='dependency-missing'){dependencyMissing=true;continue;}
    const m=frame.match(/^artifact ([a-z0-9_.-]+) ([A-Za-z0-9+/]*={0,2})$/);
    if(!m||!artifactNames.includes(m[1])||artifacts.has(m[1])) {invalid=true;continue;}
    const bytes=Buffer.from(m[2],'base64'); total+=bytes.length;
    if(total>maxArtifactBytes||bytes.toString('base64')!==m[2]) {invalid=true;continue;}
    artifacts.set(m[1],bytes);
  }
  return {stderr:Buffer.from(diagnostics.join('\n'),'latin1'),artifacts,invalid,missingExecutable,dependencyMissing};
}
