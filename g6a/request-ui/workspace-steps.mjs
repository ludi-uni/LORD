// Navigation only. Never infer permission to create a plan, approve, or resume work.
const steps = {
  approve: {tab:2,label:'計画を確認する',message:'作業はまだ始まっていません。計画の内容と承認期限を確認してください。'},
  'awaiting-start': {tab:3,label:'進捗を見る',message:'承認を受け付けました。作業の開始を待っています。'},
  working: {tab:3,label:'進捗を見る',message:'作業中です。進捗画面で最新の工程を確認できます。'},
  held: {tab:3,label:'保留の理由を確認する',message:'作業は保留中です。停止状況と次にできる操作を確認してください。'},
  delivered: {tab:4,label:'成果物を見る',message:'納品済みです。変更内容と検収結果を確認できます。'},
};

export function requestStep(request) {
  // Only explicit requests can own a normal workspace plan.
  const key=request.state.key;
  return request.identity==='explicit'&&Object.hasOwn(steps,key)?steps[key]:null;
}

// The specification summary omits retainInTest. Compare the two original
// proposals for the same conversation, using the editor's input-based selection.
export function retainedSelectionChange(previous,current) {
  if(!previous||!current)return null;
  const selected=rows=>new Set(rows.filter(row=>row.selected).map(row=>row.input));
  const before=selected(previous),after=selected(current);
  const added=[...after].filter(input=>!before.has(input)).length;
  const removed=[...before].filter(input=>!after.has(input)).length;
  return added||removed?{added,removed}:null;
}

export function planStep(plan,revision,expired=false) {
  if(!plan)return revision
    ?{tab:1,label:'仕様と作業対象を確認する',message:'計画はまだありません。仕様と作業対象を確認して計画を作成できます。'}
    :{tab:0,label:'会話に戻る',message:'計画に使える仕様がまだありません。会話で目的と期待する結果を伝えてください。'};
  switch(plan.state){
    case 'draft': return expired
      ?{tab:2,label:'計画の期限を確認する',message:'承認期限が過ぎたか、期限を確認できません。作業は始まっていません。'}
      :steps.approve;
    case 'approved': return steps['awaiting-start'];
    case 'running': return steps.working;
    case 'held': return steps.held;
    case 'delivered': return plan.delivery?steps.delivered:null;
    default: return null;
  }
}
