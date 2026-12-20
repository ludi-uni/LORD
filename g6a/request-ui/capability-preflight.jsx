import React from 'react';

const names={
  'C10.file-operation':'ファイル操作','C09.code-editing':'コード生成・編集',
  'C13.independent-review':'独立レビュー','C13.validation':'妥当性確認','C10.browser-operation':'ブラウザ操作'
};
const methods={
  workspace:'LORD経由のファイル操作','diff-v1':'差分編集',full:'全文編集',
  reviewer:'レビュー担当',stdout:'登録された出力検査',
  'node-run-time-mutations-v1':'生成テストの検出力を確認（日時の誤り15種類）',
  'node-test-quality-v1':'案件に登録された条件で生成テストの検出力を確認',
  'node-function-contract-v1':'関数の戻り値・入力の変更・出力・残る状態を検査',
  'playwright-directory-v1':'Playwrightで一覧の同期を検査',
  'playwright-run-list-v1':'Playwrightで承認期限を検査'
};
const missing={
  disallowed:'必要な工程の権限が不足しています。担当と対象範囲を確認してください。',
  unregistered:'独立検査の登録がありません。機械検査が必要な場合は管理者に登録を依頼してください。',
  stale:'検査の登録内容を照合できません。現在の登録と依頼の版を確認してください。',
  unavailable:'承認の前提を確認できません。期限と接続設定を確認してください。'
};

export function CapabilityPreflight({report}){
  if(!report)return null;
  const gaps=report.requirements.filter(item=>item.status!=='configured').length;
  const mapped=report.catalog==='available';
  const current=({id,method,status})=>{
    if(status!=='configured')return missing[status]??'要確認';
    if(id==='C13.validation'&&method?.startsWith('playwright-'))return '登録済みの画面検査';
    return methods[method]??'要確認';
  };
  return <details className="capability-preflight">
    <summary>必要な能力と実行手段　{gaps?'要確認 '+gaps+'項目':'設定あり'}{!mapped&&' · 資料未確認'}</summary>
    <p>この依頼の設定です。実行前の確認なので、動作と成果は未検証です。</p>
    <ul>{report.requirements.map(item=>
      <li key={item.id}><strong>{item.document?.name??names[item.id]??item.id}</strong>　{current(item)}</li>)}</ul>
    {mapped?<details>
      <summary>資料に載っているツール例</summary>
      <p>AI Capability Mapの資料確認（E1）までで、実行は未検証です。例に挙げたツールの起動や送信先の変更は行いません。</p>
      <ul>{report.requirements.map(({id,document:doc})=>
        <li key={id}>{doc?.name??names[id]??id}　{doc?.status==='documented'?doc.tool:'資料なし'}
          {doc?.status==='documented'&&<small>{doc.evidenceId} · {doc.checkedAt}</small>}
        </li>)}</ul>
      <small>AI Capability Map　参照版 {report.revision.slice(0,12)}</small>
    </details>:<p>{report.catalog==='stale'?'資料が参照版と一致しません。':'能力の資料を読み込めませんでした。'} 管理者に参照元を確認してください。</p>}
  </details>;
}
