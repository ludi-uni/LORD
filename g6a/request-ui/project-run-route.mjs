import {recordId} from './client.mjs';

export const projectRunHref=(projectId,runId)=>'#'+new URLSearchParams({project:projectId,run:runId});

export function readProjectRunRoute(params){
  if(!params.has('project')&&!params.has('run'))return null;
  const projectId=params.get('project'),runId=params.get('run');
  if(params.size!==2||!recordId(projectId)||!recordId(runId))return {page:'invalid'};
  return {page:'projects',projectId,runId};
}

export const matchesProjectRun=(record,projectId,runId)=>record?.id===runId&&record?.projectId===projectId;

export function projectRunListOrigin(state,hash){
  const origin=state?.projectRunList;
  if(typeof origin?.href!=='string'||!origin.href.startsWith('#')||(hash!=='#list'&&hash!==origin.href))return null;
  const run=readProjectRunRoute(new URLSearchParams(origin.href.slice(1)));
  if(!run?.runId||origin.href!==projectRunHref(run.projectId,run.runId)||!origin.view)return null;
  const {query,identity,archived,offset,projectRunOffset=0}=origin.view;
  if(typeof query!=='string'||query.length>120||!['','derived','explicit','single'].includes(identity)||typeof archived!=='boolean'||
    ![offset,projectRunOffset].every(value=>Number.isSafeInteger(value)&&value>=0))return null;
  return {href:origin.href,view:{query,identity,archived,offset,projectRunOffset}};
}

export function openProjectRunFromList(event,view,win=window){
  if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
  const href=event.currentTarget.getAttribute('href');
  const origin=projectRunListOrigin({projectRunList:{href,view}},href);
  if(!origin)return;
  event.preventDefault();
  const oldURL=win.location.href;
  win.history.replaceState({...win.history.state,projectRunList:origin},'');
  win.history.pushState({projectRunList:origin},'',href);
  // pushState does not emit the event consumed by the existing hash router.
  win.dispatchEvent(new win.HashChangeEvent('hashchange',{oldURL,newURL:win.location.href}));
}
