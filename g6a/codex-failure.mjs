// Only host-defined categories and bounded token counters may leave the adapter.
// Provider error messages, CLI output and intermediate answers never enter proof.
const causes=Object.freeze({
  'config-rejected':'専用環境の設定を確認できませんでした。',
  'precheck-denied':'送信前に承認内容や作業状態を再確認できませんでした。',
  'dispatch-busy':'送信記録の保存時にデータベースが使用中でした。',
  'dispatch-failed':'送信前の最終確認か送信記録の保存に失敗しました。',
  'process-start':'Codexの起動を確認できませんでした。',
  'process-exit':'Codexが正常終了しませんでした。',
  'output-limit':'受信データが上限を超えました。',
  'stream-error':'応答の読み書きが中断されました。',
  'protocol-error':'応答の形式や順序を確認できませんでした。',
  'inventory-invalid':'Codexの空の一覧確認が成立しませんでした。接続先、引数、結果、開始と終了の対応を確認してください。',
  'unexpected-item':'Codexから許可された回答以外の操作通知を受け取りました。',
  'provider-error':'接続先がエラーを返しました。',
  'scope-mismatch':'依頼と応答の識別情報が一致しません。',
  'turn-incomplete':'処理の完了通知を確認できませんでした。',
  'turn-failed':'接続先の処理が正常に完了しませんでした。',
  'final-missing':'最終回答が届きませんでした。',
  'final-ambiguous':'最終回答を一つに特定できませんでした。',
  'final-invalid':'最終回答の形式や長さを確認できませんでした。',
  'summary-mismatch':'完了通知と受け取った回答が一致しません。',
  'usage-invalid':'使用量の通知に不整合がありました。',
  'timeout':'応答の待ち時間を超えました。',
  'aborted':'応答の確認が中断されました。',
  'interrupted':'処理の終了を確認する前にLORDが中断されました。',
  'save-failed':'受け取った回答の保存を確定できませんでした。',
  'transport-error':'Codexとの通信結果を確定できませんでした。'
});
export const codexFailureCode=code=>typeof code==='string'&&Object.hasOwn(causes,code);
const counters=['inputTokens','outputTokens','cachedInputTokens'];
function validated(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return;
  const entries={};
  for(const key of counters){
    if(!Object.hasOwn(value,key)||value[key]==null)continue;
    if(!Number.isSafeInteger(value[key])||value[key]<0)return;
    entries[key]=value[key];
  }
  if(entries.cachedInputTokens!==undefined&&
    (entries.inputTokens===undefined||entries.cachedInputTokens>entries.inputTokens))return;
  return Object.keys(entries).length?entries:undefined;
}

// One accumulator per invocation, never per role, session or project. Updates
// carry a cumulative total for a single turn, so never add snapshots together.
export function codexObservation(){
  let code,usage,usageState;
  return {
    update(detail){
      if(codexFailureCode(detail?.code))code=detail.code;
      if(detail?.usageState===undefined)return;
      const state=detail.usageState;
      usage=state==='partial'||state==='reported'?validated(detail.usage):undefined;
      usageState=usage?state:'unavailable';
      return {usageState,...(usage?{usage}:{})};
    },
    failure({signal,contacted,saveFailed}){
      const reason=saveFailed?'save-failed':signal.aborted?
        (signal.reason?.name==='TimeoutError'?'timeout':'aborted'):code??'transport-error';
      return {code:reason,usageState:contacted&&usage?usageState:'unavailable',...(contacted&&usage?{usage}:{})};
    }
  };
}

// A small read model for both pre-send failures and unresolved handoffs.
// The caller verifies the route, approval and attempt before projecting.
export function codexFailure(value,contacted){
  if(!value||!codexFailureCode(value.code))return null;
  const state=value.usageState;
  const usage=contacted&&(state==='reported'||state==='partial')?validated(value.usage):undefined;
  return {code:value.code,reason:causes[value.code],contacted,usageState:usage?state:'unavailable',
    inputTokens:usage?.inputTokens??null,outputTokens:usage?.outputTokens??null,cachedInputTokens:usage?.cachedInputTokens??null};
}
