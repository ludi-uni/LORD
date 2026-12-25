import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {RunRow} from './run-row.jsx';
import {focusReturnedRun} from './project-run-route.mjs';
import {projectStartBlock,validRunDeadline,watchRunDeadline} from './orchestration-status.mjs';

const array=value=>Array.isArray(value)?value:[];
export function useRunOverview(refresh){
  const [state,setState]=useState({}),latest=useRef(0),[again,retry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController(),mine=++latest.current;
    let timer;
    async function read(){
      try{
        const response=await fetch('/api/orchestration/overview',{cache:'no-store',credentials:'same-origin',redirect:'error',signal:controller.signal});
        if(!response.ok)throw Error(String(response.status));
        const data=await response.json();
        if(mine!==latest.current)return;
        setState({data});
        // Progress has no event of its own, so look again while something runs.
        if(array(data.running).length)timer=setTimeout(next,5000);
      }catch(error){if(!controller.signal.aborted&&mine===latest.current)setState(previous=>({...previous,error:error.message}));}
    }
    const next=()=>{if(document.hidden)timer=setTimeout(next,5000);else void read();};
    void read();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[refresh,again]);
  return {...state,retry:()=>retry(n=>n+1)};
}

function Runs({title,note,runs,total,more,empty,ended,onOpen}){
  if(!runs.length&&!empty)return null;
  return <section className="panel home-runs"><h2>{title}{total>0&&<small className="view-total">　{total}件</small>}</h2>
    {note&&runs.length>0&&<p className="muted">{note}</p>}
    {runs.length?<ul className="run-rows">{runs.map(run=><RunRow key={run.id} run={run} ended={ended} onOpen={onOpen}/>)}</ul>:<p className="muted">{empty}</p>}
    {more&&total>runs.length&&<p>{more}</p>}
  </section>;
}

// What needs the owner, what is running, what just finished, and how to start.
export function ProjectHome({refresh,system,openProject,showGroup,onOpenRun,returnHref,draftNotice,older}){
  const {data,error,retry}=useRunOverview(refresh),[,tick]=useState(0),pendingReturn=useRef(returnHref);
  const waiting=array(data?.waiting).filter(run=>validRunDeadline(run.due)&&run.due>Date.now());
  const due=waiting.reduce((min,run)=>Math.min(min,run.due),Infinity);
  useEffect(()=>{if(Number.isFinite(due))return watchRunDeadline(due,()=>tick(n=>n+1));},[due]);
  // Put the reader back on the request they opened, unless they have already moved on.
  useLayoutEffect(()=>{
    if(!data||!pendingReturn.current)return;
    const href=pendingReturn.current;pendingReturn.current=null;
    focusReturnedRun(href);
  },[data]);
  const counts=data?.counts,running=array(data?.running),finished=array(data?.finished),projects=array(data?.projects);
  // Only what really stops an ordinary project request.
  const blocked=data&&projectStartBlock({...system,parallel:data.parallel},{qualificationEligible:true});
  const waitingTotal=(counts?.waiting??0)>5?counts.waiting:waiting.length;
  const all=(group,label)=><button type="button" className="text-link" onClick={()=>showGroup(group)}>{label}</button>;
  return <><div className="hero home-heading"><h1>ホーム</h1></div>
    {error&&<p className="notice" role="status">{data?'最新の状況を取得できませんでした。前回の内容を表示しています。':'依頼の状況を取得できませんでした。'} <button type="button" onClick={retry}>再取得</button></p>}
    {!data&&!error&&<p role="status">読み込み中…</p>}
    {blocked&&<p className="notice" role="status"><strong>いまは新しい依頼を承認できません。</strong>{blocked} <a href="#system">システムを確認する</a></p>}
    {draftNotice}
    {/* An approval has a deadline, so it comes before anything new. */}
    <Runs title="承認待ち" note="まだ実行されていません。内容を確認して承認すると始まります。" runs={waiting} total={waitingTotal} onOpen={onOpenRun} more={all('waiting','承認待ちをすべて見る')}/>
    <section className="panel start home-start"><h2>新しく依頼する</h2>
      {projects.length?<><p className="muted">プロジェクトを選ぶと、依頼の入力画面が開きます。</p>
        <div className="project-shortcuts">{projects.map((project,index)=><button type="button" key={project.id} className={index?undefined:'primary'} onClick={()=>openProject(project.id)}>{project.name}</button>)}
          <button type="button" onClick={()=>openProject(null)}>ほかのプロジェクト…</button></div></>:
        <p><button type="button" className="primary" onClick={()=>openProject(null)}>プロジェクトを選ぶ</button></p>}
    </section>
    {data&&<>
      <Runs title="実行中" runs={running} total={counts?.running??0} onOpen={onOpenRun} more={all('running','実行中をすべて見る')} empty={waiting.length?null:'実行中・承認待ちの依頼はありません。'}/>
      <Runs title="最近の結果" ended onOpen={onOpenRun} runs={finished} total={0} empty={counts?.total?null:'依頼の結果がここに表示されます。'}/>
      {counts?.total>0&&<p className="home-links">{all('','すべての依頼（'+counts.total+'件）')}{counts.held>0&&all('held','停止・保留（'+counts.held+'件）')}{counts.completed>0&&all('completed','完了（'+counts.completed+'件）')}</p>}
    </>}
    {older}
  </>;
}
