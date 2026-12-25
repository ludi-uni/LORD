import {recordId} from './client.mjs';
import {runGroups} from './run-groups.mjs';

export const projectRunHref=(projectId,runId)=>'#'+new URLSearchParams({project:projectId,run:runId});

export function readProjectRunRoute(params){
  if(!params.has('project')&&!params.has('run'))return null;
  const projectId=params.get('project'),runId=params.get('run');
  if(params.size!==2||!recordId(projectId)||!recordId(runId))return {page:'invalid'};
  return {page:'projects',projectId,runId};
}

export const matchesProjectRun=(record,projectId,runId)=>record?.id===runId&&record?.projectId===projectId;

// Consume the matching navigation only once. Polls must not interrupt reading.
export function focusPendingProjectRun(pending,runId,heading,panel,win=window){
  const intent=pending.current;
  if(!intent||intent.id!==runId||!heading)return;
  pending.current=null;
  if(!intent.align||!panel){heading.focus();return;}
  heading.focus({preventScroll:true});
  // The workspace tabs wrap on narrower screens and stop sticking on mobile.
  const tabs=panel.closest('.project-workspace')?.querySelector('.project-workspace-tabs');
  const sticky=tabs&&win.getComputedStyle(tabs).position==='sticky';
  // Leave room for the return button's focus ring (5px) and subpixel rounding.
  const gap=panel.querySelector(':scope > .return-list')?6:0;
  const previous=panel.style.scrollMarginTop;
  if(sticky||gap)panel.style.scrollMarginTop=(gap+(sticky?Math.ceil(tabs.getBoundingClientRect().height):0))+'px';
  try{panel.scrollIntoView({block:'start',behavior:'instant'});}
  finally{panel.style.scrollMarginTop=previous;}
}

// The home rows arrive after the page. Keep a focus or scroll made meanwhile.
export function focusReturnedRun(href,win=window){
  const {activeElement:at,body}=win.document;
  if(at&&at!==body&&at.tagName!=='MAIN')return;
  Array.from(win.document.querySelectorAll('.home-runs a[href]')).find(a=>a.getAttribute('href')===href)?.focus({preventScroll:win.scrollY>0});
}

export function projectRunListOrigin(state,hash){
  const origin=state?.projectRunList;
  if(typeof origin?.href!=='string'||!origin.href.startsWith('#')||(hash!=='#list'&&hash!==origin.href))return null;
  const run=readProjectRunRoute(new URLSearchParams(origin.href.slice(1)));
  if(!run?.runId||origin.href!==projectRunHref(run.projectId,run.runId)||!origin.view)return null;
  const {query,identity,archived,offset,projectRunOffset=0,runState=''}=origin.view;
  if(typeof query!=='string'||query.length>120||!['','derived','explicit','single'].includes(identity)||typeof archived!=='boolean'||
    ![offset,projectRunOffset].every(value=>Number.isSafeInteger(value)&&value>=0)||runState!==''&&!runGroups.some(([id])=>id===runState))return null;
  return {href:origin.href,view:{query,identity,archived,offset,projectRunOffset,...(runState?{runState}:{})}};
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
