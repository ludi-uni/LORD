import assert from 'node:assert/strict';
import test from 'node:test';
import {ApiError,api,authChallenge,isTransientReadFailure,watchTransientReadRecovery,sourceRequestReference,matchesSourceRequest,validSavedSpecificationChoice} from './request-ui/client.mjs';
import fs from 'node:fs';

test('request UI only recognizes exact LORD authentication challenge markers',async t=>{
  const prior=globalThis.fetch;
  t.after(()=>{globalThis.fetch=prior;});
  const cases=[
    [401,'pairing-required','pairing-required'],
    [403,'access-required','access-required'],
    [401,'access-required',null],
    [403,'pairing-required',null],
    [401,null,null],
    [403,null,null],
  ];
  for(const [status,marker,auth] of cases){
    const headers=new Headers(marker?{'X-LORD-Auth':marker}:{});
    assert.equal(authChallenge(status,headers),auth);
    globalThis.fetch=async()=>new Response('untrusted upstream detail',{status,headers});
    await assert.rejects(api('system'),error=>error instanceof ApiError&&error.status===status&&error.auth===auth);
  }
});

test('ordinary request lists offer archive and restore, never permanent deletion',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const list=source.slice(source.indexOf('function List('),source.indexOf('function recordsFor('));
  assert.match(list,/action:archived\?'restore':'archive'/);
  assert.match(list,/r\.canOrganize===true/);
  assert.doesNotMatch(list,/delete-empty|空依頼を(?:一括)?削除|削除する|canDeleteEmpty/);
});

test('new project registration makes normal execution an explicit opt-in for any authorized three or four stage route',()=>{
  const source=fs.readFileSync(new URL('./request-ui/project-orchestration.jsx',import.meta.url),'utf8');
  const form=source.slice(source.indexOf('function ProjectForm('),source.indexOf('function ProjectModels('));
  assert.match(form,/登録後に通常実行を有効にする/);
  assert.match(form,/登録して通常実行を有効にする/);
  assert.match(form,/const \[enableNormal,setEnableNormal\]=useState\(false\)/);
  assert.match(form,/推奨構成を使う（任意）：/);
  assert.match(form,/単一の接続先でも、役割ごとに異なる接続先でも登録できます/);
  assert.match(form,/expectedPermissionGeneration:result\.permissionGeneration\?\?0/);
  assert.match(form,/expectedPermissionGeneration:current\.permissionGeneration\?\?0/);
  assert.doesNotMatch(form,/const next=canApplyExecutionPreset/);
  assert.match(form,/onReconcile/);
  assert.match(form,/registrationUncertain/);
  assert.match(form,/通常実行をもう一度有効にする/);
  assert.match(form,/async function permit\(connection\)/);
  assert.match(form,/onClick=\{\(\)=>permit\(c\)\}/);
});

test('normal execution and goal-loop eligibility use authorized routes rather than a provider preset',()=>{
  const source=fs.readFileSync(new URL('./request-ui/project-orchestration.jsx',import.meta.url),'utf8');
  assert.match(source,/const normalRouteReady=\(project,connections\)=>\{/);
  assert.match(source,/\['planner','worker','reviewer'\]\.every\(role=>stageRoles\.includes\(role\)\)/);
  assert.match(source,/array\(connection\.classifications\)\.includes\(project\.classification\)/);
  assert.match(source,/array\(project\.allowed\)\.includes\(project\.roles\[role\]\)/);
  assert.match(source,/normalWorkspaceDescription=roles=>Object\.values\(roles\?\?\{\}\)\.includes\('devin'\)/);
  assert.match(source,/normalRouteMatches&&stageRoles\.length===4/);
  assert.match(source,/expectedPermissionGeneration:project\.permissionGeneration\?\?0/);
  const status=fs.readFileSync(new URL('./request-ui/orchestration-status.mjs',import.meta.url),'utf8');
  assert.match(status,/単一の接続先でも、役割ごとに異なる接続先でも構いません/);
  assert.doesNotMatch(status,/担当・モデル構成は通常実行に対応していません/);
});

test('model catalog refresh is explicit, bounded, and preserves missing draft selections',()=>{
  const source=fs.readFileSync(new URL('./request-ui/project-orchestration.jsx',import.meta.url),'utf8');
  assert.match(source,/request\('orchestration\/models\/refresh',\{body:id\?\{id\}:\{\}\}\)/);
  assert.match(source,/candidates\.slice\(0,80\)/);
  assert.match(source,/model!==connection\?\.defaultModel&&options\.includes\(model\)/);
  assert.match(source,/モデルを選び直す/);
  assert.match(source,/cache:'以前に取得した一覧'/);
  assert.match(source,/updated:catalog\.updated/);
  assert.match(source,/<ModelCatalog connections=\{data\.connections\}/);
  assert.match(source,/取得時の Codex CLI/);
  assert.match(source,/path:'PATH から検出',configured:'管理者がパスを指定'/);
  assert.match(source,/バージョン不明/);
  assert.doesNotMatch(source,/runtime\.path/);
});

test('request lists only describe organization when an eligible row is present',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const list=source.slice(source.indexOf('function List('),source.indexOf('function recordsFor('));
  assert.match(list,/rows\.some\(r=>r\.canOrganize===true\)/);
});

test('request list keeps its filters and page after management changes',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const list=source.slice(source.indexOf('function List('),source.indexOf('function recordsFor('));
  const manage=list.slice(list.indexOf('const manage='),list.indexOf('return <>'));
  assert.doesNotMatch(manage,/update\(/);
  assert.match(list,/アーカイブしました/);
  assert.match(list,/アーカイブから戻しました/);
  assert.match(list,/最後のページへ移動/);
});

test('empty request lists explain whether filters, archives, or a new request caused the empty state',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const list=source.slice(source.indexOf('function List('),source.indexOf('function recordsFor('));
  assert.match(list,/条件に一致する(?:アーカイブ済みの)?依頼はありません/);
  assert.match(list,/アーカイブ済みの依頼はありません/);
  assert.match(list,/依頼はまだありません/);
  assert.doesNotMatch(list,/!rows\.length&&<p[^>]*>[^<]*<button/);
});

test('transient read recovery retries only on passive recovery signals and owns one timer',()=>{
  const listeners=new Map(),timerCalls=[],timers={setInterval(fn,ms){timerCalls.push({fn,ms});return timerCalls.length;},clearInterval(id){timerCalls[id-1].cleared=true;}},target={
    addEventListener(name,fn){listeners.set(name,fn);},removeEventListener(name,fn){assert.equal(listeners.get(name),fn);listeners.delete(name);}
  },document={hidden:false};
  let reads=0;
  const stop=watchTransientReadRecovery({transient:true,onRead:()=>{reads++;},target,document,timers});
  assert.equal(timerCalls.length,1);assert.equal(timerCalls[0].ms,45000);
  listeners.get('online')();listeners.get('focus')();timerCalls[0].fn();assert.equal(reads,3);
  document.hidden=true;timerCalls[0].fn();assert.equal(reads,3);
  stop();assert.equal(timerCalls[0].cleared,true);assert.equal(listeners.size,0);
  const inactive=watchTransientReadRecovery({transient:false,onRead:()=>{reads++;},target,document,timers});
  assert.equal(timerCalls.length,1);inactive();
});

test('only network failures and temporary gateway responses are transient reads',()=>{
  assert.equal(isTransientReadFailure(new TypeError('network')),true);
  for(const status of [502,503,504])assert.equal(isTransientReadFailure(new ApiError(status)),true);
  for(const status of [401,403,404,422,500])assert.equal(isTransientReadFailure(new ApiError(status)),false);
});

test('detail tabs preserve a selected plan until the explicit all-plans link resets it',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/const scopedHref=t=>viewHref\(d\.id,t,planId\)/);
  assert.match(detail,/function jump\(t\)\{location\.hash=scopedHref\(t\);\}/);
  assert.match(detail,/href=\{scopedHref\(1\)\}>仕様案を確認する/);
  assert.match(detail,/href=\{viewHref\(d\.id,tab\)\}>この依頼の全計画を見る/);
});

test('detail tab panels can receive keyboard focus while their read-only contents are browsed',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/role="tabpanel"[^>]*tabIndex=\{0\}/);
});

test('approved sheets are history views without renewed approval actions',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const sheet=source.slice(source.indexOf('function Sheet('),source.indexOf('const stepLabel='));
  assert.match(sheet,/confirmed\?\(target.kind===types\[1\]\?'資格化試験の承認記録':'計画の承認記録'\):name/);
  assert.match(sheet,/send&&!confirmed&&<button/);
  assert.match(sheet,/!confirmed&&<button className="primary"/);
});

test('sheet loading errors retain the sheet context instead of navigating the request desk',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  assert.match(source,/function Load\([^)]*sheet=false/);
  const sheet=source.slice(source.indexOf('function Sheet('),source.indexOf('const stepLabel='));
  assert.match(sheet,/<Load result=\{live\} retry=\{updated\} sheet>/);
});

test('opened delivery files preserve string whitespace and can close without another read',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function ViewedDelivery('),source.indexOf('function System('));
  assert.match(detail,/typeof text==='string'\?<pre><code>\{text\}<\/code><\/pre>:<Facts value=\{text\}\/>/);
  assert.match(detail,/onClick=\{\(\)=>File\(null\)\}>成果物を閉じる<\/button>/);
  assert.match(detail,/成果物は表示していますが、閲覧記録を確認できませんでした/);
});

test('rename starts in one action, selects the title, and restores its opener on cancel or success',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const list=source.slice(source.indexOf('function List('),source.indexOf('function recordsFor('));
  assert.match(list,/renameInput\.current\?\.select\(\)/);
  assert.match(list,/data-rename-id=\{r\.id\}/);
  assert.match(list,/onKeyDown=\{e=>\{if\(e\.key==='Escape'&&!busy&&!e\.nativeEvent\.isComposing/);
  assert.doesNotMatch(list,/<details><summary>依頼名を変更<\/summary>/);
});

test('system view distinguishes no unsettled work, unknown slots, and unlinked slot holders',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const system=source.slice(source.indexOf('function System('),source.indexOf('function App('));
  assert.match(system,/結果が未確定の外部処理の記録はありません。/);
  assert.match(system,/unlinked\.holdingSlot/);
  assert.match(system,/s\.localSlot\?\.state==='occupied'\?'使用中':'未確認'/);
  assert.match(system,/href="#home">ホームの「AIとの接続」を確認<\/a>/);
  assert.match(system,/blockKind=\{quarantine:'隔離',qualification:'資格',resource:'実行枠',consent:'承認条件',unknown:'未確認'\}/);
  assert.doesNotMatch(system,/<small>\(\{b\.kind\}\)<\/small>/);
});

test('home change history distinguishes recording, first baseline, empty results, and partial coverage',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const home=source.slice(source.indexOf('function Home('),source.indexOf('function Pager('));
  assert.match(home,/基準を記録しています/);
  assert.match(home,/今回の利用を基準として記録しました/);
  assert.match(home,/前回の基準以降、記録された変化はありません/);
  assert.match(home,/d\.coverage==='partial'/);
  assert.match(home,/前回の基準：\{format\(d\.baseline\?\.at\)\}/);
  assert.match(source,/記録結果を確認できませんでした。同じボタンでもう一度確認できます。/);
});

test('carry form preserves an open draft, focuses it, explains limits, and restores its opener on cancel',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/current=>current\?\.dialogId===id\?current:\{dialogId:id,text,agree:false\}/);
  assert.match(detail,/carryInput\.current\?\.focus\(\)/);
  assert.match(detail,/本文は 1000 文字（UTF-16）かつ 2200 バイトまで/);
  assert.match(detail,/onClick=\{closeCarry\}/);
  assert.match(detail,/disabled=\{store\.busy\} onClick=\{closeCarry\}/);
  assert.match(detail,/!carry\.nextId&&!carry\.unknown/);
  assert.match(detail,/carry\.unknown\|\|/);
  assert.match(detail,/carry\.problem&&<p role="status">/);
  assert.match(detail,/carry\.nextId\?'引き継ぎを再開'/);
});

test('consultation creation resumes known dialogs without repeating creation and keeps edited source drafts',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  assert.match(source,/,\[creation,CC\]=useState\(null\)/);
  assert.match(source,/async function completeCreation\(item,scope\)/);
  assert.match(source,/await draftStore\.clearIfCurrent\(item\.from,item\.original\)/);
  assert.match(source,/const resumeCreation=\(\)=>creation\?\.id&&act\(scope=>completeCreation\(creation,scope\)/);
  assert.match(source,/workspace-requests\/\$\{sourceRequest\}\/saved-specification`,'saved-specification'/);
  assert.match(source,/source\.request!==sourceRequest/);
  assert.match(source,/相談の作成結果を確認できません。自動で作り直していません。/);
  assert.match(source,/if\(current\.stage==='seed'\)/);
  assert.match(source,/if\(current\.stage==='source'\)/);
  assert.match(source,/作成済みを確認して新しい作成に戻る/);
  assert.match(source,/作成済みの相談は一覧に残ります/);
});

test('source request references normalize full IDs and suffixes while choices require API-valid dialog IDs',()=>{
  const full='req-abcd1234-5678-4abc-8def-0123456789ab',reference=sourceRequestReference('  REQ-ABCD1234-5678-4ABC-8DEF-0123456789AB  ');
  assert.deepEqual(reference,{value:full,full:true,suffix:'23456789ab'});
  assert.deepEqual(sourceRequestReference(' 23456789AB '),{value:'23456789ab',full:false,suffix:'23456789ab'});
  assert.equal(sourceRequestReference('not-an-id'),null);
  assert.equal(matchesSourceRequest(reference,full),true);assert.equal(matchesSourceRequest(sourceRequestReference('23456789ab'),full),true);
  assert.equal(validSavedSpecificationChoice({dialogId:'fixture-dia-b',revision:1,goal:'invalid'}),false);
  assert.equal(validSavedSpecificationChoice({dialogId:'12345678-1234-4123-8123-123456789abc',revision:1,goal:'valid'}),true);
});

test('source attachment verifies responses and moves focus only after its own successful save',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/checked\(raw,'saved-specification'\)/);
  assert.match(detail,/matchesSourceRequest\(reference,value\.request\)/);
  assert.match(detail,/raw\.choices\.every\(validSavedSpecificationChoice\)/);
  assert.match(detail,/value\.dialogId!==choice\.dialogId\|\|value\.revision!==choice\.revision/);
  assert.match(detail,/setSource\(value,owner,'attached'\)/);
  assert.match(detail,/setSource\(null,owner,'form'\)/);
});

test('specification editing distinguishes stale revisions and preserves an explicit discard path',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/const editOutdated=!!edit&&\(edit\.dialogId!==id\|\|edit\.rev!==rev\?\.rev\)/);
  assert.match(detail,/第\{edit\.rev\}版を編集中に、最新版が第\{rev\?\.rev/);
  assert.match(detail,/最新版へ切替/);
  assert.match(detail,/変更を破棄しますか？/);
  assert.match(detail,/<fieldset disabled=\{store\.busy\}>/);
  assert.match(detail,/仕様を保存しました。最新版を確認してください。/);
});

test('retained examples select by input and keep same-input cases inspectable',()=>{
  const source=fs.readFileSync(new URL('./request-ui/retained-case-editor.jsx',import.meta.url),'utf8');
  assert.match(source,/const previous=examples\.get\(row\.input\)/);
  assert.match(source,/selected:row\.retainInTest===true\|\|previous\.selected/);
  assert.match(source,/この仕様で選んだ例（\{selected\.length\}件）/);
  assert.match(source,/同じ入力の例 \$\{rows\.length\}件/);
  assert.match(source,/retainedRevision==='revise'/);
});

test('specification tab shows retained examples only outside editing when relevant',()=>{
  const source=fs.readFileSync(new URL('./request-ui/app.jsx',import.meta.url),'utf8');
  const detail=source.slice(source.indexOf('function Detail('),source.indexOf('function System('));
  assert.match(detail,/const retainedView=!edit&&rev\?\.proposal/);
  assert.match(detail,/showRetainedView&&<>/);
  assert.match(detail,/RetainedExamplesSummary examples=\{retainedView\}/);
});

test('workspace approval expires by timer and rechecks the deadline before posting approval',()=>{
  const source=fs.readFileSync(new URL('./request-ui/workspace-request.jsx',import.meta.url),'utf8');
  assert.match(source,/state!=='draft'\|\|!validDeadline\(due\)\|\|clock>=due\)return/);
  assert.match(source,/\[plan\?\.due,state,clock\]/);
  assert.match(source,/Number\.isFinite\(new Date\(due\)\.getTime\(\)\)/);
  assert.match(source,/if\(!dueValid\|\|Date\.now\(\)>=plan\.due\)\{N\(Date\.now\(\)\);return;\}/);
  assert.match(source,/confirmHeading\.current\?\.focus\(\)/);
  assert.match(source,/returnToApproval\.current=true;C\(null\)/);
  assert.match(source,/\[confirmOpen\]/);
  assert.match(source,/計画内容または版が更新されたため、最終確認を解除しました/);
});

test('manual release confirmation is invalidated on binding changes and restores safe focus',()=>{
  const source=fs.readFileSync(new URL('./request-ui/workspace-request.jsx',import.meta.url),'utf8');
  assert.match(source,/canManuallyRelease&&releaseConfirm\.request===id&&releaseConfirm\.digest===releaseDigest/);
  assert.match(source,/実行枠の解放対象または確認条件が更新されたため、確認を解除しました/);
  assert.match(source,/releaseHeading\.current\?\.focus\(\)/);
  assert.match(source,/releaseOpener\.current\?\.isConnected\?releaseOpener\.current:releaseStatus\.current/);
  assert.match(source,/<button ref=\{releaseOpener\}/);
  assert.match(source,/if\(withinPanel\|\|focusLost\)/);
  assert.match(source,/停止を再確認しました。最新の状態表示を確認してください。/);
  assert.match(source,/対象はこの依頼に限りません。再送はしません。/);
});

test('cleanup UI explains protected paths before approval and lets held runs read only the current folder state',()=>{
  const source=fs.readFileSync(new URL('./request-ui/project-orchestration.jsx',import.meta.url),'utf8');
  const choices=source.slice(source.indexOf('function CleanupChoices('),source.indexOf('function HeldCleanupPathCheck('));
  const held=source.slice(source.indexOf('function HeldCleanupPathCheck('),source.indexOf('function cleanupFileState('));
  assert.match(choices,/<CleanupPathCheck check=\{options\.pathCheck\}\/>/);
  assert.match(source,/function CleanupPathCheck\(\{check,atRun=false\}\)/);
  assert.match(source,/未追跡の生成キャッシュ \{excluded\} 件を照合から除外しました。ファイルは削除しません/);
  assert.match(choices,/整理対象を再確認/);
  assert.match(source,/整理を依頼しない場合は、新しい依頼で「この依頼で整理状況・Git状態を確認」をオフにしてください/);
  assert.match(held,/check\?\.phase==='before'&&check\?\.status==='legacy'/);
  assert.match(held,/request\('orchestration\/projects\/'\+encodeURIComponent\(projectId\)\+'\/cleanup-options'\)/);
  assert.match(held,/現在のフォルダを確認/);
  assert.match(held,/依頼の再送には、新しい承認が必要です/);
  assert.match(source,/<HeldCleanupPathCheck projectId=\{projectId\} check=\{run\.cleanupPathCheck\}\/>/);
});

test('a run waiting for the owner points to the question, not to a cleanup policy',()=>{
  const source=fs.readFileSync(new URL('./request-ui/project-orchestration.jsx',import.meta.url),'utf8');
  const title=/run\.ownerQuestion\?'[^']*「([^」]+)」[^']*':/.exec(source)?.[1];
  assert.ok(title);assert.ok(source.includes('<h3>'+title+'</h3>'),'the named section exists');
  assert.doesNotMatch(source,/整理方針の判断/);
  const next=fs.readFileSync(new URL('./request-ui/goal-outcome.mjs',import.meta.url),'utf8');
  assert.ok(next.includes("run.ownerQuestion?'「"+title+'」'),'the next step names the same section');
});
