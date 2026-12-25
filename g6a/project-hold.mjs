// Read-only projection shared by the project list, cross-project search and
// detail. Do not return provider output, operator text or the raw attempt proof.
const roles=new Set(['planner','instructor','worker','reviewer']);
const funding=new Set(['funding-unknown','eligibility-unknown','quota-unknown','funding-expired']);
const limits=new Set(['call-limit','iteration-limit','same-cause-three-times','owner-decision-needed']);

function category(row){
  if(row.saveFailed)return 'save-unconfirmed';
  if(row.state==='unknown'||row.unsettled)return 'result-unconfirmed';
  if(row.revoked)return 'revoked';
  if(row.stop==='approval-changed')return 'approval-changed';
  if(row.stop==='quota-exhausted')return 'quota';
  if(funding.has(row.stop))return 'funding';
  if(row.workspace==='context-limit')return 'context-limit';
  if(row.workspace==='turn-budget-exhausted')return 'turn-limit';
  if(row.workspace==='repeated-request'||row.workspace==='no-progress')return 'no-progress';
  if(row.workspace==='final-read-incomplete')return 'final-read-incomplete';
  if(row.workspace==='change-report-mismatch')return 'change-report-mismatch';
  if(row.workspace==='format-limit'||row.replyError)return 'reply-rejected';
  if(row.checkCategory==='acceptance-plan')return 'inspection-configuration';
  if(row.checkCategory==='environment'||row.checkCategory==='unknown')return 'inspection-unconfirmed';
  // Planner and reviewer decisions can carry arbitrary text, even a string
  // identical to one of the machine reasons. A structured decision wins.
  if(row.goal&&row.state==='verified'){
    if(row.role==='planner'||row.ownerDecision)return 'owner';
    if(row.role==='reviewer'&&limits.has(row.reason))return row.reason;
    if(row.role==='reviewer'&&row.checkCategory==='implementation')return 'inspection-failed';
  }
  return 'unclassified';
}

export function holdSummaries(db,ids,revokedReason){
  const result=new Map();
  if(!ids.length)return result;
  // Load only the selected runs. Use the run-to-stage indices for both the
  // original stages and later rounds, without copying full proofs into lists.
  const rows=db.prepare(`
    with selected as (select value as id from json_each(?)),
    stages as (
      select run,attempt from orch_stages join selected on run=selected.id
      union all
      select run,attempt from orch_goal_iterations join selected on run=selected.id
    )
    select r.id,a.p role,a.state,r.reason,j.approval is null and r.reason=? revoked,
      g.run is not null goal,case when json_valid(g.review) then json_extract(g.review,'$.ownerDecision.needed') end ownerDecision,
      case when json_valid(a.proof) then json_type(a.proof,'$.responseSaveFailure')='object' end saveFailed,
      case when json_valid(a.proof) then exists(select 1 from json_each(a.proof,'$.dispatches')
        where (case when type='object' then json_extract(value,'$.state') end) is not 'returned') end unsettled,
      case when json_valid(a.proof) then json_extract(a.proof,'$.spendingStop.code') end stop,
      case when json_valid(a.proof) then json_extract(a.proof,'$.workspaceStageStop') end workspace,
      case when json_valid(a.proof) then json_type(a.proof,'$.goalReplyError')='text' end replyError,
      case when json_valid(a.proof) then coalesce(json_extract(a.proof,'$.goalAcceptance.category'),
        json_extract(a.proof,'$.inspectionCalibration.category')) end checkCategory
    from selected join orch_runs r on r.id=selected.id join jobs j on j.id=r.id
      left join orch_goal_runs g on g.run=r.id
      left join stages on stages.run=r.id left join attempts a on a.a=stages.attempt and a.j=r.id
    where j.state='held'
    order by saveFailed desc,(a.state='unknown' or unsettled) desc,a.rowid desc
  `).all(JSON.stringify(ids),revokedReason);
  for(const row of rows){
    if(result.has(row.id))continue;
    result.set(row.id,{...(roles.has(row.role)?{role:row.role}:{}),code:category(row)});
  }
  return result;
}
