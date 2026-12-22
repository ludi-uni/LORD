import {codexFailure} from './codex-failure.mjs';
// Normal project execution uses attempts.proof. This is not a second ledger.
const token=n=>Number.isSafeInteger(n)&&n>=0?n:null;
const money=n=>Number.isFinite(n)&&n>=0?n:null;
const safeModel=m=>typeof m==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,119}$/.test(m)?m:null;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

export const spendingReasons={
  'funding-unknown':'利用枠だけで実行できることを確認できません。追加課金やクレジット消費を避けるため送信を保留しました。',
  'eligibility-unknown':'この接続先の利用資格を確認できないため、送信を保留しました。',
  'quota-unknown':'利用枠の残りを確認できないため、送信を保留しました。',
  'quota-exhausted':'利用枠の上限に達したため、送信を保留しました。',
  'funding-expired':'送信待ちの間に利用枠の確認期限が切れました。送信を保留しました。'
};

// Probes receive no request text, filesystem location, account identifiers or prior results.
export async function fundingStatus(adapter,model,signal){
  if(typeof adapter?.checkFunding!=='function')return 'funding-unknown';
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(20000)]);
  let abort;
  try{
    bounded.throwIfAborted();
    const info=await Promise.race([
      new Promise((_,reject)=>{abort=()=>reject(Error('stop'));bounded.addEventListener('abort',abort,{once:true});}),
      adapter.checkFunding({mode:'included-only',model,signal:bounded})
    ]);
    if(!info)return 'funding-unknown';
    if(info.eligible!==true)return 'eligibility-unknown';
    if(info.additionalSpend!==false||info.credits!==false)return 'funding-unknown';
    if(info.state==='exhausted')return 'quota-exhausted';
    if(info.state!=='available')return 'quota-unknown';
    return 'available';
  }catch{return 'funding-unknown';}
  finally{if(abort)bounded.removeEventListener('abort',abort);}
}

export function providerUsage(detail){
  return {
    reportedModel:safeModel(detail?.reportedModel??detail?.model),
    inputTokens:token(detail?.inputTokens),outputTokens:token(detail?.outputTokens),
    cachedInputTokens:token(detail?.cachedInputTokens),
    estimatedUSD:money(detail?.estimatedUSD)
  };
}

// Only expose why the approval no longer matches, never new private paths or account settings.
export function routeDrift(spec,project,connections,classes){
  const changes=new Set();
  if(!project)return ['プロジェクト'];
  if(project.classification!==spec.classification)changes.add('公開区分');
  if(!same(project.allowed,spec.projectSnapshot.allowed))changes.add('許可する接続先');
  if(project.normalPermissionId!==spec.normalPermissionId||
    (project.permissionGeneration??0)!==spec.projectSnapshot.permissionGeneration)changes.add('実行許可の版');
  if(spec.folder&&!same(project.folder,spec.folder))changes.add('対象フォルダ・信頼設定');
  const names={planner:'計画',instructor:'実装指示',worker:'実装',reviewer:'レビュー'};
  for(const route of spec.routes){
    const id=project.roles[route.role],current=connections.get(id);
    const label=names[route.role]+'の';
    if(id!==route.connection||!current||current.destination!==route.destination||current.kind!==route.kind)
      changes.add(label+'送信先');
    if(id&&!classes(id).includes(spec.classification))changes.add(label+'公開区分の許可');
    const selected=project.roleModels?.[route.role]??current?.defaultModel??null;
    if(selected!==route.model||route.model!==null&&!current?.models?.includes(route.model))changes.add(label+'モデル');
    if(current?.billing!==route.billing)changes.add(label+'利用条件');
    if(current?.version!==route.version)changes.add(label+'接続設定の版');
  }
  return [...changes];
}

const matches=(call,route,digest,mode)=>!!digest&&!!route&&call.approval===digest&&call.mode===mode&&call.role===route.role&&
  call.connection===route.connection&&call.destination===route.destination&&call.model===route.model&&
  call.version===route.version&&call.kind===route.kind;
function total(rows,field){
  if(!rows.length||rows.some(row=>row[field]===null))return null;
  const n=rows.reduce((sum,row)=>sum+row[field],0);
  return field==='estimatedUSD'?money(n):token(n);
}
export function spendingView({spec,saved,state,digest,changes=[]}){
  const policy=spec.spending;
  const rows=[],stages=[],codexFailures=[];
  let stop=null;
  for(const item of saved){
    const proof=JSON.parse(item.proof??'{}');
    if(proof.spendingStop)stop=proof.spendingStop;
    const route=spec.routes.find(r=>r.role===item.role);
    const records=proof.dispatches??[];
    const isCodex=route?.connection==='codex'&&route.kind==='cli';
    function projectFailure(value,contacted){
      if(!isCodex||!digest||!item.attempt||value?.attempt!==item.attempt||value.approval!==digest)return;
      const info=codexFailure(value,contacted);
      if(!info)return;
      codexFailures.push({role:item.role,iteration:item.iteration+1,...info});
      return info;
    }
    if(item.state==='rejected')projectFailure(proof.codexFailure,false);
    if(!records.length)continue;
    const calls=records.map((call,index)=>{
      const returned=call.state==='returned',bound=matches(call,route,digest,policy.mode);
      let usage=returned&&bound?call.usage:undefined;
      if(!returned&&bound&&item.state==='unknown'&&call.state==='contact'&&index===records.length-1){
        // Only a new in-flight checkpoint can identify an interrupted call.
        // A historic unresolved contact carries no new evidence.
        const saved=call.codexFailure?{...call.codexFailure,usage:call.usage}:
          proof.codexPending?{...proof.codexPending,code:'interrupted'}:null;
        const info=saved?.index===index&&projectFailure(saved,true);
        // A complete usage report may be known even when the answer is not.
        if(info?.usageState==='reported')usage=info;
      }
      return {...providerUsage(usage),returned};
    });
    // Evidence turns stay indexed by logical request. A provider-confirmed
    // empty first turn still consumed a separate model call.
    const empty=records.filter(call=>call.continuation&&call.connection==='devin'&&
      matches(call,route,digest,policy.mode)).length;
    for(let i=0;i<empty;i++)calls.push({...providerUsage(),returned:false,empty:true});
    rows.push(...calls);
    const head=records[0];
    const models=new Set(calls.map(call=>call.reportedModel));
    stages.push({role:item.role,iteration:item.iteration+1,connection:head.connection,destination:head.destination,
      model:head.model,reportedModel:models.size===1?calls[0].reportedModel:null,
      matchesApproval:records.every(call=>matches(call,route,digest,policy.mode)),calls:calls.length,
      responses:calls.filter(row=>row.returned).length,inputTokens:total(calls,'inputTokens'),
      outputTokens:total(calls,'outputTokens'),cachedInputTokens:total(calls,'cachedInputTokens'),estimatedUSD:total(calls,'estimatedUSD')});
  }
  const responses=rows.filter(row=>row.returned).length;
  const emptyResponses=rows.filter(row=>row.empty).length;
  const unresolved=rows.length-responses-emptyResponses;
  const available=!!digest&&state==='held'&&!unresolved&&!changes.length&&stages.every(s=>s.matchesApproval)&&
    !saved.some(item=>item.state==='unknown')&&stop?.code==='quota-exhausted'&&
    stop.candidateEligible&&stop.role===policy.alternative?.role;
  const unknowns=[];
  if(unresolved)unknowns.push('応答未確認の呼び出しがあります。再送せず接続先の結果を確認してください。');
  if(rows.length>0&&rows.some(row=>row.inputTokens===null||row.outputTokens===null))unknowns.push('全呼び出しのトークン数は取得できていません。');
  if(stages.some(s=>!s.matchesApproval))unknowns.push('送信時の記録と承認内容が一致しません。');
  if(rows.length)unknowns.push('請求明細とは照合していないため、実際の料金とクレジット消費は不明です。');
  return {mode:policy.mode,alternative:policy.alternative??null,candidate:available?policy.alternative:null,
    calls:rows.length,responses,unresolved,stages,...(emptyResponses?{emptyResponses}:{}),...(codexFailures.length?{codexFailures}:{}),changes:stop?.changes??changes,
    stop:stop?{role:stop.role,code:stop.code,alternativeStatus:stop.alternativeStatus??null}:null,
    inputTokens:total(rows,'inputTokens'),outputTokens:total(rows,'outputTokens'),cachedInputTokens:total(rows,'cachedInputTokens'),
    estimatedUSD:total(rows,'estimatedUSD'),confirmedJPY:null,unknowns};
}

// Keep the dispatch snapshot on its existing attempt. Reserve nothing here:
// the project lane and GOAL call counter remain authoritative.
export function beginDispatch(c,attempt,route,approval,mode){
  const proof=JSON.parse(c.q("select proof from attempts where a=? and state='sending'",attempt)?.proof??'{}');
  const records=proof.dispatches??=[];
  const call={role:route.role,connection:route.connection,destination:route.destination,kind:route.kind,
    model:route.model,version:route.version,approval,mode,state:'contact',at:Date.now()};
  const index=records.length;
  records.push(call);
  const codex=route.connection==='codex'&&route.kind==='cli';
  if(codex)proof.codexPending={attempt,approval,index,usageState:'unavailable'};
  if(c.u("update attempts set proof=? where a=? and state='sending'",JSON.stringify(proof),attempt).changes!==1)
    throw Error('dispatch snapshot not saved');
  const current=proof=>proof.dispatches?.length===index+1&&same(proof.dispatches[index],call);
  return {
    continueEmpty({sessionDigest,promptDigest}){
      if(call.connection!=='devin'||call.model!=='swe-2-1'||call.kind!=='cli'||call.continuation||
        ![sessionDigest,promptDigest].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)))
        throw Error('invalid continuation');
      const latest=JSON.parse(c.q("select proof from attempts where a=? and state='sending'",attempt)?.proof??'{}');
      if(!current(latest))throw Error('dispatch snapshot changed');
      call.continuation={sessionDigest,promptDigest,at:Date.now(),reason:'provider-empty'};
      latest.dispatches[index]=call;
      if(c.u("update attempts set proof=? where a=? and state='sending'",JSON.stringify(latest),attempt).changes!==1)
        throw Error('continuation snapshot not saved');
    },
    // Save only scoped numeric snapshots, not streamed text. A crash can
    // interrupt the transport before the final hold transaction.
    checkpoint(snapshot){
      if(!codex||!snapshot)return;
      c.tx(()=>{
        const row=c.q("select proof from attempts where a=? and state='sending'",attempt);
        if(!row)return;
        const proof=JSON.parse(row.proof);
        if(!current(proof))return;
        const pending={attempt,approval,index,...snapshot};
        if(same(proof.codexPending,pending))return;
        proof.codexPending=pending;
        c.u("update attempts set proof=? where a=? and state='sending'",JSON.stringify(proof),attempt);
      });
    },
    settle(usage,preSendBusyRetries=0){
      const latest=JSON.parse(c.q("select proof from attempts where a=? and state='sending'",attempt)?.proof??'{}');
      if(!current(latest))throw Error('dispatch snapshot changed');
      if(codex)delete latest.codexPending;
      latest.dispatches[index]={...call,state:'returned',returnedAt:Date.now(),usage:providerUsage(usage)};
      if(preSendBusyRetries)latest.dispatches[index].preSendBusyRetries=preSendBusyRetries;
      if(c.u("update attempts set proof=? where a=? and state='sending'",JSON.stringify(latest),attempt).changes!==1)
        throw Error('dispatch result not saved');
    },
    // Annotate the original contact in the hold transaction. Never settle it,
    // create a dispatch, or attach its counters to a subsequent invocation.
    failed(proof,{code,usageState,usage}){
      if(!current(proof))return;
      delete proof.codexPending;
      proof.dispatches[index]={...call,codexFailure:{attempt,approval,index,code,usageState,observedAt:Date.now()},
        ...(usage?{usage:providerUsage(usage)}:{})};
    }
  };
}
