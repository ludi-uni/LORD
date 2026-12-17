// Closed list of host-defined browser reports. A page cannot add a new check
// or carry diagnostics into the reviewer prompt by extending its JSON.
export function inspection(id,parser,labels){
  const steps=Object.freeze(Object.keys(labels));
  return Object.freeze({id,parser,steps,labels:Object.freeze(labels),
    failures:values=>Array.isArray(values)?steps.filter(step=>values.includes(step)):[],
    counts:failedChecks=>({tests:steps.length,pass:steps.length-failedChecks.length,
      fail:failedChecks.length,cancelled:0,skipped:0,todo:0,failedChecks})
  });
}

export const directoryCheck=inspection('project-directory-browser','playwright-directory-v1',{
  initial:'固定と履歴の初期表示','other-key':'別キーの除外','other-area':'別の保存先の除外',
  clear:'一括削除の同期',named:'個別更新の同期',temporary:'一時保存への切替',
  'temporary-clear':'一時保存の維持','storage-denied':'保存先の取得拒否'
});
export const runListCheck=inspection('project-run-list-browser','playwright-run-list-v1',{
  future:'承認待ちの残り時間',expired:'期限切れの表示',invalid:'期限不明の表示',
  'non-draft':'実行中・完了の表示',held:'保留の表示',links:'詳細へのリンク',
  ticking:'残り時間の更新',transition:'期限切れへの切り替え'
});

const checks=[directoryCheck,runListCheck];
export const browserCheckById=id=>checks.find(item=>item.id===id);
export const browserCheckByParser=parser=>checks.find(item=>item.parser===parser);
