// Per-reviewer handoff. Only the host selects sources and advances the cursor.
// A normal file read proves the current candidate, never an omitted repair.
import {sha256} from './tree-store-v2.mjs';
import {reviewContinuity} from './goal-review-continuity.mjs';
import {planTestReplay} from './review-test-evidence.mjs';
import {checkRepairScope,scopeCause} from './repair-scope.mjs';
import {GoalLoopError} from './goal-loop.mjs';
import {repairComparison,repairReviewPages,reviewEvidence} from './goal-review-evidence.mjs';

function check(ok){
  if(!ok)throw new GoalLoopError('acceptance-boundary','修正差分の提示記録と検収対象が一致しません。');
}

export function repairHandoff({record,previousInspection,previousCandidate,candidate,baseline,store,policy,scopeOrigin}){
  const split=policy.findingChecks?.referenceMode==='split-v1';
  if(split)check(scopeOrigin&&record.iteration>1&&(record.iteration!==2||scopeOrigin.digest===previousCandidate.digest));
  const scopeCheck=policy.findingChecks?.repairScope?
    checkRepairScope({policy,store,baseline,scopeOrigin:scopeOrigin??previousCandidate,candidate}):undefined;
  const comparison=split?repairComparison(record,scopeCheck,previousCandidate.digest):undefined;
  const missing=new Set(policy.paths),deliveries=[];
  const packets=new Map(),selective=policy.repairReview==='previous-v7';
  const tests=selective?new Set(policy.qualityGroups?.map(g=>g.target.testFile)):null;
  let stream,pending;
  const continuity=['previous-v2','previous-v3','previous-v4','previous-v5','previous-v6','previous-v7'].includes(policy.repairReview)?
    reviewContinuity({candidate,previousCandidate,store,policy,scopeCheck,missing,pendingPage:()=>pending}):undefined;
  const data=compact=>{
    // Use bytes the diff builder already consults, without generating any
    // read event. Neither this buffer nor the selection enters the prompt.
    const viewed=selective?new Map():null;
    const source=selective?{limits:store.limits,get(file){
      const body=store.get(file);
      if(tests.has(file.path))viewed.set(file.sha256,body);
      return body;
    }}:store;
    const packet=reviewEvidence({record,previousCandidate,candidate,baseline,store:source,policy,compact,comparison});
    const plan=selective?planTestReplay({policy,candidate,packet,viewed}):undefined;
    packets.set(JSON.stringify(packet),{compact,files:packet.repair?.files?.filter(f=>!f.truncated).map(f=>f.path)??[],plan});
    return packet;
  };
  function next(){
    check(deliveries.length&&!pending);
    if(!missing.size)return null;
    stream??=repairReviewPages({previousCandidate,candidate,store,paths:[...missing],comparison,
      ...(continuity?{maxBytes:32*1024}:{})});
    let page;
    do{
      page=stream.next().value;
      check(page);
    }while(!missing.has(page.path));
    pending=JSON.stringify(page);
    return comparison?structuredClone(page):page;
  }
  // Called only for a contacted, returned dispatch. Match the exact serialized
  // host packet, not a claim from a model, a planned prompt or a stale page.
  function received(input){
    const prefix=pending?'LORD_REPAIR_PAGE=':'LORD_REVIEW_EVIDENCE=';
    const fields=input.split('\n').filter(s=>s.startsWith(prefix));
    check(fields.length===1);
    const text=fields[0].slice(prefix.length);
    const entry={input:sha256(input),packet:sha256(text)};
    if(pending){
      check(text===pending);
      const page=JSON.parse(pending),{path,last}=page;
      if(continuity)Object.assign(entry,continuity.received(input,'page',page));
      check(missing.has(path));
      if(last)missing.delete(path);
      deliveries.push({...entry,form:'page',path,last});
      pending=null;
    }else{
      const known=packets.get(text);
      check(known);
      if(continuity)Object.assign(entry,continuity.received(input,'packet',JSON.parse(text),known.plan));
      if(selective&&!deliveries.length)entry.plannedTests=known.plan;
      for(const path of known.files)missing.delete(path);
      deliveries.push({...entry,form:known.compact?'compact':'normal'});
    }
  }
  const receipt=()=>({approval:record.approval,attempt:record.attempt,iteration:record.iteration,
    planDigest:record.planDigest,checkDigest:record.digest,previousCheck:previousInspection.digest,
    previousAttempt:previousInspection.attempt,previousIteration:previousInspection.iteration,
    previousDigest:previousCandidate.digest,candidateDigest:candidate.digest,
    ...(scopeCheck?{scopeCheck:{...scopeCheck}}:{}),
    ...(comparison?{comparison:{...comparison}}:{}),
    deliveries:structuredClone(deliveries),missing:[...missing],...(continuity?.incomplete()?{contextIncomplete:true}:{}),
    complete:deliveries.length>0&&!missing.size&&!pending&&!continuity?.incomplete()});
  function plannedTests(packet){
    const known=packets.get(JSON.stringify(packet));check(known);
    return structuredClone(known.plan);
  }
  return Object.freeze({data,next,received,receipt,...(continuity?{continuity}:{}),...(selective?{plannedTests}:{})});
}

// Explicit failures and owner decisions remain authoritative. A complete
// handoff is necessary but cannot authorize an out-of-scope repair.
export function requireRepairEvidence(review,receipt){
  if(review.ownerDecision?.needed||!review.criteria.every(c=>c.status==='verified'))return review;
  const scope=receipt.scopeCheck;
  if(receipt.complete&&(!scope||scope.status==='clear'))return review;
  const id=scope?.id??'scope',hasScope=review.criteria.some(c=>c.id===id);
  const violation=receipt.complete&&hasScope&&scope?.status==='violation';
  const cause=receipt.complete&&scope?scopeCause(scope):receipt.contextIncomplete?
    '判定に必要な修正差分の要点を引き継げなかったため、納品を保留しました。':
    '修正直前からの差分が一部未確認です。対象の変更範囲を確認できないため、納品を保留しました。';
  return {...review,criteria:review.criteria.map(c=>{
    if(hasScope&&c.id!==id)return c;
    if(!scope)return {...c,status:'unverifiable',cause};
    return {id:c.id,status:violation?'unmet':'unverifiable',evidence:c.evidence,cause};
  })};
}
