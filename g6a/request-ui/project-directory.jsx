import React,{useEffect,useLayoutEffect,useRef,useState} from 'react';
import {projectGroups,readProjectOrder,shouldSyncProjectOrder,updateProjectOrder} from './desk-navigation.mjs';

const key='lord.request-ui.project-order.v1';
function loadOrder(){
  try{return readProjectOrder(localStorage.getItem(key));}catch{return null;}
}

export function useProjectOrder(){
  const [order,setOrder]=useState(()=>loadOrder()??readProjectOrder(null));
  const [temporary,setTemporary]=useState(false);
  useEffect(()=>{
    function sync(event){
      let storageArea;
      try{storageArea=window.localStorage;}catch{return;}
      if(shouldSyncProjectOrder(event,storageArea,key,temporary))setOrder(loadOrder()??readProjectOrder(null));
    }
    window.addEventListener('storage',sync);
    return ()=>window.removeEventListener('storage',sync);
  },[temporary]);
  function update(id,action){
    const next=updateProjectOrder(temporary?order:loadOrder()??order,id,action);
    setOrder(next);
    try{localStorage.setItem(key,JSON.stringify(next));setTemporary(false);}
    catch{setTemporary(true);}
  }
  return {order,update,temporary};
}

export function ProjectDirectory({projects,classificationLabels,preferences,query,setQuery,open}){
  const {order,update,temporary}=preferences;
  const groups=projectGroups(projects,order,query);
  const count=groups.pinned.length+groups.recent.length+groups.others.length;
  const [showAll,setShowAll]=useState(false),revealed=useRef(null);
  useLayoutEffect(()=>{if(showAll)revealed.current?.focus();},[showAll]);
  const search=useRef(null),buttons=useRef(new Map()),moved=useRef(null);
  useLayoutEffect(()=>{
    if(!moved.current)return;
    const target=buttons.current.get(moved.current);
    moved.current=null;
    (target??search.current)?.focus();
  },[order]);
  return <section className="panel project-directory">
    <div className="directory-heading"><h2>登録済みプロジェクト</h2>
      <button className="primary" onClick={()=>open('new')}>新しいプロジェクト</button>
    </div>
    <div className="directory-search">
      <label>プロジェクトを検索<input ref={search} type="search" placeholder="名前・フォルダ名・ID" value={query} onChange={event=>setQuery(event.target.value)}/></label>
      {query&&<button onClick={()=>{setQuery('');search.current?.focus();}}>クリア</button>}
    </div>
    <p className="muted" role="status">{count?`${projects.length}件中 ${count}件`:'一致するプロジェクトがありません。'} {temporary?'並び順を保存できません。現在の画面でのみ有効です。':'固定と最近開いた履歴はこのブラウザーだけに保存されます。'}</p>
    {Object.entries(groups).map(([kind,items])=>items.length>0&&<section key={kind}>
      <h3>{kind==='pinned'?'固定済み':kind==='recent'?'最近開いたプロジェクト':count===items.length?'プロジェクト一覧':'その他のプロジェクト'}</h3>
      {(kind==='others'&&!query&&!showAll&&items.length>12?items.slice(0,8):items).map((project,index)=>{
        const pinned=kind==='pinned';
        return <div key={project.id} className="directory-row">
          <div><button className="directory-open" ref={kind==='others'&&index===8?revealed:undefined} onClick={()=>open(project.id)}>{project.name}</button>
            <small>{classificationLabels[project.classification]} · {project.folder?.path??project.id.slice(-8)}</small></div>
          <button ref={element=>{if(element)buttons.current.set(project.id,element);else buttons.current.delete(project.id);}}
            className="directory-pin" aria-label={project.name+'を固定'} aria-pressed={pinned}
            onClick={()=>{moved.current=project.id;update(project.id,pinned?'unpin':'pin');}}>
            <span aria-hidden="true">{pinned?'★':'☆'}</span> {pinned?'固定解除':'固定'}
          </button>
        </div>;
      })}
      {kind==='others'&&!query&&!showAll&&items.length>12&&<button type="button" className="show-more" onClick={()=>setShowAll(true)}>残り{items.length-8}件を表示</button>}
    </section>)}
  </section>;
}
