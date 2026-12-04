import {createHash} from 'node:crypto';

export const revokedReason='この依頼の実行許可を取り消しました。';

// This only withdraws authority for future actions. The running attempt owns its
// slot until the executor has separately determined the outcome of the call.
export function revokeStageRun(c,id,digest,requireValue){
  return c.tx(()=>{
    const row=c.q('select j.body,j.state,j.approval,r.contract,r.reason from jobs j join orch_runs r using(id) where id=?',id);
    requireValue(row,'対象の依頼が見つかりません。',404);
    const expected=createHash('sha256').update(id+row.body).digest('hex');
    const routes=JSON.parse(row.contract).routes;
    requireValue(digest===expected&&routes?.length>0&&routes.every(route=>route.permission),'工程の許可と依頼の版を再取得してください。');
    if(row.approval===null&&row.reason===revokedReason)return {revoked:true};
    requireValue(row.state==='draft'||row.state==='running'&&row.approval===expected,'この依頼はすでに終了しています。');
    c.u("update jobs set approval=null,state=case when state='draft' then 'held' else state end where id=?",id);
    c.u('update orch_runs set reason=? where id=?',revokedReason,id);
    return {revoked:true};
  });
}
