import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {projectRunHref} from './project-run-route.mjs';
import {HeldStatus} from './delivery-status.jsx';
import {pollProjectRuns} from './project-session.mjs';
import {validRunDeadline,watchRunDeadline} from './orchestration-status.mjs';
import {draftDeadline} from './expiry-time.mjs';
import {ExpiryCountdown} from './expiry-countdown.jsx';

const pageSize=5;
const states={draft:'承認待ち',running:'実行中',completed:'完了',held:'保留'};

export function ProjectRunList({search='',offset=0,setOffset,refresh,returnHref,openRun}){
  const scope=JSON.stringify([search,offset]);
  const [result,setResult]=useState(null),[,tick]=useState(0);
  const list=useRef(null),active=useRef(null),pageFocus=useRef(false),returnFocus=useRef(!!returnHref);
  const anchor=useRef(returnHref?new URLSearchParams(returnHref.slice(1)).get('run'):null);
  const loadedScope=useRef(null),fallback=useRef(null),[missing,setMissing]=useState(false);
  const data=result?.scope===scope?result:null;
  useEffect(()=>{
    const poll=pollProjectRuns(async(signal,background,current)=>{
      // The anchored response already contains the resolved page. Ignore queued
      // reads for the old offset and reuse that response on the new offset.
      if(loadedScope.current!==null){
        if(loadedScope.current===scope)loadedScope.current=null;
        return false;
      }
      const anchorRunId=anchor.current;
      try{
        const options={signal,cache:'no-store',credentials:'same-origin',redirect:'error'};
        if(search||anchorRunId)Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:search,offset,...(anchorRunId?{anchorRunId}:{})})});
        const res=await fetch(search||anchorRunId?'/api/orchestration/runs/search':'/api/orchestration/runs?offset='+offset,options);
        if(!res.ok)throw Error(String(res.status));
        const page=await res.json();
        if(!Array.isArray(page.runs)||!Number.isSafeInteger(page.total)||page.total<0)throw Error('invalid response');
        if(!current())return false;
        if(anchorRunId){
          if(typeof page.anchorFound!=='boolean'||!Number.isSafeInteger(page.resolvedOffset)||page.resolvedOffset<0)throw Error('invalid response');
          const nextScope=JSON.stringify([search,page.resolvedOffset]);
          anchor.current=null;
          setMissing(!page.anchorFound||!page.runs.some(run=>projectRunHref(run.projectId,run.id)===returnHref));
          setResult({...page,scope:nextScope});
          if(page.resolvedOffset!==offset){
            loadedScope.current=nextScope;
            setOffset(page.resolvedOffset);
          }
        }else setResult({scope,...page});
      }catch(error){
        if(current())setResult({scope,error:error.message==='404'?'unavailable':'failed'});
      }
      return false;
    });
    active.current={poll,refresh};
    return ()=>{poll.stop();active.current=null;};
  },[scope]);
  useEffect(()=>{
    if(active.current&&active.current.refresh!==refresh){
      active.current.refresh=refresh;active.current.poll.request(true);
    }
  },[scope,refresh]);
  useEffect(()=>{
    if(data?.runs&&!data.runs.length&&offset>0){
      const lastOffset=Math.max(0,Math.floor((data.total-1)/pageSize)*pageSize);
      if(lastOffset!==offset)setOffset(lastOffset);
    }
  },[data,offset,setOffset]);
  const now=Date.now();
  const due=data?.runs?.reduce((min,row)=>row.state==='draft'&&validRunDeadline(row.due)&&row.due>now?Math.min(row.due,min):min,Infinity);
  useEffect(()=>{if(Number.isFinite(due))return watchRunDeadline(due,()=>tick(n=>n+1));},[due]);
  useLayoutEffect(()=>{
    if(!data)return;
    const links=Array.from(list.current?.querySelectorAll('a[href]')??[]);
    if(returnFocus.current){
      const target=links.find(a=>a.getAttribute('href')===returnHref)??fallback.current;
      if(target){returnFocus.current=false;target.focus();}
    }else if(pageFocus.current&&links.length){pageFocus.current=false;links[0].focus();}
  },[data,returnHref]);
  if(!returnHref&&(data?.error==='unavailable'||(data?.total===0&&!search)))return null;
  const changePage=next=>{setMissing(false);pageFocus.current=true;setOffset(next);};
  return <section className="panel project-run-list" aria-label="プロジェクト実行" ref={list}>
    <h2>プロジェクト実行{data?.total>0&&<> <small className="view-total">{data.total}件</small></>}</h2>
    {missing&&<p ref={fallback} tabIndex={-1} role="status">元の実行は現在の一覧に見つかりません。</p>}
    {!data?<p role="status">読み込み中…</p>:data.error?<p ref={fallback} tabIndex={-1} role="status">プロジェクト実行を取得できませんでした。 <button onClick={()=>{returnFocus.current=!!anchor.current;active.current?.poll.request(false);}}>再取得</button></p>:<>
      {!data.runs.length&&<p>一致するプロジェクト実行はありません。</p>}
      {data.runs.map(run=>{
        const deadline=draftDeadline(run.state,run.due,now);
        return <div className="line" key={run.id}>
          <a onClick={openRun} href={projectRunHref(run.projectId,run.id)}>{run.taskPreview||'実行 '+run.id.slice(-10)}</a>
          <div className="muted">{run.projectName} ／ {run.state==='held'?<HeldStatus run={run}/>:<strong>{deadline?.label??states[run.state]??'状態未記録'}</strong>}{deadline?.showCountdown&&<ExpiryCountdown due={run.due}/>} ／ {new Date(run.createdAt).toLocaleString('ja-JP')}</div>
        </div>;
      })}
      {data.total>pageSize&&<div className="pager" aria-label="プロジェクト実行のページ送り">
        <button disabled={offset===0} onClick={()=>changePage(Math.max(0,offset-pageSize))}>前のページ</button>
        <span>{offset+1}–{offset+data.runs.length} / {data.total}件</span>
        <button disabled={offset+pageSize>=data.total} onClick={()=>changePage(offset+pageSize)}>次のページ</button>
      </div>}
    </>}
  </section>;
}
