// Shared by the host registration, dispatch and approval screen. Older
// contracts never gain worker pairing when a host is upgraded.
export function goalReadMode(contextMode){
  const editWorkerReads=contextMode==='windowed-edit-progress-v1';
  const progressWorkerReads=contextMode==='windowed-batch-progress-v1'||editWorkerReads;
  const splitWorkerReads=contextMode==='windowed-batch-split-v1'||progressWorkerReads;
  const batchWorkerReads=contextMode==='windowed-batch-v1'||splitWorkerReads;
  const reuseWorkerReads=batchWorkerReads||contextMode==='windowed-reuse-v1';
  const editExcerpts=reuseWorkerReads||contextMode==='windowed-excerpts-v1';
  const pairWorkerPages=editExcerpts||contextMode==='windowed-pairs-both-v1';
  const pairReviewPages=pairWorkerPages||contextMode==='windowed-pairs-v1';
  const windowed=pairReviewPages||contextMode==='windowed-v1';
  return {focused:windowed||contextMode==='focused-v1',windowed,pairWorkerPages,pairReviewPages,editExcerpts,reuseWorkerReads,batchWorkerReads,splitWorkerReads,progressWorkerReads,editWorkerReads};
}

// Repair reads are deliberately limited to paths already approved for this
// exact inspection. They are hints for the active worker, never new authority.
export function repairReadTargets(acceptance,previousInspection,iteration,approval){
  if(!acceptance||!previousInspection||!Number.isInteger(iteration)||iteration<=0||
    typeof approval!=='string'||!approval||typeof acceptance.planDigest!=='string'||!acceptance.planDigest||
    typeof previousInspection.approval!=='string'||!previousInspection.approval||
    typeof previousInspection.planDigest!=='string'||!previousInspection.planDigest||
    previousInspection.approval!==approval||previousInspection.planDigest!==acceptance.planDigest||
    previousInspection.iteration!==iteration||previousInspection.category!=='implementation'||
    !Array.isArray(acceptance.paths)||!Array.isArray(acceptance.qualityGroups)||!Array.isArray(previousInspection.rows))return [];
  const groups=new Map(acceptance.qualityGroups.map(group=>[group?.id,group]));
  const targets=new Set();
  for(const row of previousInspection.rows){
    if(row?.pass!==false||row.category!=='implementation')continue;
    const group=groups.get(row.id);
    const path=row.issue==='candidate-failed'?group?.target?.moduleFile:
      row.issue==='tests-invalid'||row.issue==='missed-faults'?group?.target?.testFile:undefined;
    const index=acceptance.paths.indexOf(path);
    if(index>=0)targets.add(index);
  }
  return [...targets].sort((a,b)=>a-b);
}
