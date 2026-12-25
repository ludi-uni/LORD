import test from 'node:test';
import assert from 'node:assert/strict';
import {focusReturnedRun,focusPendingProjectRun,projectRunHref,readProjectRunRoute,matchesProjectRun} from './request-ui/project-run-route.mjs';

test('a project run link restores both record IDs and rejects ambiguous targets',()=>{
  const projectId='test-project',runId='orch-test';
  const href=projectRunHref(projectId,runId);
  const parse=hash=>readProjectRunRoute(new URLSearchParams(hash.slice(1)));
  assert.deepEqual(parse(href),{page:'projects',projectId,runId});
  assert.equal(parse('#list'),null);
  for(const hash of ['#project=test-project','#run=orch-test',href+'&run=other',href+'&request=other','#project=..%2Fsecret&run=orch-test']){
    assert.deepEqual(parse(hash),{page:'invalid'});
  }
  assert.ok(matchesProjectRun({id:runId,projectId},projectId,runId));
  for(const record of [null,{id:runId},{id:runId,projectId:'other'},{id:'other',projectId}]){
    assert.equal(matchesProjectRun(record,projectId,runId),false);
  }
});

test('list return context is bounded, bound to the exact run and survives a document reload',async()=>{
  const {projectRunListOrigin}=await import('./request-ui/project-run-route.mjs');
  const href=projectRunHref('project-a','run-9');
  const view={query:'private search',identity:'derived',archived:true,offset:16,projectRunOffset:10};
  const state=structuredClone({projectRunList:{href,view:{...view,unrelated:'skip'}}});
  assert.deepEqual(projectRunListOrigin(state,href),{href,view});
  assert.deepEqual(projectRunListOrigin(state,'#list'),{href,view});
  for(const hash of ['#projects',projectRunHref('project-b','run-9')])assert.equal(projectRunListOrigin(state,hash),null);
  for(const broken of [{query:'q'.repeat(121)},{identity:'unknown'},{archived:1},{offset:-1},{projectRunOffset:Infinity}]){
    assert.equal(projectRunListOrigin({projectRunList:{href,view:{...view,...broken}}},href),null);
  }
  assert.deepEqual(projectRunListOrigin({projectRunList:{href,view:{...view,runState:'held'}}},href).view.runState,'held');
  assert.equal(projectRunListOrigin({projectRunList:{href,view:{...view,runState:'other'}}},href),null);
  assert.equal(projectRunListOrigin(null,href),null);
  assert.equal(projectRunListOrigin({projectRunList:{href:'#list',view}},'#list'),null);
});

test('opening a run checkpoints both browser entries before routing and keeps search out of the URL',async()=>{
  const {openProjectRunFromList,projectRunListOrigin}=await import('./request-ui/project-run-route.mjs');
  const href=projectRunHref('p','r'),view={query:'private',offset:8,identity:'',archived:false,projectRunOffset:15};
  const entries=[{href:'https://example.test/#list',state:{existing:true}}],events=[];
  const win={
    get location(){return new URL(entries.at(-1).href);},
    history:{
      get state(){return entries.at(-1).state;},
      replaceState(state){entries.at(-1).state=structuredClone(state);},
      pushState(state,_,hash){entries.push({href:new URL(hash,entries.at(-1).href).href,state:structuredClone(state)});}
    },
    HashChangeEvent:class{constructor(_,init){Object.assign(this,init);}},
    dispatchEvent(e){events.push(e);}
  };
  let prevented=false;
  const click={button:0,currentTarget:{getAttribute:()=>href},preventDefault(){prevented=true;}};
  openProjectRunFromList({...click,ctrlKey:true},view,win);
  assert.equal(entries.length,1);
  assert.equal(prevented,false);
  openProjectRunFromList(click,view,win);
  assert.equal(prevented,true);
  assert.equal(entries.length,2);
  assert.equal(entries[0].state.existing,true);
  for(const entry of entries){
    assert.deepEqual(projectRunListOrigin(entry.state,new URL(entry.href).hash),{href,view});
    assert.equal(entry.href.includes(view.query),false);
  }
  assert.deepEqual([events[0].oldURL,events[0].newURL],entries.map(entry=>entry.href));
});

test('an explicit run open aligns its panel once and only after that run arrives',()=>{
  const calls=[],pending={current:{id:'new',align:true}};
  const heading={focus:options=>calls.push(['focus',options])};
  const panel={style:{scrollMarginTop:''},closest:()=>null,querySelector:()=>null,
    scrollIntoView:options=>calls.push(['scroll',options])};
  const apply=(id,h=heading)=>focusPendingProjectRun(pending,id,h,panel,{});
  apply('old');apply('new',null);
  assert.deepEqual(calls,[]);
  apply('new');apply('new');
  assert.deepEqual(calls,[['focus',{preventScroll:true}],['scroll',{block:'start',behavior:'instant'}]]);
  assert.equal(pending.current,null);
  // Action feedback and a newly created draft keep native focus behavior.
  pending.current={id:'draft',align:false};
  apply('draft');apply('draft');
  assert.deepEqual(calls.slice(2),[['focus',undefined]]);
});

test('history allows for wrapped sticky tabs, but not static tabs, and restores the panel margin',()=>{
  const margins=[];
  let height=121.5,position='sticky';
  const tabs={getBoundingClientRect:()=>({height})};
  const workspace={querySelector:selector=>selector==='.project-workspace-tabs'?tabs:null};
  const panel={style:{scrollMarginTop:'2px'},closest:selector=>selector==='.project-workspace'?workspace:null,
    querySelector:selector=>selector===':scope > .return-list'?{}:null,
    scrollIntoView:()=>margins.push(panel.style.scrollMarginTop)};
  const win={getComputedStyle:element=>{assert.equal(element,tabs);return {position};}};
  const open=()=>{
    const pending={current:{id:'run',align:true}};
    focusPendingProjectRun(pending,'run',{focus(){}},panel,win);
    assert.equal(panel.style.scrollMarginTop,'2px');
  };
  open();height=62;open();position='static';open();
  assert.deepEqual(margins,['128px','68px','6px']);
});

test('returning home focuses the opened request unless the reader has moved on',()=>{
  const run=(tag,scrollY,href='#b')=>{
    const calls=[],body={tagName:'BODY'},links=['#a','#b'].map(value=>({getAttribute:()=>value,focus:options=>calls.push([value,options.preventScroll])}));
    focusReturnedRun(href,{scrollY,document:{body,activeElement:tag==='BODY'?body:tag&&{tagName:tag},querySelectorAll:()=>links}});
    return calls;
  };
  for(const tag of ['MAIN','BODY',null])assert.deepEqual(run(tag,0),[['#b',false]]);
  assert.deepEqual(run('MAIN',400),[['#b',true]],'keep the reading position');
  assert.deepEqual(run('A',0),[]);assert.deepEqual(run('BUTTON',0),[]);
  assert.deepEqual(run('MAIN',0,'#gone'),[]);
});
