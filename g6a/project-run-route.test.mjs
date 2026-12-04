import test from 'node:test';
import assert from 'node:assert/strict';
import {projectRunHref,readProjectRunRoute,matchesProjectRun} from './request-ui/project-run-route.mjs';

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
