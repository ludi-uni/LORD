import {checkedEvidence,verifyChecks} from './acceptance-run.mjs';
import {canonicalDigest} from './runner-profile.mjs';
import {check,verifyManifest} from './tree-store-v2.mjs';

// Only host-registered inspections carry these controls. Both the commands
// and the complete control manifests are covered by the approved plan digest.
export function inspectionCalibration({plan,baseline,store,profiles,runner,oracleStore}){
  const checks=plan.checks.filter(rule=>rule.calibrationCases);
  if(!checks.length)return null;
  for(const rule of checks){
    const cases=rule.calibrationCases;
    const roles=rule.functionTarget
      ? ['positive','result',...(rule.functionTarget.mutable?['input']:[]),'output','state','exception']
      : ['positive','missed','wrong','exception','skip','anomaly'];
    check(Array.isArray(cases)&&cases.length===roles.length&&roles.every((role,i)=>cases[i]?.role===role),
      'invalid-inspection-controls');
    for(const item of cases)verifyManifest(item.source,store.limits);
  }
  const subset={checks,digest:canonicalDigest({planDigest:plan.digest,checks})};

  function receipt(proof,ref){
    const failedCheck=proof.rows.find(row=>!row.pass)?.id;
    const body={version:1,attempt:proof.attempt,approval:proof.approval,baselineDigest:proof.baselineDigest,
      ...(failedCheck?{failedCheck}:{}),
      planDigest:proof.ruleDigest,pass:proof.pass,category:proof.category,evidenceDigest:proof.digest,ref};
    return {...body,digest:canonicalDigest(body)};
  }
  async function run({attempt,approval,deadline,signal,isActive}){
    const ticket={id:attempt,approval,deadline,reservation:attempt,reviewDigest:null,fixDigest:null,ruleDigest:plan.digest};
    const proof=checkedEvidence(await verifyChecks({plan:subset,baseline,mode:'calibration',ticket,
      runner,profiles,store,oracleStore,signal,isActive}));
    const bytes=Buffer.from(JSON.stringify(proof));
    return receipt(proof,{sha256:store.put(bytes),size:bytes.length});
  }
  function intact(value,approval,attempt){
    try{
      const proof=checkedEvidence(JSON.parse(store.get(value.ref)));
      if(proof.kind!=='calibration'||proof.ruleDigest!==plan.digest||proof.planDigest!==subset.digest||
        proof.baselineDigest!==baseline.digest||!approval||proof.approval!==approval||!attempt||
        proof.attempt!==attempt||proof.reservation!==attempt||
        canonicalDigest(value)!==canonicalDigest(receipt(proof,value.ref)))return false;
      if(!proof.pass)return true;
      return proof.category===null&&proof.rows.length===checks.length&&checks.every((rule,i)=>{
        const row=proof.rows[i];
        return row.pass&&row.id===rule.id&&row.samples.length===rule.calibrationCases.length&&
          rule.calibrationCases.every(({role,source,expected},j)=>{
            const sample=row.samples[j];
            return sample.role===role&&sample.input===source.digest&&sample.status==='observed'&&
              sample.observation===expected&&sample.runner.binding.purpose==='acceptance-calibration'&&
              sample.runner.binding.requestKey===attempt+'-'+rule.id+'-'+role;
          });
      });
    }catch{return false;}
  }
  return {run,intact};
}
