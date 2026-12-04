// Use only around checks completed before an approval record or execution is started.
export class ApprovalRefused extends Error {}
export function beforeApproval(check){
  try{return check();}
  catch(error){throw new ApprovalRefused('Approval conditions changed',{cause:error});}
}

// Status, not a token. Never serialize assertion errors, paths or resource records.
export function checkReadiness(db,kind,verify) {
  db.exec('BEGIN DEFERRED');
  let phase='target';
  try {
    const binding=verify(p=>{phase=p;});
    return {kind,status:'ready',scope:'local-only',external:'not-evaluated',binding,checkedAt:Date.now()};
  } catch {
    return {kind,status:'blocked',reason:phase};
  } finally {db.exec('ROLLBACK');}
}
