// Plain choices over the existing stage permissions. They only fill in the same
// fields the detailed form edits; the server still checks and freezes them.
const list=value=>Array.isArray(value)?value:[];
const names={planner:'計画',instructor:'実装指示',worker:'実装',reviewer:'レビュー'};
const actionNames={move:'移動',rename:'改名',trash:'削除（復元可）'};

export const accessPresets=[
  ['read','調べるだけ','ファイルを読みます。作成・変更はしません。'],
  ['edit','ファイルを作成・変更する','実装担当だけが書き込みます。移動・削除はしません。'],
  ['custom','細かく設定する','担当ごとの権限と、移動・削除の許可を選びます。']
];

export function presetAccess(preset,stageRoles){
  return {access:preset==='edit'?'edit':'read',stageFileActions:{planner:[],worker:[]},
    stageAccess:Object.fromEntries(stageRoles.map(role=>[role,preset==='edit'&&role==='worker'?'edit':'read']))};
}

export function currentPreset({stageAccess,stageFileActions},stageRoles){
  if(Object.values(stageFileActions??{}).some(actions=>list(actions).length))return 'custom';
  return ['read','edit'].find(preset=>{
    const wanted=presetAccess(preset,stageRoles).stageAccess;
    return stageRoles.every(role=>stageAccess?.[role]===wanted[role]);
  })??'custom';
}

export function requestSummary({trusted,stageAccess,stageFileActions,goalMode,maxCalls,strict,recipients=[],closed=false,cleanup}){
  const rows=[],writers=Object.keys(names).filter(role=>stageAccess?.[role]==='edit');
  const readers=Object.keys(names).filter(role=>stageAccess?.[role]==='read');
  if(!trusted||!writers.length&&!readers.length)rows.push({text:'フォルダは渡しません。'});
  else if(!writers.length)rows.push({text:'フォルダを読みます。ファイルは変更しません。'});
  else rows.push({text:writers.map(role=>names[role]).join('・')+'担当がファイルを作成・変更できます。'});
  const shared=trusted&&(writers.length||readers.length)?'依頼文と、読んだファイルの内容':'依頼文',to=[...new Set(recipients)];
  rows.push({text:shared+'を、外部のAIに送信します'+(to.length?'（'+to.join('、')+'）':'')+'。',...(closed?{tone:'warn'}:{})});
  if(closed)rows.push({text:'このプロジェクトは非公開です。非公開の内容が送信先に渡ります。',tone:'warn'});
  const actions=role=>list(stageFileActions?.[role]).filter(action=>actionNames[action]).map(action=>actionNames[action]);
  const organizing=[...new Set([...actions('planner'),...actions('worker')])];
  if(organizing.length)rows.push({text:'ファイルの'+organizing.join('・')+'もできます。',tone:'warn'});
  const erasing=['planner','worker'].filter(role=>list(stageFileActions?.[role]).includes('delete'));
  if(erasing.length)rows.push({text:erasing.map(role=>names[role]).join('・')+'担当が、元に戻せない完全削除もできます。',tone:'danger'});
  const chosen=list(cleanup?.receipts).length+list(cleanup?.cargoTargets).length;
  if(chosen)rows.push({text:'選んだ整理対象'+chosen+'件を、元に戻せない形で削除します。',tone:'danger'});
  if(cleanup?.ignoreTemp)rows.push({text:'.gitignore に /temp/ を追記します。'});
  if(goalMode&&maxCalls)rows.push({text:'AIを最大'+maxCalls+'回呼び出します。'});
  rows.push({text:strict?'契約の利用枠だけを使います。追加料金は許可しません。':'契約によっては追加料金が発生します。'});
  return rows;
}

// What the frozen draft really grants, read back from its stages.
export function approvalSummary(run){
  const operations=stage=>list(stage?.permission?.operations).join('、');
  const stages=list(run?.stages).filter(stage=>!stage.iteration);
  if(!stages.length||stages.some(stage=>!stage.permission))return [{text:'以前の形式の依頼のため、許可の内容を要約できません。下の詳細を確認してください。',tone:'warn'}];
  const stageAccess=Object.fromEntries(stages.map(stage=>[stage.role,/作成・編集|更新/.test(operations(stage))?'edit':/読み取り/.test(operations(stage))?'read':'none']));
  return requestSummary({trusted:!!run?.folder,stageAccess,stageFileActions:run?.stageFileActions,goalMode:run?.goalMode,
    maxCalls:run?.goalLimits?.maxCalls,strict:run?.spending?.mode==='included-only',
    recipients:stages.map(stage=>stage.label??stage.destination).filter(Boolean),closed:run?.classification==='closed',cleanup:run?.cleanupSelection});
}

// The state each file ends in, not every step on the way there.
export function changedFiles(operations){
  const files=new Map(),before=new Map(),touched=new Set(['created','updated','directory-created']);
  for(const op of list(operations)){
    if(typeof op.path!=='string')continue;
    const carried=[...files].filter(([path])=>path===op.path||path.startsWith(op.path+'/'));
    if(op.action==='moved'||op.action==='renamed'){
      for(const [path,action] of carried){files.delete(path);files.set(op.to+path.slice(op.path.length),action);}
      if(!files.has(op.to))files.set(op.to,op.action);
    }else if(op.action==='trashed'||op.action==='deleted'){
      // Keep what was there: a restore brings the changed files back.
      if(op.action==='trashed')before.set(op.path,carried);
      for(const [path] of carried)files.delete(path);
      files.set(op.path,op.action);
    }else if(op.action==='restored'){
      files.delete(op.path);
      for(const [path,action] of before.get(op.path)??[])files.set(path,action);
    }
    else if(op.action==='purged-trash')files.set(op.path,'deleted');
    else if(op.action==='cleaned-cargo')files.set(op.path,'cleaned');
    else if(op.action==='temp-ignore-confirmed'&&!op.unchanged)files.set(op.path,'updated');
    else if(touched.has(op.action))files.set(op.path,op.action==='updated'&&files.get(op.path)==='created'?'created':op.action);
  }
  return [...files].map(([path,action])=>({path,action}));
}

export function runOverview(run){
  const progress=run?.goalProgress,formal=list(progress?.formal?.items),criteria=list(progress?.criteria);
  const causes=new Map(criteria.map(row=>[row.id,row]));
  const rows=formal.length?formal.map(item=>{
    if(item.disposition!=='target')return {id:item.id,text:item.description,mark:item.disposition==='held'?'held':'excluded'};
    const work=list(item.criteria).map(id=>causes.get(id)).filter(Boolean);
    const problem=work.find(row=>row.status==='unmet')??work.find(row=>row.status==='unverifiable');
    return {id:item.id,text:item.description,mark:item.verified?'verified':problem?.status??'pending',...(problem?.cause?{cause:problem.cause}:{})};
  }):criteria.map(row=>({id:row.id,text:row.description,mark:row.status??'pending',...(row.cause?{cause:row.cause}:{})}));
  const targets=rows.filter(row=>!['held','excluded'].includes(row.mark)),passed=targets.filter(row=>row.mark==='verified').length;
  const held=rows.filter(row=>row.mark==='held').length;
  return {rows,passed,total:targets.length,held,files:changedFiles(run?.fileOperations),
    headline:!targets.length?'':passed===targets.length?'今回の条件はすべて合格しました'+(held?'（保留 '+held+'件）':''):
      '合格 '+passed+' / '+targets.length+'件'+(held?'（ほかに保留 '+held+'件）':'')};
}
