import React,{useLayoutEffect,useRef,useState} from 'react';
import {appendInstruction,excerpt,historyEntries} from './desk-navigation.mjs';

const pageSize=10;
export function ConversationHistory({turns,children,input,draft,onAppend,project=false}){
  const [query,setQuery]=useState(''),[limit,setLimit]=useState(pageSize),[jump,setJump]=useState(null);
  const directory=useRef(null),search=useRef(null),messages=useRef(new Map());
  const [expanded,setExpanded]=useState(false);
  const transcript=useRef(null),followLatest=useRef(true);
  useLayoutEffect(()=>{
    const box=transcript.current;
    if(project&&box&&followLatest.current)box.scrollTop=box.scrollHeight;
  },[project,turns.length]);
  const start=Math.max(0,turns.length-limit);
  const results=expanded?historyEntries(turns,query):[];
  function move(index){
    directory.current.open=false;
    setLimit(value=>Math.max(value,turns.length-index));
    setJump(index);
  }
  useLayoutEffect(()=>{
    if(jump===null)return;
    const message=messages.current.get(jump);
    message?.focus({preventScroll:true});
    message?.scrollIntoView({block:'start'});
    setJump(null);
  },[jump]);
  function reuse(text){
    if(!input.current||input.current.disabled||input.current.readOnly||!onAppend)return;
    onAppend(appendInstruction(draft,text));
    directory.current.open=false;
    const field=input.current;
    field.focus();
    requestAnimationFrame(()=>{
      if(document.activeElement===field){
        field.setSelectionRange(field.value.length,field.value.length);
        field.scrollTop=field.scrollHeight;
      }
    });
  }
  if(!turns.length)return null;
  return <div className="conversation-history">
    <div className="history-tools">
      <details ref={directory} onToggle={event=>{
        setExpanded(event.currentTarget.open);
        if(event.currentTarget.open)search.current?.focus();
      }}>
        <summary>会話履歴（{turns.length}件）</summary>
        <label>この会話を検索<input type="search" ref={search} value={query} placeholder="自分の発言・回答" onChange={event=>setQuery(event.target.value)}/></label>
        <small role="status">{results.length?`${results.length}件 · 新しい順`:'該当する発言がありません。'}</small>
        {onAppend&&<p className="muted">「入力欄に追記」は自分の発言だけを追加します。自動送信はしません。</p>}
        <div className="history-results">
          {results.map(({index,input:text,reply})=><div className="history-result" key={index}>
            <button type="button" className="history-jump" onClick={()=>move(index)}>
              <strong>#{index+1}</strong><span>{excerpt(text,query)||'本文なし'}</span><small>{excerpt(reply,query)}</small>
            </button>
            {onAppend&&text.trim()&&<button type="button" onClick={()=>reuse(text)}>入力欄に追記</button>}
          </div>)}
        </div>
      </details>
      {turns.length>1&&<button type="button" onClick={()=>move(turns.length-1)}>最新のやりとりへ</button>}
    </div>
    {start>0&&<button type="button" className="history-earlier" onClick={()=>move(Math.max(0,start-pageSize))}>前の{Math.min(start,pageSize)}件を表示（残り{start}件）</button>}
    <div className={project?'project-workspace-transcript':'conversation'} ref={transcript} onScroll={project?event=>{
      const box=event.currentTarget;
      followLatest.current=box.scrollHeight-box.clientHeight-box.scrollTop<32;
    }:undefined}>
      {turns.slice(start).map((turn,i)=>{
        const index=start+i;
        return <article key={turn.seq??index} tabIndex={-1} className="history-turn" aria-label={`やりとり ${index+1}`}
          ref={element=>{if(element)messages.current.set(index,element);else messages.current.delete(index);}}>
          {children(turn,index)}
        </article>;
      })}
    </div>
  </div>;
}
