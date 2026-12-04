// R2.9 standard approval sheet. Each kind keeps its own endpoint, wording and authority.
import {useEffect,useRef,type ReactNode} from 'react';import {KIND,acceptUntil,blockers,changes,type Binding} from './approval.mjs';
const roleNames:Record<string,string>={planner:'計画','technical-review':'詳細化',worker:'実装'};
const opNames:Record<string,string>={add:'追加',edit:'編集',delete:'削除'};
const unknown='未確定（画面の状態に含まれていません）';
const time=(t:number|null)=>t===null?unknown:new Date(t).toLocaleString('ja-JP');
const show=(v:unknown)=>v===undefined?'（未指定）':v===''?'""（空文字）':JSON.stringify(v);
function expectText(e:any){if(!e||typeof e!=='object')return unknown;if(e.rejected)return '例外（拒否）';return 'out' in e?show(e.out):unknown}
export function ApprovalSheet({frozen,current,now,live,busy,error,dialogOnly,slotBusy,onClose,onApprove}:{frozen:Binding,current:Binding|null,now:number,live:boolean,busy:boolean,error:string,dialogOnly:boolean,slotBusy:boolean,onClose:()=>void,onApprove:()=>void}){
  const box=useRef<HTMLDivElement>(null);useEffect(()=>{box.current?.focus();const k=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose()};addEventListener('keydown',k);return ()=>removeEventListener('keydown',k)},[]);
  const trial=frozen.kind===KIND.qualification,diff=changes(frozen,current),stop=blockers(current??frozen,{now,dialogOnly,slotBusy}),until=acceptUntil(frozen),blocked=diff.length>0||stop.length>0;
  const rows:[string,ReactNode][]= [
    ['対象',<>{trial?'プロバイダー資格化試験':'案件'} · <code>{frozen.id}</code></>],
    ['目的',frozen.goal??unknown],
    ['対象となる版',<>{trial?'1（試験契約の固定版）':frozen.revision??unknown} · digest <code>{frozen.digest?frozen.digest.slice(0,12)+'…':unknown}</code>{trial&&<> · 資源確認 <code>{frozen.review?frozen.review.slice(0,12)+'…':unknown}</code></>}</>],
    ['要求',frozen.requirements?.length?<ul>{frozen.requirements.map((r,i)=><li key={i}>{r.id&&<code>{r.id}</code>} {r.description??unknown}</li>)}</ul>:unknown],
    ['許可された操作範囲',frozen.scope?.length?<ul>{frozen.scope.map((x,i)=><li key={i}><code>{x.path??unknown}</code>（{x.ops.map(o=>opNames[o]??o).join('・')||unknown}）</li>)}</ul>:frozen.outputs?.length?<>成果物 {frozen.outputs.map(o=><code key={o}>{o}</code>)} の候補提出のみ</>:unknown],
    ['検収条件',frozen.acceptance?.length?<ul>{frozen.acceptance.map((c,i)=><li key={i}>{c.required?'必須':'任意（今回は未実施）'} · {c.id??unknown}{c.requirement&&<> · 要求 {c.requirement}</>}<ul>{c.cases.map((t,j)=><li key={j}>入力 <code>{show(t.input)}</code> → {expectText(t.expect)}</li>)}</ul></li>)}</ul>:unknown],
    ['起動するプロバイダーと役割',frozen.routes&&Object.keys(frozen.routes).length?<ul>{Object.entries(frozen.routes).map(([r,m])=><li key={r}>{roleNames[r]??r}：<code>{m}</code></li>)}</ul>:unknown],
    ['起動回数・費用',<>最大起動 {frozen.budget??unknown}{frozen.budget!==null&&' 回'} ／ 追加費用上限 {frozen.maxJPY===null?unknown:`¥${frozen.maxJPY}`}</>],
    ['承認期限',<>{time(frozen.deadline)}{until!==null&&<>（承認の受付は {new Date(until).toLocaleTimeString('ja-JP')} まで）</>}</>],
    ['外部送信',frozen.classification||frozen.destination?<>情報区分 {frozen.classification??unknown} ／ 送信先 {frozen.destination??unknown}{frozen.externalEffects===false&&' ／ 外部作用なし'}</>:unknown],
  ];
  return <div className="sheet-backdrop" onClick={e=>{if(e.target===e.currentTarget)onClose()}}><div className="approval-sheet" role="dialog" aria-modal="true" aria-labelledby="approval-title" tabIndex={-1} ref={box}>
    <small>{trial?'PROVIDER QUALIFICATION':'EXECUTION APPROVAL'}</small>
    <h2 id="approval-title">{trial?'資格化試験の承認':'案件の実行承認'}</h2>
    <p className="sheet-scope">{trial?'この承認は、この資格化試験を1回だけ開始するためのものです。通常案件の実行を許可するものではなく、資格の付与でもありません。':'この承認は、下の版の案件1件だけを実行するためのものです。プロバイダーの資格や、他の案件の実行を許可するものではありません。'}</p>
    <dl>{rows.map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    <section><h3>承認後に起きること</h3><p>{trial?'専用workspaceで試験を1回だけ開始します。再送・自動修正はしません。結果は資格判定の材料として記録され、独立検収に通った場合だけInboxへ届きます。':'計画→詳細化→実装→独立検収→納品が自動で進みます。途中で再承認は求めません。失敗・結果不明のときは再送せず保留します。独立検収に合格した成果物だけがInboxへ一度だけ届きます。'}</p>
    <h3>取り消せないこと</h3><p>{live?(frozen.routes?'承認すると上記のプロバイダーが起動します。':'承認すると試験用のプロバイダーが起動します（プロバイダー名はこの画面の状態に含まれていません）。')+'起動後の利用枠の消費と、送信した公開内容は取り消せません。':'この環境ではモデルを起動しません。承認の記録は取り消せません。'}</p></section>
    {!current&&<div role="alert" className="sheet-stale"><strong>承認対象が見つかりません。</strong> 削除・置換されたか、別の試行に変わりました。この画面からは承認できません。閉じて確認し直してください。</div>}
    {current&&diff.length>0&&<div role="alert" className="sheet-stale"><strong>確認後に内容が変わりました。</strong> 変更：{diff.join('、')}。この画面からは承認できません。閉じて最新の内容を確認し直してください。</div>}
    {diff.length===0&&stop.length>0&&<div role="alert" className="sheet-stale">{stop.map(t=><p key={t}>{t}</p>)}</div>}
    {error&&<p role="alert">{error}</p>}
    <div className="sheet-actions"><button onClick={onClose}>閉じる</button><button className="primary" disabled={busy||blocked||live} onClick={onApprove}>{trial?'この資格化試験を1回だけ開始':live?'この内容で実行を承認（モデルを起動）':'この内容で実行を承認'}</button></div>
  </div></div>}
