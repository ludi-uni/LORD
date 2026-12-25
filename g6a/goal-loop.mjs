// Bounded, evidence-based progression for an approved goal-mode run.
// This module is intentionally pure: project-orchestration owns DB authority
// and records every model call and filesystem operation.
export const GOAL_MAX_ITERATIONS=8;
export const GOAL_DESCRIPTION_BYTES=800;
export const goalDescriptionGuidance=`各完了条件の description は、JSONを読み取った後の文字列で1件ずつUTF-8の${GOAL_DESCRIPTION_BYTES}バイト以下です。日本語は1文字でも複数バイトになるので、対象・達成条件・制約を残して余裕のある短い説明にしてください。`;
export const GOAL_CALL_OPTIONS=Object.freeze([32,64,128]);
export const GOAL_DEFAULT_MODEL_CALLS=GOAL_CALL_OPTIONS[0];
export const GOAL_MAX_MODEL_CALLS=GOAL_CALL_OPTIONS.at(-1);
export const fileManagementActions=Object.freeze(['move','rename','trash','delete']);
export const goalOperations=Object.freeze(['list','read','mkdir','write','inspect','cleanup-status','purge-trash','clean-cargo','ignore-temp',...fileManagementActions]);
const statuses=new Set(['verified','unmet','unverifiable']);
const unsupported=new Set(['remove','exec','execute','shell','command']);

export class GoalLoopError extends Error {
  constructor(code,message){super(message);this.code=code;}
}

const fail=(code,message)=>{throw new GoalLoopError(code,message);};
const criterionId=id=>typeof id==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(id);
function invalidCriteria(overflows,evidenceIssues){
  const messages=[];
  if(evidenceIssues.length)messages.push(evidenceIssues[0].message);
  if(overflows.length){
    const measurements=overflows.map(({id,bytes:count})=>id+'（'+count+'バイト）');
    messages.push('完了条件の説明がUTF-8の上限'+GOAL_DESCRIPTION_BYTES+'バイトを超えています。'+measurements.join('、'));
  }
  const error=new GoalLoopError('invalid-criteria',messages.join(' '));
  if(overflows.length)error.descriptionOverflows=overflows;
  if(evidenceIssues.length)error.invalidEvidenceIds=evidenceIssues.map(row=>row.id);
  throw error;
}
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value,keys)=>object(value)&&JSON.stringify(Object.keys(value).sort())===JSON.stringify([...keys].sort());
const bytes=value=>Buffer.byteLength(value,'utf8');
const json=text=>{
  if(typeof text!=='string'||!text.trim()||bytes(text)>65536)fail('invalid-json','計画またはレビューの形式を確認できません。');
  const source=text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i,'$1');
  try{return JSON.parse(source);}catch{fail('invalid-json','計画またはレビューをJSONで返してください。');}
};
export function decodePlanEnvelope(text){
  if(typeof text!=='string'||!text.trim()||bytes(text)>65536)fail('invalid-json','計画の形式を確認できません。');
  const source=text.trim();
  let jsonText,notes='';
  if(source.startsWith('```')){
    const opening=/^```(?:json)?[ \t]*\r?\n/i.exec(source);
    if(!opening)fail('invalid-json','計画のJSON開始を確認できません。');
    const close=source.indexOf('\n```',opening[0].length);
    if(close<0)fail('invalid-json','計画のJSON終了を確認できません。');
    const after=close+4,tail=source.slice(after);
    if(tail&&!/^[ \t]*\r?\n/.test(tail))fail('invalid-json','計画のJSON終了を確認できません。');
    jsonText=source.slice(opening[0].length,close).trim();
    notes=source.slice(after).trim();
  }else{
    if(source[0]!=='{')fail('invalid-json','計画はJSONから開始してください。');
    let depth=0,inString=false,escaped=false,end=-1;
    for(let index=0;index<source.length;index++){
      const char=source[index];
      if(inString){
        if(escaped)escaped=false;
        else if(char==='\\\\')escaped=true;
        else if(char==='\"')inString=false;
        continue;
      }
      if(char==='\"'){inString=true;continue;}
      if(char==='{')depth++;
      else if(char==='}'){
        depth--;if(depth===0){end=index+1;break;}
        if(depth<0)break;
      }
    }
    if(end<0||inString||depth!==0)fail('invalid-json','計画のJSON終了を確認できません。');
    const tail=source.slice(end);
    if(tail&&!/^[ \t]*\r?\n/.test(tail))fail('invalid-json','計画JSONの後は改行して補足を記載してください。');
    jsonText=source.slice(0,end);
    notes=tail.trim();
  }
  if(notes&&/(?:^|\r?\n)\s*(?:[\[{]|```)/.test(notes))fail('invalid-json','計画の補足は文章で1つだけ記載してください。');
  let value;try{value=JSON.parse(jsonText);}catch{fail('invalid-json','計画のJSONを確認してください。');}
  return {value,...(notes?{notes}:{})};
}
const normalizedOperations=(value,{empty=false}={})=>{
  if(!Array.isArray(value)||(!empty&&!value.length)||value.length>goalOperations.length||new Set(value).size!==value.length||!value.every(x=>typeof x==='string'))fail('invalid-capabilities','必要な操作を確認してください。');
  for(const operation of value){
    if(unsupported.has(operation))fail('unsupported-capability',`LORDは ${operation} を許可された操作として提供していません。`);
    if(!goalOperations.includes(operation))fail('unsupported-capability',`LORDは ${operation} を提供していません。`);
  }
  return [...value].sort();
};
// Optional plan fields. They are accepted only where the host applies the plan
// policy; registered and owner-fixed plans keep their closed set of fields.
const planNeeds=Object.freeze(['test-execution','database-read','lane-release','external-send']);
const extraFields=Object.freeze(['dependsOn','writes','needs','avoids','formal']);
function planExtras(row){
  const extras={};
  for(const key of extraFields){
    if(!Object.hasOwn(row,key))continue;
    const value=key==='formal'&&typeof row[key]==='string'?[row[key]]:row[key];
    if(!Array.isArray(value)||value.length>32||new Set(value).size!==value.length||
      !value.every(item=>typeof item==='string'&&item.trim()&&bytes(item)<=512)||
      key==='needs'&&!value.every(item=>planNeeds.includes(item)))
      throw Object.assign(new GoalLoopError('invalid-criteria','完了条件 '+row.id+' の '+key+' を確認してください。'+(key==='needs'?'指定できる値は '+planNeeds.join('、')+' です。':'')),{planPolicy:true});
    if(value.length)extras[key]=[...value];
  }
  if(Object.hasOwn(row,'checkOnly')){
    if(typeof row.checkOnly!=='boolean')throw Object.assign(new GoalLoopError('invalid-criteria','完了条件 '+row.id+' の checkOnly は true または false です。'),{planPolicy:true});
    if(row.checkOnly)extras.checkOnly=true;
  }
  return extras;
}
const extendedPlanGuidance=({formal,restricted=[]}={})=>[
  '各条件には必要な時だけ次の項目を追加できます。dependsOn は先に確認が必要な条件ID、writes は変更するファイル、needs は不足している能力（'+planNeeds.join('、')+'）、avoids は「触れない」と述べただけの保護パスです。',
  ...(formal?['条件の順序は、正式な条件の dependsOn だけで決まります。計画で dependsOn を加えたり、正式な条件に対応しない調査・確認だけの条件を作ったりしないでください。必要な調査は、対応する条件の作業に含めます。']:[]),
  (formal?'正式な条件に前提がある場合は、':'先に調査や基準の確定が必要なら、別の条件に分けて dependsOn で結び、')+'前提と後続の全条件に writes（具体的な相対パス）を指定してください。前提の成果物は別のファイルにし、報告だけなら evidence を worker-output にします。変更を伴わない確認には、途中の条件でも writes の代わりに "checkOnly":true を指定してください。'+(formal?'計画が受理されるまでファイルは変更できません。':'後続の成果物を計画の前に変更すると、計画は停止します。')+'前提はレビューの合格後に成立します。',
  '試験の実行・データベースの参照・実行枠の解放・外部送信が達成に必要なら、コードの作成だけに条件を弱めず、needs に書いてください。',
  ...(restricted.length?['依頼にある次のパスは保護されており、どの担当も操作できません: '+restricted.join('、')+'。達成に必要なら ownerDecision で停止してください。']:[]),
  ...(formal?['所有者が登録した正式な条件は変更できません。disposition が target の全件に対応する作業用の条件を W1 などの別IDで作り、正式なIDを "formal":["C1"] のように配列で指定してください。held と excluded は合格対象にしません。',
    '正式な条件: '+JSON.stringify(formal.items)]:[])
];
const readMap=observedReads=>{
  const records=Array.isArray(observedReads)?observedReads:[];
  const map=new Map();
  for(const row of records){
    if(!exact(row,['path','digest'])||typeof row.path!=='string'||!row.path||!/^[a-f0-9]{64}$/i.test(row.digest))fail('invalid-observation','確認済み読み取りの記録を確認してください。');
    map.set(row.path,row.digest.toLowerCase());
  }
  return map;
};
const listMap=observedLists=>{
  const records=Array.isArray(observedLists)?observedLists:[];
  const map=new Map();
  for(const row of records){
    if(!exact(row,['path','digest'])||typeof row.path!=='string'||!/^[a-f0-9]{64}$/i.test(row.digest))fail('invalid-observation','確認済み一覧記録を確認してください。');
    map.set(row.path,row.digest.toLowerCase());
  }
  return map;
};
const evidenceMap=({observedReads=[],observedLists=[],observedCleanup=[],workerOutput}={})=>{
  const files=readMap(observedReads),evidence=new Map();
  const lists=listMap(observedLists);
  for(const [path,digest] of files)evidence.set('read\u0000'+path,{kind:'read',path,digest});
  for(const [path,digest] of lists)evidence.set('list\u0000'+path,{kind:'list',path,digest});
  for(const [path,digest] of listMap(observedCleanup)){
    if(path!=='scope')fail('invalid-observation','整理確認の対象が不正です。');
    evidence.set('cleanup\u0000'+path,{kind:'cleanup',path,digest});
  }
  if(workerOutput!==undefined){
    if(!exact(workerOutput,['role','digest'])||workerOutput.role!=='worker'||!/^[a-f0-9]{64}$/i.test(workerOutput.digest))fail('invalid-observation','実装担当の出力証拠を確認してください。');
    evidence.set('worker-output\u0000worker',{kind:'worker-output',role:'worker',digest:workerOutput.digest.toLowerCase()});
  }
  return evidence;
};

export function goalPlanPrompt({task,grantedOperations,policy}){
  const operations=normalizedOperations(grantedOperations,{empty:true});
  return ['ゴールまで進める計画を作成します。最初にJSONを1件返してください。',
    '通常の形式: {"action":"goal-plan","criteria":[{"id":"c1","description":"確認できる完了条件","evidence":"read","requiredOperations":["read"]}],"capabilities":["list","read"],"ownerDecision":{"needed":false}}',
    '所有者の判断が必要な場合の形式: {"action":"goal-plan","criteria":[],"capabilities":[],"ownerDecision":{"needed":true,"reason":"必要な判断を具体的に記述"}}',
    '完了条件は観測できる事実にし、IDは英数字・_・-で重複させません。evidence はファイル本文なら read、ディレクトリ構成なら list、本文だけの成果なら worker-output です。',
    goalDescriptionGuidance,
    'evidence が read の場合は read、list の場合は list を capabilities とその条件の requiredOperations に含めてください。ファイル変更の達成は read または list で確認し、worker-output は報告本文そのものの確認に限ります。',
    '整理状態・Gitの除外と変更状況は、許可されていれば cleanup-status で実測できます。追加承認された退避記録の完全削除は purge-trash、Cargo生成物は clean-cargo、結果の証拠は cleanup です。ignore-temp が許可済みなら /temp/ の固定規則のみ追記できます。今回の整理で既存の変更を保持する条件には cleanup 証拠を指定し、開始時点とレビュー時点のファイル別照合を使います。件数が一致するだけでは保持を証明できません。過去に取得しなかった観測は遡って証明できません。現在の結果と過去の監査で確認できる条件を分けます。.gitignore の直接読み取り・編集を完了条件にせず、cleanup のGit除外判定を使います。既存の未コミット・未追跡の変更を消して件数をゼロにしてはいけません。調査で確定できない点があっても承認済みの安全な作業を明示してください。',
    '操作はこの依頼で許可済みのものだけです: '+operations.join(', ')+'.',
    ...(policy?extendedPlanGuidance(policy):[]),
    'inspect は整理操作の対象を事前確認する操作です。実装担当に整理操作が許可されている場合だけ計画に指定できます。',
    'move、rename、trash、delete は、この依頼で個別に許可された場合だけ指定できます。delete は完全削除です。exec や shell は指定できません。必要な操作が未許可なら ownerDecision.needed を true にし、reason を設定してください。JSONの後には、実施手順案や未確認点を文章で追記できます。2つ目のJSONやコードブロックは返さないでください。',
    '依頼: '+task].join('\n');
}

// A plan reply can be structurally valid while combining an evidence type with
// operations that can never produce that evidence.  Keep the corrective reply
// bounded and text-only: it has the same frozen permissions and call budget,
// and it cannot dispatch a downstream stage or perform a workspace action.
export const registeredCheckTiming='実装後にLORDが独立検査を実行し、結果と差分をレビュー担当に渡します。計画時は実行結果を求めず、各条件に対応するファイルの read を計画してください。';
export const registeredReviewFields='verified の各行は id、status、evidence と任意の説明 finding のみ。cause は unmet・unverifiable 専用です。所有者判断が不要なら ownerDecision は省略、または {"needed":false} のみで reason は付けません。';

export function goalPlanCorrectionPrompt({task,grantedOperations,error,previousReply,registered,policy}){
  const operations=normalizedOperations(grantedOperations,{empty:true});
  if(!(error instanceof GoalLoopError)||error.code!=='invalid-criteria')fail('invalid-state','計画の訂正理由を確認してください。');
  if(typeof previousReply!=='string'||!previousReply.trim()||bytes(previousReply)>65536)fail('invalid-state','訂正対象の計画を確認してください。');
  let rejectedReply=previousReply.trim();
  if(registered&&error.descriptionOverflows?.length){
    const {value}=decodePlanEnvelope(previousReply);
    const approved=new Map(registered.checks.map(row=>[row.id,row.description]));
    for(const row of value.criteria)row.description=approved.get(row.id)??'未登録の条件';
    rejectedReply=JSON.stringify(value);
  }
  return ['先ほどのゴール計画は実装を始める前に検証で差し戻されました。',
    '訂正対象: '+error.message,
    ...(registered?[registeredCheckTiming,'シェル・ファイル操作は禁止です。承認済みの全条件を同じIDと説明で記載し、各条件は read で確認します。',
      JSON.stringify({paths:registered.paths,checks:registered.checks})]:[]),
    'この訂正ではファイル操作や外部ツールを使わず、次の許可済み操作の範囲で計画JSONだけを1件返してください: '+operations.join(', ')+'.',
    '元の到達目標、各条件のID・達成内容・独立確認の要件を保持し、条件を削除したり実装報告だけに置き換えたりしないでください。条件ごとに、evidence と requiredOperations が両立するよう訂正してください。worker-output は実装担当の本文だけを根拠にする条件に使えます。ファイル操作の結果を独立レビューで確認する条件は read、list、または cleanup を使ってください。',
    ...(policy?.formal?['ただし、正式な条件に対応せず needs もない条件と、計画独自の dependsOn は外して構いません。その場合も capabilities は変えないでください。']:[]),
    goalDescriptionGuidance,
    ...(error.descriptionOverflows?.length?[
      error.planPolicy&&policy?.formal?'超過した説明を短くし、指摘された構成も同時に直してください。所有者判断と正式な条件は維持し、訂正後の計画全体を返してください。':
        '超過に該当する説明だけを短くし、条件ID・証拠の種類・必要な操作・操作範囲・所有者判断を維持してください。訂正後の計画全体を返してください。',
      ...(error.invalidEvidenceIds?.length?['証拠の矛盾もある条件だけは証拠と必要操作も訂正してください。対象ID　'+error.invalidEvidenceIds.join('、')]:[])
    ]:[]),
    '形式: {"action":"goal-plan","criteria":[{"id":"c1","description":"確認できる完了条件","evidence":"read","requiredOperations":["read"]}],"capabilities":["read"],"ownerDecision":{"needed":false}}',
    ...(policy?extendedPlanGuidance(policy):[]),
    '元の依頼: '+task,
    '差し戻した計画: '+rejectedReply].join('\n');
}

export function parseGoalPlan(text,{grantedOperations,policy}={}){
  return validatePlanEnvelope(decodePlanEnvelope(text),grantedOperations,!!policy);
}

function validatePlanEnvelope(envelope,grantedOperations,extended=false){
  const {value}=envelope,granted=normalizedOperations(grantedOperations,{empty:true});
  if(!object(value)||value.action!=='goal-plan'||!Array.isArray(value.criteria)||!Array.isArray(value.capabilities)||!object(value.ownerDecision))fail('invalid-plan','ゴール計画の項目を確認してください。');
  const owner=value.ownerDecision;
  const ownerStop=owner.needed===true;
  const falseDecision=owner.needed===false&&(exact(owner,['needed'])||exact(owner,['needed','reason'])&&(owner.reason===null||typeof owner.reason==='string'&&!owner.reason.trim()));
  // A stop-only plan can contain the owner's full decision context. The enclosing
  // reply is already capped, so do not discard a valid reason merely for being
  // longer than the shorter per-criterion cause limit.
  const trueDecision=ownerStop&&exact(owner,['needed','reason'])&&typeof owner.reason==='string'&&owner.reason.trim();
  if(!trueDecision&&!falseDecision)fail('invalid-owner-decision','計画の返答を受け取りましたが、所有者の判断が必要かを読み取れず、実装前に停止しました。「計画の返答」で内容を確認できます。');
  const capabilities=normalizedOperations(value.capabilities,{empty:true});
  if(capabilities.some(x=>!granted.includes(x)))fail('unsupported-capability','計画が承認済みの操作範囲を超えています。');
  if((ownerStop&&value.criteria.length>12)||(!ownerStop&&(value.criteria.length<1||value.criteria.length>12)))fail('invalid-criteria','完了条件を確認してください。');
  const ids=new Set(),overflows=[],evidenceIssues=[];
  const criteria=value.criteria.map(source=>{
    const row=extended&&object(source)?Object.fromEntries(Object.entries(source).filter(([key])=>key!=='checkOnly'&&!extraFields.includes(key))):source;
    if(!exact(row,['id','description','evidence','requiredOperations'])||!criterionId(row.id)||ids.has(row.id)||
      typeof row.description!=='string'||!row.description.trim()||!['list','read','worker-output','cleanup'].includes(row.evidence))
      fail('invalid-criteria','完了条件のIDと説明を確認してください。');
    ids.add(row.id);
    // Measure the decoded value, including whitespace, before normalization.
    const count=bytes(row.description);
    if(count>GOAL_DESCRIPTION_BYTES)overflows.push({id:row.id,bytes:count,limit:GOAL_DESCRIPTION_BYTES});
    const requiredOperations=normalizedOperations(row.requiredOperations,{empty:true});
    if(requiredOperations.some(x=>!capabilities.includes(x)))fail('unsupported-capability','完了条件が計画の操作範囲を超えています。');
    const issue=message=>evidenceIssues.push({id:row.id,message:'完了条件 '+row.id+'：'+message});
    // Only infer evidence operations already allowed by the frozen plan.
    if(row.evidence==='read'&&!requiredOperations.includes('read')){
      if(capabilities.includes('read'))requiredOperations.push('read');
      else issue('ファイルでの検証を指定しましたが、計画の操作一覧に読み取りがありません。');
    }
    if(row.evidence==='cleanup'&&!requiredOperations.includes('cleanup-status')){
      if(capabilities.includes('cleanup-status'))requiredOperations.push('cleanup-status');
      else issue('整理対象の確認には cleanup-status の許可が必要です。');
    }
    if(row.evidence==='list'&&!requiredOperations.includes('list'))issue('一覧確認の完了条件には list が必要です。');
    if(row.evidence==='worker-output'&&requiredOperations.some(op=>!['read','list','inspect'].includes(op)))
      issue('ファイル操作の達成はレビュー担当が対象ファイルまたは対象フォルダの一覧で確認してください。');
    return {id:row.id,description:row.description.trim(),evidence:row.evidence,requiredOperations:requiredOperations.sort(),...(extended?planExtras(source):{})};
  });
  if(overflows.length||evidenceIssues.length)try{invalidCriteria(overflows,evidenceIssues);}catch(error){
    if(extended&&!evidenceIssues.length&&!ownerStop)error.lengthPlan={criteria,capabilities,ownerDecision:{needed:false}};
    throw error;
  }
  return {criteria,capabilities,ownerDecision:ownerStop?{needed:true,reason:owner.reason.trim()}:{needed:false},...(envelope.notes?{notes:envelope.notes}:{})};
}

const sameMembers=(a,b)=>a.length===b.length&&new Set(b).size===b.length&&a.every(x=>b.includes(x));
export function parseGoalPlanCorrection(text,{grantedOperations,previousReply,error,registered,policy}={}){
  if(!(error instanceof GoalLoopError)||error.code!=='invalid-criteria'||typeof previousReply!=='string')
    fail('invalid-state','計画の訂正理由を確認してください。');
  const previous=decodePlanEnvelope(previousReply).value,corrected=decodePlanEnvelope(text);
  const current=corrected.value;
  // Check identity before another length error can become a new correction.
  // A malformed description must never erase an existing owner stop.
  const owner=previous?.ownerDecision;
  if(owner?.needed===true&&(current?.ownerDecision?.needed!==true||
    typeof current.ownerDecision.reason!=='string'||current.ownerDecision.reason.trim()!==owner.reason.trim()))
    fail('invalid-owner-decision','訂正で所有者判断を削除または弱めることはできません。');
  // With formal criteria the host ignores planner-made gates, so a correction may
  // drop them. A row that reports a missing ability must stay.
  const removable=row=>!!policy?.formal&&![].concat(row?.formal??[]).length&&![].concat(row?.needs??[]).length;
  if(Array.isArray(previous?.criteria)&&Array.isArray(current?.criteria)){
    const listed=new Set(current.criteria.map(row=>row?.id));
    const ids=previous.criteria.filter(row=>!removable(row)||listed.has(row?.id)).map(row=>row?.id);
    // The host rechecks coverage of the owner's formal criteria, so renaming or
    // splitting work rows cannot weaken them.
    if(!(error.planPolicy&&policy?.formal)&&ids.length&&ids.length<=12&&ids.every(criterionId)&&new Set(ids).size===ids.length&&
      !sameMembers(ids,current.criteria.map(row=>row?.id)))
      fail('invalid-criteria','訂正で既存の完了条件IDを削除または変更できません。');
  }
  const parsed=validatePlanEnvelope(corrected,grantedOperations,!!policy);
  // Rows a correction drops stay visible, and the host still checks them.
  const dropped=(Array.isArray(previous?.criteria)?previous.criteria:[]).filter(row=>criterionId(row?.id)&&typeof row.description==='string'&&
    removable(row)&&!parsed.criteria.some(item=>item.id===row.id)).map(({id,description})=>({id,description:description.trim()}));
  if(dropped.length)parsed.dropped=dropped;
  // A correction never drops a declared need. Prerequisites may change only when
  // the host refused the plan's structure and will check the new order itself.
  if(policy&&Array.isArray(previous?.criteria)&&!parsed.ownerDecision.needed){
    const needs=new Set(parsed.criteria.flatMap(row=>row.needs??[]));
    for(const prior of previous.criteria){
      const row=parsed.criteria.find(item=>item.id===prior?.id),listed=key=>Array.isArray(prior?.[key])?prior[key]:[];
      if(listed('needs').some(need=>planNeeds.includes(need)&&!(row?row.needs?.includes(need):needs.has(need)))||
        !policy.formal&&listed('dependsOn').some(id=>!row?.dependsOn?.includes(id)&&
          !(error.planOrder&&(!error.planEdges||error.planEdges.some(([from,to])=>from===prior.id&&to===id)))))
        fail('invalid-criteria','訂正で完了条件 '+prior.id+' の前提や不足している能力を削除できません。');
    }
  }
  if(!error.descriptionOverflows?.length)return parsed;
  if(error.planPolicy&&policy?.formal){
    // Rows may be renamed here. Keep each shortened original with the row that
    // still serves the same formal criterion; refuse if none does.
    for(const {id} of error.descriptionOverflows){
      const prior=previous.criteria.find(row=>row.id===id);
      const linked=parsed.criteria.filter(row=>row.formal?.some(key=>[].concat(prior.formal??[]).includes(key)));
      const rows=linked.length?linked:parsed.criteria.filter(row=>row.id===id);
      if(!rows.length&&removable(prior))continue;
      if(!rows.length)fail('invalid-criteria','訂正で完了条件 '+id+' の内容を引き継ぐ条件がありません。');
      for(const row of rows)row.originalRequirement=[row.originalRequirement,prior.description].filter(Boolean).join('\n');
    }
    return parsed;
  }
  const affected=new Set(error.descriptionOverflows.map(row=>row.id));
  const repairEvidence=new Set(error.invalidEvidenceIds??[]);
  const old=new Map(previous.criteria.map(row=>[row.id,row]));
  if(!sameMembers(previous.capabilities,current.capabilities)||owner.needed!==current.ownerDecision.needed)
    fail('invalid-criteria','説明訂正では操作範囲または所有者判断を変更できません。');
  for(const row of current.criteria){
    const prior=old.get(row.id);
    if(!repairEvidence.has(row.id)&&(prior.evidence!==row.evidence||!sameMembers(prior.requiredOperations,row.requiredOperations)))
      fail('invalid-criteria','説明訂正で完了条件 '+row.id+' の証拠や必要な操作を変更できません。');
    if(!registered&&!affected.has(row.id)&&prior.description!==row.description)
      fail('invalid-criteria','上限以内の完了条件 '+row.id+' の説明は変更できません。');
  }
  if(registered){
    const approved=new Map(registered.checks.map(row=>[row.id,row.description]));
    if(approved.size!==current.criteria.length||current.criteria.some(row=>approved.get(row.id)!==row.description))
      fail('invalid-criteria','登録済みの完了条件は承認済みのIDと説明をそのまま使用してください。');
  }else{
    // Summaries are not substitutes for the original acceptance requirements.
    // Only the host may add this field after validating the corrected reply.
    for(const row of parsed.criteria)if(affected.has(row.id))row.originalRequirement=old.get(row.id).description;
  }
  return parsed;
}

function reviewCriteria(criteria){
  const rows=criteria.map(({id,description,evidence,originalRequirement})=>({id,description,evidence,originalRequirement}));
  const binding=rows.some(row=>row.originalRequirement)?
    'originalRequirement がある条件では、短縮した説明だけで判定せず、原文の要件をすべて確認してください。\n':'';
  return binding+'完了条件: '+JSON.stringify(rows);
}

export function goalReviewPrompt({criteria,observedReads=[],observedLists=[],observedCleanup=[],workerOutput}={}){
  if(!Array.isArray(criteria)||!criteria.length)fail('invalid-criteria','完了条件を確認してください。');
  const observations=[...evidenceMap({observedReads,observedLists,observedCleanup,workerOutput}).values()];
  return ['独立レビューです。最終結果は指定JSONです。',
    '形式: {"action":"goal-review","criteria":[{"id":"c1","status":"verified","evidence":[{"kind":"read","path":"README.md","observed":true}]}]}',
    '整理状態の証拠は、その周回で cleanup-status を実行し、{"kind":"cleanup","path":"scope","observed":true} で指定します。承認が必要な新しい判断があれば "ownerDecision":{"needed":true,"reason":"理由"} を最上位に明記してください。',
    '各完了条件を一度ずつ verified、unmet、unverifiable のいずれかで判定します。',
    '達成には計画で指定された種類の証拠が必要です。同じ周回で確認した別の種類の証拠も、判定を補足するために併記できます。',
    'verified には、今回LORDが取得した対応する証拠を最低1件添えます。unmet と unverifiable には原因を cause で短く記します。未達・確認不能では evidence を省略できます。各条件には、判定を補足する説明を finding に4000バイト以内で加えられます。finding は証拠の代わりにはなりません。ファイル・本文のどちらの証拠にも、説明用の短い quote を添えられます。quote は判定の根拠には使いません。ハッシュの転記を避ける場合は、観測記録にある path または role と `"observed":true` だけを証拠に指定できます。LORDが同じ周回の記録からハッシュを選びます。digest と observed は併記できません。ファイル操作後も、最後は goal-review のJSONを1件そのまま返してください。文字列に変換したり done に包んだりする必要はありません。',
    'read 条件では、その周回で対象ファイルをLORDのreadで最後まで読み、実際に条件を満たすことを確かめてください。list 条件では、全ページ確認済みとして記録された一覧だけを使えます。本文の条件には今回のworker-outputを引用します。ダイジェストだけで意味上の達成を判断しないでください。',
    reviewCriteria(criteria),
    '今回の観測記録: '+JSON.stringify(observations)].join('\n');
}

// A reviewer correction can only use the same frozen criteria and the
// observations it records through the normal read-only workspace interface.
// Project-orchestration limits this to one corrective reviewer phase.
export function goalReviewCorrectionPrompt({criteria,error,previousReply,observations=[],registered}={}){
  if(!Array.isArray(criteria)||!criteria.length)fail('invalid-state','訂正対象の完了条件を確認してください。');
  if(!(error instanceof GoalLoopError)||!['invalid-json','invalid-review','missing-evidence','missing-cause','invalid-evidence'].includes(error.code))fail('invalid-state','レビューの訂正理由を確認してください。');
  if(typeof previousReply!=='string'||!previousReply.trim()||bytes(previousReply)>65536)fail('invalid-state','訂正対象のレビューを確認してください。');
  return ['先ほどの独立レビューは保存済みの観測記録との照合で差し戻されました。',
    '訂正対象: '+error.message,
    ...(registered?[registeredReviewFields]:[]),
    registered?'この訂正は独立レビューだけです。シェル・一覧・書き込みは禁止です。必要ならLORD経由で次のファイルだけを読み取れます。'+JSON.stringify(registered.paths):
      'この訂正は独立レビューだけです。前工程やファイル変更を再実行せず、必要ならLORD経由で読み取り・一覧・整理状況の確認だけを行ってください。',
    '完了条件のID、達成内容、判定を変えず、各 verified に対応する今回の観測記録を evidence として指定してください。記録が足りない条件は unmet または unverifiable とし、cause を記載してください。',
    '形式: '+JSON.stringify({action:'goal-review',criteria:[{id:registered?criteria[0].id:'c1',status:'verified',evidence:[{kind:'read',path:registered?.paths[0]??'README.md',observed:true}]}]}),
    reviewCriteria(criteria),
    'すでにLORDが記録した証拠: '+JSON.stringify(observations),
    '差し戻したレビュー: '+previousReply.trim()].join('\n');
}

export function parseGoalReview(text,{criteria,observedReads=[],observedLists=[],observedCleanup=[],workerOutput,reviewContinuity}={}){
  if(!Array.isArray(criteria)||!criteria.length||criteria.some(row=>!object(row)||typeof row.id!=='string'))fail('invalid-criteria','完了条件を確認してください。');
  const value=json(text),observed=evidenceMap({observedReads,observedLists,observedCleanup,workerOutput}),byId=new Map(criteria.map(row=>[row.id,row]));
  if(!object(value)||!Object.keys(value).every(key=>['action','criteria','ownerDecision'].includes(key))||value.action!=='goal-review'||!Array.isArray(value.criteria)||!value.criteria.length||value.criteria.length!==byId.size)fail('invalid-review','レビューの判定数を確認してください。');
  const seen=new Set(),result=[];
  for(const row of value.criteria){
    if(!object(row)||typeof row.id!=='string'||!byId.has(row.id))fail('invalid-review','レビューに計画と一致しない条件IDがあります。');
    if(seen.has(row.id))fail('invalid-review','同じ完了条件の判定が重複しています。');
    if(!statuses.has(row.status))fail('invalid-review','レビューの判定は「達成・未達・確認不能」のいずれかで返してください。');
    seen.add(row.id);
    const evidence=row.evidence===undefined?[]:row.evidence;
    if(!Array.isArray(evidence)||evidence.length>12)fail('invalid-review','レビュー証拠を確認してください。');
    const finding=row.finding;
    if(finding!==undefined&&(typeof finding!=='string'||!finding.trim()||bytes(finding)>4000))fail('invalid-review',`条件 ${row.id} の説明欄を確認してください。`);
    if(row.status==='verified'){
      const keys=Object.keys(row).sort().join(',');
      if(!evidence.length)fail('missing-evidence','達成には読み取り証拠が必要です。');
      if(!['evidence,id,status','evidence,finding,id,status'].includes(keys))
        fail('invalid-review',`条件 ${row.id} の verified に指定できるのは id、status、evidence と任意の説明 finding だけです。`);
    }else{
      // Only the registered repair session can validate source references. All
      // other reviews retain the original, closed set of response fields.
      const keys=Object.keys(row).filter(k=>!(k==='basis'&&row.status==='unmet'&&reviewContinuity?.assess)).sort().join(',');
      if(!['cause,evidence,id,status','cause,id,status','cause,evidence,finding,id,status','cause,finding,id,status'].includes(keys)||typeof row.cause!=='string'||!row.cause.trim()||bytes(row.cause)>600)fail('missing-cause','未達または確認不能の原因を記録してください。');
    }
    const checkedEvidence=evidence.map(item=>{
      if(!object(item)||!['list','read','worker-output','cleanup'].includes(item.kind))fail('invalid-evidence',`条件 ${row.id} に未対応の種類の証拠があります。`);
      const identityKey=item.kind!=='worker-output'?'path':'role';
      const implicitReference=!Object.hasOwn(item,'digest')&&!Object.hasOwn(item,'observed');
      const observedReference=implicitReference||item.observed===true;
      const keys=['kind',identityKey];
      if(!implicitReference)keys.push(observedReference?'observed':'digest');
      if(Object.hasOwn(item,'quote')){
        keys.push('quote');
        if(typeof item.quote!=='string'||!item.quote.trim()||bytes(item.quote)>4000)fail('invalid-evidence',`条件 ${row.id} の補足引用の形式を確認してください。`);
      }
      if(!exact(item,keys)||typeof item[identityKey]!=='string'||(!observedReference&&typeof item.digest!=='string'))fail('invalid-evidence',`条件 ${row.id} の証拠の項目が正しくありません。`);
      const key=item.kind!=='worker-output'?item.kind+'\u0000'+item.path:'worker-output\u0000'+item.role;
      const actual=observed.get(key);
      if(!actual)fail('invalid-evidence',`条件 ${row.id}：指定された証拠に対応する、この周回の観測記録がありません。`);
      if(!observedReference&&actual.digest!==item.digest.toLowerCase()){
        const target=item.kind==='worker-output'?'実装担当の返答':actual.path||'プロジェクト直下';
        fail('invalid-evidence',`条件 ${row.id}：「${target}」の証拠の照合値が今回の観測記録と一致しません。`);
      }
      return actual;
    });
    if(row.status==='verified'&&!checkedEvidence.some(item=>item.kind===byId.get(row.id).evidence)){
      fail('invalid-evidence',`条件 ${row.id} の達成には計画で指定した種類の証拠が必要です。`);
    }
    const assessed=row.status==='unmet'&&reviewContinuity?.assess?reviewContinuity.assess(row):null;
    result.push({id:row.id,status:row.status,evidence:checkedEvidence,...(row.status==='verified'?{}:{cause:row.cause.trim()}),
      ...(finding===undefined?{}:{finding:finding.trim()}),...assessed});
  }
  if(value.ownerDecision!==undefined){
    const owner=value.ownerDecision;
    if(!object(owner)||typeof owner.needed!=='boolean'||owner.needed&&(!exact(owner,['needed','reason'])||typeof owner.reason!=='string'||!owner.reason.trim())||!owner.needed&&!exact(owner,['needed']))fail('invalid-review','ownerDecision の reason は needed が true の場合だけ必須です。false の場合は needed のみを指定してください。');
    if(owner.needed)return {criteria:reviewContinuity?.reconcile?.(result)??result,ownerDecision:{needed:true,reason:owner.reason.trim()}};
  }
  return {criteria:reviewContinuity?.reconcile?.(result)??result};
}

export function nextGoalDecision({review,previousReview,iteration,stalledCauses=[],continueUnmet=false,maxIterations=GOAL_MAX_ITERATIONS,modelCalls=0,maxModelCalls=GOAL_DEFAULT_MODEL_CALLS,gates}={}){
  if(!review||!Array.isArray(review.criteria)||!review.criteria.length||previousReview!==undefined&&(!previousReview||!Array.isArray(previousReview.criteria))||!Number.isInteger(iteration)||iteration<1||!Array.isArray(stalledCauses)||!Number.isInteger(modelCalls)||!Number.isInteger(maxIterations)||!Number.isInteger(maxModelCalls))fail('invalid-state','反復状態を確認してください。');
  if(review.ownerDecision?.needed===true)return {state:'held',reason:review.ownerDecision.reason,stalledCauses};
  if(review.criteria.every(row=>row.status==='verified'))return {state:'completed',reason:'all-verified',stalledCauses:[]};
  if(modelCalls>=maxModelCalls)return {state:'held',reason:'call-limit',stalledCauses};
  const causes=review.criteria.filter(row=>row.status!=='verified').map(row=>row.cause);
  // Other work waits for a gate. One that could not be confirmed gets another
  // round before the owner is asked. The caller removes gates already retried.
  const unclear=review.criteria.filter(row=>row.status==='unverifiable');
  const recheck=unclear.length>0&&unclear.every(row=>gates?.has(row.id));
  if(unclear.length&&!recheck&&(!continueUnmet||!review.criteria.some(row=>row.status==='unmet')))return {state:'held',reason:'owner-decision-needed',stalledCauses:causes};
  // Store one deterministic signature per review. A run stops only after the
  // exact outstanding cause set recurs three times in a row.
  const signature=review.criteria.filter(row=>continueUnmet?row.status==='unmet':row.status!=='verified').map(row=>row.id+'\u001e'+row.cause).sort().join('\u001f');
  const wasProgress=previousReview?.criteria?.some(previous=>previous.status!=='verified'&&review.criteria.find(current=>current.id===previous.id)?.status==='verified')===true;
  const next=[...(wasProgress?[]:stalledCauses),signature].slice(-3);
  if(next.length===3&&next.every(cause=>cause===signature))return {state:'held',reason:'same-cause-three-times',stalledCauses:next};
  if(iteration>=maxIterations)return {state:'held',reason:'iteration-limit',stalledCauses:next};
  if(maxModelCalls-modelCalls<3)return {state:'held',reason:'次の実装指示・実装・レビューに必要な3回分の呼び出し枠が残っていないため、判定を保存して停止しました。',stalledCauses:next};
  return {state:'continue',reason:'criteria-unmet',stalledCauses:next};
}
