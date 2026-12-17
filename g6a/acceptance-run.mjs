import {check,sha256} from './tree-store-v2.mjs';
import {canonicalDigest} from './runner-profile.mjs';
import {effectiveTree,equal,loadOracle,methodStatus} from './acceptance-plan.mjs';
import {privateObservation} from './private-acceptance.mjs';

export const observationDigest=canonicalDigest;
export function checkedEvidence(e) {
  check(e&&typeof e==='object','missing-evidence');
  const {digest,...body}=e;
  check(digest===canonicalDigest(body),'evidence-digest-mismatch');
  return e;
}
export const evidence=body=>({...body,digest:canonicalDigest(body)});
function sampleRunner(result,{purpose,phase,profile,baseline,tree,profiles,overlay}) {
  const {evidenceDigest,...body}=result;
  check(evidenceDigest===canonicalDigest(body),'runner-evidence-integrity');
  const b=result.binding;
  check(b?.candidateManifestDigest===tree.digest&&b.baselineManifestDigest===baseline.digest&&b.purpose===purpose&&b.phase===phase&&equal(b.profile,profile),'runner-binding-mismatch');
  check(!overlay||b.privateOverlayDigest===overlay.digest,'private-overlay-runner-binding');
  const approved=profiles.resolve(profile);
  check(equal(b.image,approved.image)&&b.commandDigest===canonicalDigest(approved.commands[phase]),'runner-command-mismatch');
  return result;
}

export async function verifyChecks({plan,baseline,candidate,mode,ticket,controls,runner,profiles,store,oracleStore,signal,isActive}) {
  const rows=[];
  function canRun() {return !signal?.aborted&&Date.now()<ticket.deadline&&isActive();}
  async function observe(spec,source,role) {
    if(!canRun())return {status:'unknown',reason:'verifier-boundary-closed'};
    if(methodStatus[spec.method]!=='implemented')return {status:'owner-decision',reason:'method-not-implemented'};
    const {tree,restored}=effectiveTree(source,spec,store.limits);
    const binding={role,input:source.digest,effectiveTree:tree.digest,restored};
    if(spec.inputs.some(p=>!tree.files.some(e=>e.path===p)))return {...binding,status:'implementation-plan',reason:'approved-input-not-produced'};
    if(spec.oracleKind==='structure') {
      // The named operand is compiled from an owner-approved route, not an oracle command.
      return {...binding,status:'observed',observation:observationDigest({entry:tree.files.find(e=>e.path===spec.operand)??null}),runner:null};
    }
    const purpose=mode==='calibration'?'acceptance-calibration':ticket.purpose;
    let response;
    try {response=await runner.run({requestKey:`${ticket.id}-${rows.length}-${role}`,purpose,phase:spec.phase,
      profileRef:spec.profile,baselineManifest:baseline,candidateManifest:tree,baselineDigest:baseline.digest,candidateDigest:tree.digest,
      deadline:ticket.deadline,signal,...(spec.privateOverlay?{privateOverlay:spec.privateOverlay}:{})});}
    catch {return {...binding,status:'unknown',reason:'runner-response-unavailable'};}
    const r=sampleRunner(response,{purpose,phase:spec.phase,profile:spec.profile,baseline,tree,profiles,overlay:spec.privateOverlay});
    const b={...binding,runner:r};
    if(r.stop.external==='unknown'||!r.stop.localClosed||r.container?.released===false)return {...b,status:'unknown',reason:'runner-not-settled'};
    if(r.sourceUnchanged!==true||r.logs?.truncated)return {...b,status:'environment',reason:r.verdict.reason};
    if(spec.oracleKind==='private-probe') {
      const observation=privateObservation(r);
      return observation?{...b,status:'observed',observation}:{...b,status:'environment',reason:'private-harness-or-entry-unconfirmed'};
    }
    if(spec.oracleKind==='tests'&&['pass','test-failed'].includes(r.verdict.reason)&&r.verdict.counts?.tests>0) {
      // Specific outcomes must match a plan-bound fingerprint; a bare exit code is not proof.
      return {...b,status:'observed',observation:observationDigest({result:r.verdict.reason,counts:r.verdict.counts})};
    }
    if(r.execution.state==='nonzero-exit'&&r.verdict.reason==='nonzero-exit')return {...b,status:'implementation',reason:'candidate-command-failed'};
    if(!r.verdict.pass)return {...b,status:'environment',reason:r.verdict.reason};
    if(spec.oracleKind==='stdout') {
      const bytes=Buffer.from(r.logs.stdout.data,'base64');
      check(bytes.length===r.logs.stdout.size&&sha256(bytes)===r.logs.stdout.sha256,'runner-log-integrity');
      return {...b,status:'observed',observation:observationDigest({stdout:r.logs.stdout.sha256})};
    }
    if(spec.oracleKind==='artifacts')return {...b,status:'observed',observation:observationDigest({files:r.generated?.files??[]})};
    check(false,'unrecognized-observation');
  }
  for(const spec of plan.checks) {
    let oracle;
    const samples=[];
    try {
      oracle=loadOracle(spec,oracleStore);
      if(mode==='calibration') {
        const cases=spec.calibration==='baseline-control'?[['baseline',baseline]]:[['baseline',baseline],['positive',controls.get(spec.positive)],['negative',controls.get(spec.negative)]];
        for(const [role,m] of cases) {
          check(m?.digest===(role==='baseline'?baseline.digest:spec[role]),'control-manifest-mismatch',spec.id);
          const sample=await observe(spec,m,role); samples.push(sample);
          if(sample.status!=='observed')break;
        }
        const [a,b,c]=samples, targets=[oracle.baseline==='pass'?oracle.expected:oracle.baseline,oracle.expected,oracle.negative];
        const bad=samples.find(s=>s.status!=='observed');
        const pass=!bad&&samples.length===cases.length&&samples.every((s,i)=>s.observation===targets[i]);
        rows.push({id:spec.id,oracleDigest:spec.oracle.sha256,pass:Boolean(pass),category:pass?null:bad?.status==='unknown'||bad?.status==='environment'||bad?.status==='owner-decision'?bad.status:'acceptance-plan',samples,
          knownBaselineFailure:spec.requirementKind==='regression'&&oracle.baseline!=='pass'?oracle.baseline:null});
      } else {
        const s=await observe(spec,candidate,'candidate'); samples.push(s);
        const pass=s.status==='observed'&&(s.observation===oracle.expected||(spec.requirementKind==='regression'&&oracle.baseline!=='pass'&&s.observation===oracle.baseline));
        rows.push({id:spec.id,oracleDigest:spec.oracle.sha256,pass,category:pass?null:s.status==='observed'?'implementation':s.status,samples});
      }
    } catch(e) {rows.push({id:spec.id,oracleDigest:spec.oracle.sha256,pass:false,category:'acceptance-plan',diagnostic:e.code??'evidence-invalid',samples});}
    if(rows.at(-1).category==='unknown') break;
  }
  const categories=['unknown','owner-decision','environment','acceptance-plan','implementation-plan','implementation'];
  const category=categories.find(c=>rows.some(r=>r.category===c))??null;
  return evidence({version:1,kind:mode,attempt:ticket.id,planDigest:plan.digest,baselineDigest:baseline.digest,
    candidateDigest:candidate?.digest??null,approval:ticket.approval,reservation:ticket.reservation,reviewDigest:ticket.reviewDigest,fixDigest:ticket.fixDigest,
    ruleDigest:ticket.ruleDigest,...(ticket.humanDigest?{humanDigest:ticket.humanDigest,delegation:ticket.approval,approvalRuleDigest:ticket.approvalRuleDigest}:{}),pass:category===null&&rows.length===plan.checks.length,category,rows,taskStateUnchanged:true});
}
export function discloseResult(plan,proof,oracleStore) {
  const validated=checkedEvidence(proof);
  check(validated.planDigest===plan.digest&&validated.kind==='acceptance','disclosure-binding-mismatch');
  return {pass:validated.pass,category:validated.category,checks:validated.rows.flatMap(r=>{
    const policy=plan.checks.find(c=>c.id===r.id);
    if(!policy||policy.disclosure==='hidden')return [];
    return [{id:r.id,pass:r.pass,category:r.category,...(policy.disclosure==='public'?{expected:loadOracle(policy,oracleStore).expected}: {})}];
  })};
}