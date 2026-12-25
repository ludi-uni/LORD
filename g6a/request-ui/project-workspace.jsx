import React,{useCallback,useEffect,useRef,useState} from 'react';
import {api} from './client.mjs';
import {DeliveryTotal,StatusBadge} from './delivery-status.jsx';
import {ConversationHistory} from './conversation-history.jsx';
import {matchesFilter} from './desk-navigation.mjs';
import {goalSources,reconcileSessionDraft,referenceBudget,updateSessionDraft} from './project-inputs.mjs';
import {fundingLabels} from '../../g4b/codex-funding.mjs';

const tabs=[['consultation','相談'],['goal','GOAL'],['planning','仕様'],['progress','進捗'],['artifacts','成果物'],['settings','プロジェクト設定']];
const states={accepted:'受入成立',approved:'GOAL 承認済み',active:'進行中',awaiting_decision:'判断待ち',integration:'統合検証中',cancelling:'取消処理中',stale:'陳腐化',draft:'草案',proposed:'提案',adopted:'採用済み',revoked:'失効',historical:'過去版',planning:'計画中',
  awaiting_approval:'判断待ち',paused:'一時停止',cancelled:'取消済み',completed:'実行完了',delivered:'納品済み',
  running:'実行中',held:'保留',working:'進行中'};
const kinds={decision:'決定',specification:'仕様',goal:'GOAL',plan:'計画',run:'進捗',artifact:'成果物',review:'検収'};
const request=(project,route='',options)=>api('project-workspace/'+encodeURIComponent(project)+(route?'/'+route:''),options);
const digest=async text=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text)))]
  .map(byte=>byte.toString(16).padStart(2,'0')).join('');
const referenceKey=ref=>[ref.kind,ref.id,ref.revision,ref.digest].join(':');
const state=value=>states[value]??value??'未記録';
const lines=value=>value.split('\n').map(line=>line.trim()).filter(Boolean);

function Section({title,children}){
  return <section className="panel project-workspace-section"><h2>{title}</h2>{children}</section>;
}
function ErrorNote({error}){return error&&<p className="notice" role="alert">{error}</p>;}
function Rows({items,render,empty='記録はありません。',getKey=item=>item.id}){
  return items.length?<div className="project-workspace-rows">{items.map(item=>
    <article className="project-workspace-row" key={getKey(item)}>{render(item)}</article>)}</div>:<p>{empty}</p>;
}

function DecisionRow({item,change,busy}){
  const [correction,setCorrection]=useState(null);
  return <>
    <strong>{state(item.status)} · {item.origin==='ai'?'AI の返答':'人間の記録'} · 版 {item.generation}</strong>
    <p>{item.text}</p>
    {item.adopted&&item.adopted.generation!==item.generation&&
      <p>現在の採用内容（版 {item.adopted.generation}） · {item.adopted.text}</p>}
    <div className="project-workspace-inline-actions">
      {item.status==='proposed'&&<button disabled={busy} onClick={()=>change(item,'adopt')}>採用する</button>}
      {item.status!=='revoked'&&<>
        <button disabled={busy} onClick={()=>setCorrection(item.text)}>訂正案を作成</button>
        <button disabled={busy} onClick={()=>change(item,'revoke')}>失効にする</button>
      </>}
    </div>
    {correction!==null&&<div>
      <label>訂正内容<textarea value={correction} onChange={event=>setCorrection(event.target.value)}/></label>
      <button disabled={busy||!correction.trim()} onClick={async()=>{
        if(await change(item,'correct',correction.trim()))setCorrection(null);
      }}>訂正案を保存</button> <button onClick={()=>setCorrection(null)}>取り消し</button>
    </div>}
    <details><summary>決定の履歴</summary><ul>{item.history.map(row=>
      <li key={row.generation}>版 {row.generation} · {state(row.status)} · {row.text}</li>)}</ul></details>
  </>;
}

function Consultation({project,data,selected,onSelect,reload,active}){
  const [session,setSession]=useState(null),[title,setTitle]=useState(''),
    [preview,setPreview]=useState(null),[confirmed,setConfirmed]=useState(false),
    [busy,setBusy]=useState(false),[error,setError]=useState(''),[drafts,setDrafts]=useState(()=>new Map());
  const {message='',human='',keys=[],uncertain=null}=drafts.get(selected)??{};
  const refs=keys.map(key=>data.references.find(ref=>referenceKey(ref)===key)).filter(Boolean);
  const references=referenceBudget(refs);
  const missing=refs.length!==keys.length;
  const bytes=new TextEncoder().encode(message.trim()).length;
  const titleTooLong=new TextEncoder().encode(title.trim()).length>160;
  const input=useRef(null),previewHeading=useRef(null);
  function updateDraft(changes){
    setDrafts(previous=>updateSessionDraft(previous,selected,changes));
  }
  const [createKey,setCreateKey]=useState(()=>crypto.randomUUID());
  const current=session?.id===selected?session:null;
  const [sessionQuery,setSessionQuery]=useState('');
  const filtered=data.sessions.filter(row=>matchesFilter(sessionQuery,row.title,row.id));
  function clearPreview(){setPreview(null);setConfirmed(false);}
  useEffect(()=>{
    const abort=new AbortController();
    setSession(null);clearPreview();setError('');
    if(selected)request(project,'sessions/'+selected,{signal:abort.signal}).then(value=>{
      if(!abort.signal.aborted)setSession(value);
    },cause=>{
      if(!abort.signal.aborted)setError(cause.message);
    });
    return ()=>abort.abort();
  },[project,selected]);
  useEffect(()=>{
    if(!active||missing||preview&&preview.fundingMode!==data.consultation.fundingMode)clearPreview();
    else if(preview)previewHeading.current?.focus();
  },[active,missing,preview,data.consultation.fundingMode]);
  function refreshSession(id){return request(project,'sessions/'+id).then(value=>{setSession(value);return value;});}
  async function action(route,body,after){
    if(busy)return false;
    setBusy(true);setError('');
    try{
      const value=await request(project,route,{body});
      after?.(value);
      await reload();
      return true;
    }catch(cause){setError(cause.message);return false;}
    finally{setBusy(false);}
  }
  function chooseReference(ref,checked){
    clearPreview();
    const key=referenceKey(ref);
    updateDraft({keys:checked?[...keys,key]:keys.filter(value=>value!==key)});
  }
  async function send(){
    if(!active||!preview||!confirmed||blocked||!current||preview.id!==current.id||busy||
      preview.seq!==current.nextSeq||preview.fundingMode!==data.consultation.fundingMode)return;
    setBusy(true);setError('');
    let recorded=false;
    try{
      const payload={message:preview.message,seq:preview.seq,request:preview.key,classification:'PUBLIC',
        confirmedDigest:await digest(preview.message),fundingMode:preview.fundingMode,
        references:preview.refs.map(({kind,id,revision,digest})=>({kind,id,revision,digest}))};
      await request(project,'sessions/'+preview.id+'/turn',{body:payload});
      recorded=true;
      updateDraft({message:'',keys:[]});clearPreview();
      await refreshSession(preview.id);
      await reload();
    }catch(cause){
      if(recorded){
        updateDraft({uncertain:{seq:preview.seq,recorded:true}});
      }else if(cause.consultationOutcome!=='not-sent'){
        updateDraft({uncertain:{seq:preview.seq,recorded:false,message:preview.message,keys}});
      }else setError(cause.message);
      clearPreview();
    }finally{setBusy(false);}
  }
  async function reconcile(){
    if(busy)return;
    setBusy(true);
    try{
      const latest=await refreshSession(selected);
      updateDraft(reconcileSessionDraft(drafts.get(selected),latest));
      setError(uncertain&&latest.nextSeq<=uncertain.seq?'まだ新しい送信記録がありません。時間をおいて会話を再取得してください。':'');
    }catch(cause){setError(cause.message);}finally{setBusy(false);}
  }
  const info=data.sessions.find(row=>row.id===selected);
  const blocked=!current?.canSend||!data.consultation.canSend||!!uncertain||missing||bytes>2200||references.overLimit;
  return <>
    <Section title="相談">
      <div className="project-workspace-inline-actions">
        <label>相談の名前（任意）<input value={title} aria-invalid={titleTooLong} onChange={event=>{setTitle(event.target.value);setCreateKey(crypto.randomUUID());}} disabled={busy}/></label>
        <button className="primary" disabled={busy||titleTooLong} onClick={()=>action('sessions',{title:title.trim()||'新しい相談',key:createKey},value=>{
          setTitle('');setSessionQuery('');setCreateKey(crypto.randomUUID());onSelect(value.id);
        })}>相談を始める</button>
      </div>
      {titleTooLong&&<p role="alert">相談の名前を160バイト以内に短くしてください。</p>}
      {data.consultation.reason&&<p className="muted">{data.consultation.reason}</p>}
      <ErrorNote error={error}/>
      {data.sessions.length>1&&<label>相談を検索<input type="search" placeholder="相談名・ID" value={sessionQuery} onChange={event=>setSessionQuery(event.target.value)}/></label>}
      <Rows items={filtered} empty={sessionQuery?'一致する相談がありません。':'相談はまだありません。'} render={item=>
        <button className="project-workspace-row-button" aria-pressed={selected===item.id} disabled={busy} onClick={()=>onSelect(item.id)}>
          <strong>{item.title}</strong><small>{drafts.get(item.id)?.uncertain?'送信記録を確認 · ':drafts.get(item.id)?.message?.trim()?'下書きあり · ':''}{item.id.slice(0,8)}</small>
        </button>}/>
      {!!data.unlinked.length&&<details><summary>既存の相談を関連付ける</summary>
        <Rows items={data.unlinked} render={item=><>
          <span>{item.title}</span> <button disabled={busy} onClick={()=>action('sessions/link',{dialogId:item.id},value=>onSelect(value.id))}>
            このプロジェクトに関連付ける
          </button>
        </>}/></details>}
    </Section>
    {current&&<Section title={info?.title??'会話'}>
      <ConversationHistory key={current.id} turns={current.turns} project input={input} draft={message}
        onAppend={!busy&&!uncertain?value=>{clearPreview();updateDraft({message:value});}:null}>
        {turn=><>
        <div className="bubble you">{turn.input}</div><div className="bubble">{turn.reply}</div>
        {turn.verified&&<button disabled={busy} onClick={()=>action('decisions',{dialogId:current.id,turn:turn.seq})}>
          AI の返答を判断候補にする
        </button>}
        </>}
      </ConversationHistory>
      <label>相談内容<textarea ref={input} value={message} disabled={busy} aria-describedby="project-message-hint" aria-invalid={bytes>2200} onChange={event=>{updateDraft({message:event.target.value});clearPreview();}}/></label>
      <p className="muted" id="project-message-hint">{bytes} / 2200 バイト（UTF-8、前後の空白を除く） · 公開できる内容だけを入力してください。下書きはこのプロジェクトを開いている間だけ保持されます。</p>
      {bytes>2200&&<p className="notice" role="alert">本文が上限を超えています。送信前に短くしてください。</p>}
      {missing&&<p role="alert" className="notice">選んだ参照の一部が更新されたか、利用できなくなりました。 <button type="button" disabled={busy} onClick={()=>{updateDraft({keys:refs.map(referenceKey)});clearPreview();}}>利用できない参照を外す</button></p>}
      {!!data.references.length&&<fieldset><legend>送信に添える参照</legend>
        {data.references.map(ref=>{
          const checked=refs.some(value=>referenceKey(value)===referenceKey(ref));
          return <label className="check" key={referenceKey(ref)}><input type="checkbox" checked={checked}
            disabled={busy||(!checked&&refs.length>=8)} onChange={event=>chooseReference(ref,event.target.checked)}/>
            {kinds[ref.kind]??ref.kind} · {ref.title} · {state(ref.status)}
          </label>;
        })}
      </fieldset>}
      <p className="muted">参照の件数 {refs.length}件（上限8件）・使用量 {references.bytes.toLocaleString('ja-JP')}バイト（上限12,000バイト）</p>
      {references.overLimit&&<p className="notice" role="alert">
        {refs.length>8&&'参照の件数が上限の8件を超えています。'}
        {references.bytes>12000&&'参照の合計サイズが上限の12,000バイトを超えています。'}
        添付する参照のチェックを外してください。
      </p>}
      <button className="primary" disabled={busy||blocked||!message.trim()} onClick={()=>{
        setPreview({id:current.id,seq:current.nextSeq,message:message.trim(),refs:[...refs],
          fundingMode:data.consultation.fundingMode,key:crypto.randomUUID()});
        setConfirmed(false);
      }}>送信内容を確認</button>
      {uncertain&&<div className="notice" role="status">
        <p>{uncertain.recorded?'送信は記録されました。会話の表示を更新できませんでした。':'送信結果を確認できません。再送せず、会話を再取得して記録を確認してください。'}</p>
        <button disabled={busy} onClick={reconcile}>会話を再取得</button>
      </div>}
      {preview&&<section className="notice" aria-label="送信前プレビュー">
        <h3 ref={previewHeading} tabIndex={-1}>送信前プレビュー</h3>
        <p>送信先 Codex · 分類 PUBLIC · {fundingLabels[preview.fundingMode]??preview.fundingMode}</p><pre>{preview.message}</pre>
        <p>同じセッションの通常の相談を直近6往復まで含めます。参照を添えた過去ターンは含めません。</p>
        {preview.refs.length?preview.refs.map(ref=><details open key={referenceKey(ref)}>
          <summary>{ref.title} · {state(ref.status)} · 版 {ref.revision}</summary>
          <pre>{ref.text}</pre><small>{ref.digest}</small>
        </details>):<p>添付参照なし</p>}
        <label className="check"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
          この送信内容と送信先を確認しました
        </label>
        <div className="review-actions"><button className="primary" disabled={busy||blocked||!confirmed} onClick={send}>この内容で送信</button>
          <button disabled={busy} onClick={()=>{clearPreview();input.current?.focus();}}>本文を編集</button></div>
      </section>}
      <details><summary>判断候補を記録する</summary>
        <label>判断内容<textarea value={human} disabled={busy} onChange={event=>updateDraft({human:event.target.value})}/></label>
        <button disabled={busy||!human.trim()} onClick={()=>action('decisions',{dialogId:current.id,text:human.trim()},()=>updateDraft({human:''}))}>
          判断候補を保存
        </button>
      </details>
      {!!current.revisions.length&&<div><h3>この相談の仕様候補</h3>
        <Rows items={current.revisions} getKey={item=>item.rev} render={item=><>
          <strong>相談の版 {item.rev} · {item.title}</strong> <button disabled={busy} onClick={()=>action('specifications',{
            dialogId:current.id,revision:item.rev,generation:data.generation,
          })}>この仕様を採用する</button>
        </>}/>
      </div>}
    </Section>}
    <Section title="プロジェクトの判断"><Rows items={data.decisions} render={item=><DecisionRow item={item} busy={busy}
      change={(row,operation,value)=>action('decisions/'+row.id,{generation:row.generation,action:operation,
        ...(value===undefined?{}:{text:value})})}/>}/></Section>
  </>;
}

const goalFields=[['requirements','要求'],['successCriteria','達成条件'],['scope','作業範囲'],
  ['constraints','制約'],['delegation','委任可能な判断']];
const initialGoal=()=>({purpose:'',requirements:'',successCriteria:'',scope:'',constraints:'',delegation:'',
  budget:{maxCalls:0,maxRuns:0,maxJPY:0}});
function goalForm(body){
  return {...body,...Object.fromEntries(goalFields.map(([key])=>[key,body[key].join('\n')]))};
}
function Goals({project,data,selectedSession,reload,active=true}){
  const [unverified,setUnverified]=useState(null),[saved,setSaved]=useState('');
  const goalHeading=useRef(null),saveNotice=useRef(null);
  const [editing,setEditing]=useState(null),[form,setForm]=useState(initialGoal),
    [dialogId,setDialogId]=useState(''),[specId,setSpecId]=useState(''),[decisions,setDecisions]=useState([]),
    [busy,setBusy]=useState(false),[error,setError]=useState(''),[discarding,setDiscarding]=useState(false);
  useEffect(()=>{
    if(!active)return;
    if(unverified||saved||error)saveNotice.current?.focus();
    else if(editing)goalHeading.current?.focus();
  },[editing,unverified,saved,error]);
  const existing=data.goals.find(goal=>goal.id===editing?.id);
  const adopted=data.decisions.filter(row=>row.adopted);
  const spec=data.specifications.find(row=>row.status==='adopted');
  function edit(goal){
    setUnverified(null);setSaved('');
    const nextForm=goal?goalForm(goal.revisions.at(-1).body):initialGoal();
    const {dialogId:nextDialogId,specId:nextSpecId,decisions:nextDecisions}=goalSources(goal,selectedSession,data.sessions);
    setForm(nextForm);setDialogId(nextDialogId);setSpecId(nextSpecId);setDecisions(nextDecisions);
    setEditing({id:goal?.id??null,generation:goal?.generation,initial:JSON.stringify({form:nextForm,dialogId:nextDialogId,specId:nextSpecId,decisions:nextDecisions})});
    setDiscarding(false);
    setError('');
  }
  const changed=!!editing&&editing.initial!==JSON.stringify({form,dialogId,specId,decisions});
  const staleSpec=!!specId&&spec?.id!==specId;
  const staleDecisions=decisions.some(ref=>!adopted.some(row=>row.id===ref.id&&row.adopted.generation===ref.revision));
  const staleGoal=editing?.id&&(!existing||editing.generation!==existing.generation);
  const staleSource=staleSpec||staleDecisions||staleGoal;
  function close(){if(busy)return;if(changed){setDiscarding(true);return;}setEditing(null);setDiscarding(false);}
  async function save(event){
    event.preventDefault();if(busy||unverified||staleSource||discarding)return;setBusy(true);setError('');
    try{
      const body={...form,...Object.fromEntries(goalFields.map(([key])=>[key,lines(form[key])]))};
      const payload={dialogId,body,specificationId:specId||null,decisionIds:decisions,
        ...(existing?{generation:editing.generation}:{})};
      await request(project,existing?'goals/'+editing.id:'goals',{body:payload});
      await reload();setEditing(null);setSaved('GOAL 草案を保存しました。');
    }catch(cause){
      if(!cause.status||cause.status>=500||cause.status===422){
        // Creation has no retry key. Read back before offering another manual save.
        setUnverified(data);
      }else setError(cause.message);
    }finally{setBusy(false);}
  }
  return <Section title="GOAL">
    <p className="muted">草案と出典を保存します。保存しても計画の作成や実行は始まりません。</p>
    <button className="primary" disabled={!data.sessions.length||busy||!!editing} onClick={()=>edit(null)}>新しい GOAL</button>
    {!data.sessions.length&&<p>GOAL 草案の出典にする相談を作成してください。</p>}
    {saved&&<p ref={saveNotice} tabIndex={-1} role="status">{saved}</p>}
    {editing&&<form className="project-workspace-goal-form" onSubmit={save} onChange={()=>setDiscarding(false)}>
      <h3 ref={goalHeading} tabIndex={-1}>{editing.id?'GOAL 草案を編集':'GOAL 草案を作成'}</h3>
      <fieldset disabled={busy}><label>相談の出典（必須）<select required value={dialogId} onChange={event=>setDialogId(event.target.value)}>
        <option value="">選択してください</option>
        {data.sessions.map(row=><option key={row.id} value={row.id}>{row.title} · {row.id.slice(0,8)}</option>)}
      </select></label>
      <label>目的（必須）<textarea required value={form.purpose} onChange={event=>setForm({...form,purpose:event.target.value})}/></label>
      {goalFields.map(([key,label],index)=><label key={key}>{label}（1行に1項目）{index<3&&'（必須）'}
        <textarea required={index<3} value={form[key]} onChange={event=>setForm({...form,[key]:event.target.value})}/>
      </label>)}
      <fieldset><legend>予算の草案（すべて必須）</legend>{[['maxCalls','呼び出し数'],['maxRuns','実行数'],['maxJPY','上限（円）']].map(([key,label])=>
        <label key={key}>{label}（必須）<input type="number" min="0" step="1" required value={form.budget[key]}
          onChange={event=>setForm({...form,budget:{...form.budget,[key]:event.target.valueAsNumber||0}})}/></label>
      )}</fieldset>
      <label>採用元の仕様<select value={specId} onChange={event=>setSpecId(event.target.value)}>
        <option value="">参照なし</option>{spec&&<option value={spec.id}>{spec.title} · 相談の版 {spec.revision}</option>}
      </select></label>
      {!!spec&&specId===spec.id&&<button type="button" disabled={busy} onClick={()=>setForm(value=>({...value,
        purpose:value.purpose||spec.body.goal,
        requirements:value.requirements||spec.body.requirements.map(row=>row.description).join('\n'),
      }))}>採用仕様から空欄の目的と要求を転記</button>}
      {!!adopted.length&&<fieldset><legend>採用元の判断</legend>{adopted.map(row=><label className="check" key={row.id}>
        <input type="checkbox" checked={decisions.some(ref=>ref.id===row.id&&ref.revision===row.adopted.generation)}
          onChange={event=>setDecisions(items=>{
            const rest=items.filter(item=>item.id!==row.id);
            return event.target.checked?[...rest,{id:row.id,revision:row.adopted.generation}]:rest;
          })}/>{row.adopted.text} · 版 {row.adopted.generation}
      </label>)}</fieldset>}
      {staleGoal&&<p className="notice" role="alert">編集中の GOAL が更新されました。入力を控え、最新の版を開き直してください。</p>}
      {(staleSpec||staleDecisions)&&<div className="notice" role="alert"><p>採用元の仕様または判断が更新・失効しました。保存前に参照を確認してください。関連付けは自動で変更しません。</p>
        {staleSpec&&<button type="button" onClick={()=>setSpecId('')}>現在ない仕様参照を外す</button>}
        {staleDecisions&&<button type="button" onClick={()=>setDecisions(items=>items.filter(ref=>
          adopted.some(row=>row.id===ref.id&&row.adopted.generation===ref.revision)))}>失効・過去版の判断参照を外す</button>}
      </div>}
      </fieldset>
      {error&&<p ref={saveNotice} tabIndex={-1} className="notice" role="alert">{error}</p>}
      {unverified&&<div ref={saveNotice} tabIndex={-1} className="notice" role="alert">
        <p>保存結果を確認できません。重複を防ぐため、再送していません。</p>
        {unverified===data?<button type="button" onClick={()=>reload()}>GOAL 一覧を再取得</button>:<>
          <p>下の一覧と版を確認してください。保存済みなら入力欄を閉じてください。</p>
          {!staleGoal&&<button type="button" onClick={()=>setUnverified(null)}>未保存を確認したので編集に戻る</button>}
        </>}
      </div>}
      <div className="review-actions">
        {discarding?<><span>変更を破棄して閉じますか？</span>
          <button type="button" disabled={busy} onClick={()=>{setEditing(null);setDiscarding(false);setUnverified(null);}}>変更を破棄して閉じる</button>
          <button type="button" disabled={busy} onClick={()=>setDiscarding(false)}>編集を続ける</button></>:
          <><button className="primary" disabled={busy||!!unverified||staleSource}>{busy?'保存中…':'GOAL 草案を保存'}</button>
          <button type="button" disabled={busy} onClick={close}>閉じる</button></>}
      </div>
    </form>}
    {active&&<Rows items={data.goals} empty="GOAL はまだありません。" render={goal=><>
      <strong>{goal.revisions.at(-1).body.purpose}</strong> <small>{state(goal.state)} · 版 {goal.currentRevision}</small>
      {goal.state==='draft'&&<button disabled={busy||!!editing} onClick={()=>edit(goal)}>草案を編集する</button>}
      <p>達成条件 · {goal.revisions.at(-1).body.successCriteria.join('、')}</p>
      <details><summary>版と採用元</summary><ul>{goal.revisions.map(row=>{
        const source=goal.sources.find(item=>item.revision===row.revision);
        return <li key={row.revision}>版 {row.revision} · {row.body.purpose} · {row.revision===goal.currentRevision?'現在の草案':'過去版'}
          {source&&<div>相談 {source.dialogId} · 仕様 {source.specificationId??'なし'} · 判断 {source.decisions.map(decision=>
            decision.id+'（版 '+decision.revision+'）').join('、')||'なし'}</div>}</li>;
      })}</ul></details>
    </>}/>}
  </Section>;
}

function Specifications({data}){
  return <>
    <Section title="仕様の版"><Rows items={data.specifications} render={spec=><>
      <strong>{spec.title} · {state(spec.status)}</strong>
      <p>相談の版 {spec.revision} · {spec.body.output}</p><details><summary>仕様の内容</summary><ul>
        {spec.body.requirements.map((row,index)=><li key={row.id??index}>{row.description}</li>)}</ul><small>{spec.digest}</small></details>
    </>}/></Section>
  </>;
}

export function ProjectWorkspace({project,settings,foldedSettings=settings,legacy,onRefresh}){
  const [tab,setTab]=useState('consultation'),[selected,setSelected]=useState(null),[data,setData]=useState(null),
    [status,setStatus]=useState('loading'),[error,setError]=useState(''),[legacyOpen,setLegacyOpen]=useState(false);
  const latestRead=useRef(0),readNotice=useRef(null);
  const reload=useCallback(async signal=>{
    const generation=++latestRead.current;
    try{
      const value=await request(project.id,'',{signal});
      if(!signal?.aborted&&generation===latestRead.current){setData(value);setStatus('ready');setError('');}
    }catch(cause){
      if(signal?.aborted||generation!==latestRead.current)return;
      if(cause.status===404){setStatus('unavailable');return;}
      if(cause instanceof TypeError||cause.status>=500){
        setStatus('stale');setError('プロジェクトの最新情報を取得できませんでした。');return;
      }
      setData(null);
      setStatus('error');setError(cause.message);
    }
  },[project.id]);
  useEffect(()=>{const abort=new AbortController();void reload(abort.signal);return()=>abort.abort();},[reload]);
  useEffect(()=>{if(status==='stale')readNotice.current?.focus();},[status]);
  if(status==='unavailable')return <>{legacy}{foldedSettings}</>;
  if(status==='loading')return <p role="status">プロジェクトを読み込み中…</p>;
  if(!data)return <Section title={project.name}><ErrorNote error={error}/><button onClick={()=>reload()}>再取得</button></Section>;
  function keyboard(event,index){
    const to={ArrowRight:(index+1)%tabs.length,ArrowLeft:(index+tabs.length-1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
    if(to===undefined)return;
    event.preventDefault();
    setTab(tabs[to][0]);
    document.getElementById('workspace-tab-'+tabs[to][0])?.focus();
  }
  return <section className="project-workspace" aria-label="プロジェクトワークスペース">
    <header className="project-workspace-header"><h2>{project.name}</h2><button onClick={()=>{onRefresh?.();void reload();}}>再取得</button></header>
    <div className="project-workspace-tabs" role="tablist" aria-label="プロジェクト内の領域">{tabs.map(([id,title],index)=>
      <button key={id} id={'workspace-tab-'+id} role="tab" aria-controls="workspace-panel" aria-selected={tab===id}
        tabIndex={tab===id?0:-1} onClick={()=>setTab(id)} onKeyDown={event=>keyboard(event,index)}>{title}</button>
    )}</div>
    {status==='stale'&&<div className="notice" role="alert" ref={readNotice} tabIndex={-1}>
      <p>{error} 入力内容を保持しています。再取得してから操作を続けてください。</p>
      <button onClick={()=>reload()}>プロジェクトを再取得</button>
    </div>}
    <div id="workspace-panel" role="tabpanel" aria-labelledby={'workspace-tab-'+tab} className="project-workspace-content" inert={status==='stale'}>
      <div hidden={tab!=='consultation'}><Consultation active={tab==='consultation'} project={project.id} data={data} selected={selected} onSelect={setSelected} reload={reload}/></div>
      <div hidden={tab!=='goal'}><Goals active={tab==='goal'} project={project.id} data={data} selectedSession={selected} reload={reload}/></div>
      {tab==='planning'&&<Specifications data={data}/>}
      {tab==='progress'&&<Section title="実行状況"><Rows items={data.runs} render={run=><>
        {run.state==='held'?<StatusBadge state="held"/>:<strong>{state(run.state)}</strong>}<p>{run.id} · {new Date(run.created).toLocaleString('ja-JP')}</p>{run.reason&&<p>{run.reason}</p>}
      </>}/></Section>}
      {tab==='artifacts'&&<Section title={<>成果物と検収 <DeliveryTotal count={data.visibleDeliveryCount}/></>}><Rows items={data.artifacts} getKey={item=>item.id+':'+item.digest} render={item=><>
        <strong>{item.title}</strong>
        <p>{item.state==='held'?<StatusBadge state="held"/>:state(item.state)}{' '}
          {typeof item.deliveryConfirmed==='boolean'&&<StatusBadge state={item.deliveryConfirmed?'delivered':'unconfirmed'}/>}
        </p>
        <code>{item.digest}</code>
        {item.counts&&<p>確認済み {item.counts.verified} · 未達 {item.counts.unmet} · 確認不能 {item.counts.unverifiable}</p>}
      </>}/></Section>}
      <div hidden={tab!=='settings'}>{settings}</div>
      {tab==='settings'&&<Section title="従来のプロジェクト実行">
        <button aria-expanded={legacyOpen} onClick={()=>setLegacyOpen(value=>!value)}>
          {legacyOpen?'従来のプロジェクト実行を閉じる':'従来のプロジェクト実行を開く'}
        </button>
        {legacyOpen&&legacy}
      </Section>}
    </div>
  </section>;
}
