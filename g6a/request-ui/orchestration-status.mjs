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
