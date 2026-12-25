// Only surface shared gates that the orchestration approval endpoint actually checks.
export function projectQuarantined(system){
  return system?.developmentBlocked?.value===true||system?.blockReasons?.some(b=>b.reason==='external-quarantine')===true;
}
export function projectStartGuidance(system,options={}){
  const {qualificationEligible=false,normalPermissionsReady=true,normalEnabled=false,normalRouteMatches=false,normalWorkspaceReady=false}=options;
  if(projectQuarantined(system)&&qualificationEligible!==true){
    const hasNormalContext=['normalPermissionsReady','normalEnabled','normalRouteMatches','normalWorkspaceReady'].some(key=>Object.hasOwn(options,key));
    if(!hasNormalContext)return {message:'外部処理の結果を確認するため、保護設定で新しい実行を停止しています。'};
    if(!normalPermissionsReady)return {message:'通常実行の設定機能がまだ準備中です。管理PCの設定を確認してください。'};
    if(!normalRouteMatches)return {message:'通常実行には、送信を許可した接続先を計画・実装・レビューに選んで保存してください。単一の接続先でも、役割ごとに異なる接続先でも構いません。',target:'models'};
    if(!normalEnabled)return {message:'このプロジェクトでは通常実行がまだ有効になっていません。実行許可を確認してください。',target:'permission'};
    if(!normalWorkspaceReady)return {message:'通常実行の作業領域を確認できません。実行許可を開いて、作業領域の案内を確認してください。',target:'permission'};
    return {message:'外部処理の結果を確認するため、保護設定で新しい実行を停止しています。'};
  }
  if(system?.localSlot?.state==='occupied'||system?.blockReasons?.some(b=>b.reason==='slot-occupied')){
    return {message:'別の作業が実行枠を使用しています。その作業が終わるまで待ち、終わったら「状態を再取得」を押してください。実行枠が空いたことを確認できたら、「承認」を押してください。'};
  }
  if(system?.parallel?.used>0&&(system.parallel.available===0||!qualificationEligible)){
    return {message:'プロジェクトの実行枠を使用中です。空きができたら状態を再取得してください。'};
  }
  return null;
}
export function projectStartBlock(system,options={}){return projectStartGuidance(system,options)?.message??null;}

export const validRunDeadline=due=>Number.isSafeInteger(due)&&due>0&&Number.isFinite(new Date(due).getTime());

export function watchRunDeadline(due,expire,{now=Date.now,set=setTimeout,clear=clearTimeout}={}){
  let timer;
  function check(){
    const remaining=due-now();
    if(!validRunDeadline(due)||remaining<=0){expire();return;}
    timer=set(check,Math.min(remaining,2147483647));
  }
  check();
  return ()=>clear(timer);
}

// Guidance never starts a new attempt or releases the held one. Unknown
// responses outrank any other signal, including an older spend diagnosis.
const holdSteps=new Map([
  ['save-unconfirmed',['保存未確認','再送せず、接続先の応答と保存記録を照合してください。']],
  ['result-unconfirmed',['結果未確認','再送せず、処理の停止状況と接続先の実行記録を確認してください。']],
  ['revoked',['承認取消','承認は取り消されています。最後の操作記録と変更ファイルを確認してください。']],
  ['quota',['利用枠の上限','利用枠の回復時期と承認済みの費用条件を確認してください。']],
  ['funding',['費用条件未確認','接続先の利用資格と利用枠を確認してください。']],
  ['approval-changed',['承認内容の変更','承認した内容と現在の設定の違いを確認してください。']],
  ['context-limit',['入力の上限','操作記録を確認し、読み込むファイルの範囲を絞ってください。']],
  ['no-progress',['進展なし','同じ要求か、進展のない呼び出しが続きました。操作記録を確認し、依頼を小さく分けてください。']],
  ['turn-limit',['工程の回数上限','完了した操作と、レビューに必要な残りの回数を確認してください。']],
  ['reply-rejected',['返答の不備','実行詳細で、返答の形式と不足した証拠を確認してください。']],
  ['final-read-incomplete',['再読の記録不足','実行詳細で、最終書き込み後の読了記録が足りないファイルを確認してください。']],
  ['change-report-mismatch',['変更申告の不一致','実行詳細で、実際の変更と申告したファイルの不足・相違を確認してください。']],
  ['inspection-unconfirmed',['検査未確認','再送せず、検査環境の停止状況と検査記録を確認してください。']],
  ['inspection-configuration',['検査器の確認','自動修正を停止しました。検査器の版と登録条件を確認してください。']],
  ['inspection-failed',['検査の未達','不合格の項目と変更箇所を照合してください。']],
  ['owner',['判断待ち','担当者の確認事項を読み、依頼の範囲と判断を整理してください。']],
  ['owner-decision-needed',['確認不能な条件','確認できなかった条件と、不足している証拠を確認してください。']],
  ['same-cause-three-times',['同じ原因で停止','繰り返し未達になった条件と直近の変更を見比べてください。']],
  ['call-limit',['呼び出し上限','呼び出し回数と未達の条件を確認してください。']],
  ['iteration-limit',['周回上限','最後のレビューと未達の条件を確認してください。']],
  ['unclassified',['原因未確認','再送せず、実行詳細の最後の工程と操作記録を確認してください。']]
]);
const holdRoles=new Map([['planner','計画'],['instructor','実装指示'],['worker','実装'],['reviewer','レビュー']]);
export function holdGuidance(run){
  if(run?.state!=='held'||!run.hold)return null;
  const {role,code}=run.hold;
  const unknown=run.stages?.some(stage=>stage.state==='unknown')||run.spending?.unresolved>0;
  const key=unknown&&code!=='save-unconfirmed'?'result-unconfirmed':code;
  const [label,next]=holdSteps.get(key)??holdSteps.get('unclassified');
  return {label:holdRoles.has(role)?holdRoles.get(role)+' · '+label:label,next};
}
