import {inspectionById,isCalibratedInspection} from '../inspection-checks.mjs';
import {holdGuidance} from './orchestration-status.mjs';

function checkResults(acceptance){
  const invalid=acceptance?.state==='invalid';
  const record=invalid?null:acceptance?.record;
  const counts={合格:0,不合格:0,確認不能:0,未検査:0};
  const checks=(acceptance?.checks??[]).map(check=>{
    const row=record?.rows?.find(r=>r.id===check.id);
    const result=invalid?'確認不能':!row?'未検査':row.pass===true?'合格':row.category==='implementation'?'不合格':'確認不能';
    counts[result]++;
    let label=result;
    const inspection=inspectionById(check.id,acceptance.qualityGroups,acceptance.functionChecks);
    if(inspection&&result==='不合格'){
      const names=inspection.failures(row.failedChecks).map(id=>inspection.labels[id]);
      if(names.length)label+='（'+names.join('、')+'）';
    }
    if(isCalibratedInspection(inspection)&&row&&!row.pass){
      if(row.issue==='tests-invalid')label+='（追加テストを確認）';
      if(row.issue==='candidate-failed')label+='（候補の実装を確認）';
      if(row.category==='acceptance-plan')label+='（検査器を確認）';
      if(row.category==='environment')label+='（検査環境を確認）';
    }
    return {...check,label,needsAttention:!!record&&result!=='合格'};
  });
  const other=['不合格','確認不能','未検査'].filter(key=>counts[key]);
  const checkParts=record&&checks.length?
    [counts.合格+' / '+checks.length+' 項目 合格',...other.map(key=>key+' '+counts[key]+'項目')]:[];
  const checkSummary=record&&checks.length?
    [checks.length+'項目中'+counts.合格+'項目合格',...other.map(key=>key+counts[key]+'項目')].join('、'):'';
  return {checks,checkParts,checkSummary};
}

// A normal project review can finish without an independent delivery.
export function goalOutcome(run){
  if(!run.goalMode)return null;
  const {acceptance,stages=[],state}=run;
  const record=acceptance?.record;
  const completed=state==='completed',held=state==='held';
  const edit=run.folderAccess==='edit'&&stages.some(s=>s.role==='worker'&&
    (!s.permission||s.permission.operations?.some(operation=>['LORD経由のファイル作成・編集','LORD経由の指定ファイルの更新'].includes(operation))));
  const target=edit?'対象フォルダのファイルを直接更新します。別のリポジトリへの自動反映は行いません。':'';
  // A run can have at most one goal-delivery receipt. Unknown is not zero.
  let status='',next='',delivery=null;
  if(!acceptance){
    if(completed)status='レビュー完了。この経路では独立検収・Inbox 納品なし。';
  }else if(state==='draft'){
    status=acceptance.version===2?'実装後に独立検査を行い、差分と結果をレビュー担当に渡します。同じ版で両方に合格した場合だけ納品します。':
      'レビュー後、承認した条件を固定の検査で確認します。';
    if(acceptance.calibrationRequired)status='承認後、担当への初回送信前に検査器の事前校正を行います。'+status;
  }else if(acceptance.state==='invalid'||(completed&&!record)){
    delivery={state:'unconfirmed',count:null,detail:'検収記録と証拠を照合できません。'};
    status=delivery.detail+'納品状態は未確認です。';
    next='保存した証拠と対象の版を確認してください。';
  }else if(completed&&acceptance.state==='passed'){
    // Older servers only send the verified boolean. A reason alone never proves delivery.
    const receipt=acceptance.receiptState;
    const verdict='第'+record.iteration+'周の独立検収に合格。';
    if(acceptance.delivered===true&&(receipt===undefined||receipt==='matched')){
      const reason='受領記録が一致しました。';
      delivery={state:'delivered',count:1,detail:verdict+reason};
      status=verdict+'Inbox に納品済みです。'+reason;
    }else{
      const reason=receipt==='missing'?'照合できる受領記録が見つかりません。':
        receipt==='mismatch'?'受領記録と検収記録が一致しません。':'受領記録の一致を確認できません。';
      delivery={state:'unconfirmed',count:null,detail:verdict+reason};
      status=verdict+'Inbox への納品未確認。'+reason;
      next='「再取得」で更新し、未確認のままならこの実行の受領記録を確認してください。';
    }
  }else if((state==='running'||held)&&['pending','checked','failed','unconfirmed'].includes(acceptance.state)){
    let detail='独立検収の確定記録はありません。';
    if(!record&&acceptance.calibration?.state==='failed')
      detail='事前校正を通過できず、担当への送信前に停止しました。';
    else if(!record&&!held&&acceptance.calibration?.state==='pending')
      detail='検査器の事前校正を待っています。';
    else if(record&&acceptance.state==='checked')
      detail='第'+record.iteration+'周の独立検査に合格。レビューと最終照合は完了していません。';
    else if(record)detail='第'+record.iteration+'周の独立検収は'+(acceptance.state==='failed'?'不合格':'結果未確定')+'。';
    delivery={state:'undelivered',count:0,detail};
    status=detail+'未納品です。';
  }else{
    delivery={state:'unconfirmed',count:null,detail:'実行状態と検収結果を照合できません。'};
    status=delivery.detail+'納品状態は未確認です。';
  }
  if(held){
    const guidance=holdGuidance(run);
    const failedChecks=record?.rows?.filter(row=>!row.pass&&
      isCalibratedInspection(inspectionById(row.id,acceptance.qualityGroups,acceptance.functionChecks)));
    const inspectionIssue=acceptance?.calibration?.state==='failed'?acceptance.calibration.category:
      ['unknown','environment','acceptance-plan'].find(category=>failedChecks?.some(row=>row.category===category));
    if(guidance&&(stages.some(s=>s.state==='unknown')||run.spending?.unresolved>0))
      next=guidance.next;
    else if(stages.some(s=>s.state==='unknown')||inspectionIssue==='unknown'||
      (acceptance?.state==='unconfirmed'&&!['acceptance-plan','environment'].includes(inspectionIssue)))
      next='再送せず、実行中の処理が残っていないか、停止状況と最後の操作記録を確認してください。';
    else if(run.revoked)next='承認は取り消されています。対象フォルダの変更と最後の操作記録を確認してください。';
    else if(inspectionIssue==='acceptance-plan')next='自動修正を停止しました。検査器の版と登録条件を確認してください。';
    else if(inspectionIssue==='environment')next='検査環境と実行に必要なファイルを確認してください。';
    else if(!next&&guidance)next=guidance.next;
    else if(!next)next=run.ownerQuestion?'「決めてほしいこと」を確認し、依頼に方針を書き足してください。':
      '未達・確認不能の条件と最後の操作記録を確認し、必要な修正を判断してください。';
  }
  return {status,next,target,delivery,delivered:delivery?.state==='delivered',...checkResults(acceptance)};
}
