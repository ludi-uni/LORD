const array=value=>Array.isArray(value)?value:[];
const criticalTerms=/認証|権限|ログイン|パスワード|トークン|認可|本番|削除|消去|課金|有料|購入|支払|決済|外部.{0,16}(?:送信|公開|送る)|メール送信|(?:データ(?:ベース)?|DB|database)\s*の?\s*移行|\b(?:auth|authentication|authorization|permissions?|credentials?|passwords?|migrations?|migrate|delete|purge|publish|production|billing|payment|deploy|push)\b/i;
const domains=[/\bUI\b|画面|フロント/i,/\bAPI\b|バックエンド|サーバー/i,/データベース|\bDB\b|スキーマ/i,/インフラ|デプロイ|運用/i,/セキュリティ|安全性/i];
const reviewTerms=/(?:複数|二重|並列).{0,24}(?:レビュー|査読)|\b(?:multiple|parallel) reviews?\b/i;

export function workflowRecommendation(draft={}){
  const task=typeof draft.task==='string'?draft.task.trim().normalize('NFKC'):'';
  const actions=Object.values(draft.stageFileActions??{}).flatMap(array);
  const cleanup=draft.cleanupSelection;
  if(actions.includes('delete')||array(cleanup?.receipts).length||array(cleanup?.cargoTargets).length||criticalTerms.test(task)){
    return {level:'critical',label:'Critical',reason:'影響の大きい操作が含まれる可能性があります。承認前に対象と権限を確認してください。'};
  }
  const reviewerCount=array(draft.stages).filter(stage=>stage?.role==='reviewer').length;
  const domainCount=domains.filter(pattern=>pattern.test(task)).length;
  if(reviewerCount>1||reviewTerms.test(task)||domainCount>1)return {level:'advanced',label:'Advanced',reason:'複数領域または複数レビューを要する内容です。'};
  const paths=array(draft.acceptance?.paths),checks=array(draft.acceptance?.checks);
  if(task&&draft.goalMode===true&&!actions.length&&!cleanup&&paths.length===1&&
    typeof paths[0]==='string'&&paths[0].trim()&&checks.length&&checks.every(c=>typeof c?.id==='string'&&c.id.trim()))
    return {level:'quick',label:'Quick',reason:'対象は1ファイルで、登録済みの機械検査があります。'};
  return {level:'standard',label:'Standard',reason:paths.length>1?'複数のファイルをまとめて検証します。':'対象範囲と検査条件を確認して通常の手順で進めてください。'};
}
