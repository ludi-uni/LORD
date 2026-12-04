import {recordId,requestId} from './client.mjs';

export function detailComposer(conversations,tab,planId,planDialog,preferred,bindingsLoaded){
  if(planId&&(tab===0||tab===1)){
    if(planDialog)return conversations.find(row=>row.id===planDialog);
    if(bindingsLoaded&&conversations.length===1)return conversations[0];
    return undefined;
  }
  return conversations.find(row=>row.id===(preferred??planDialog))??conversations[0];
}

export function systemSpecOrigin(state,hash){
  const href=state?.systemSpec;
  if(hash!=='#system'||typeof href!=='string'||!href.startsWith('#'))return null;
  const params=new URLSearchParams(href.slice(1));
  if(!requestId(params.get('request'))||params.get('tab')!=='1')return null;
  if(params.has('plan')&&!recordId(params.get('plan')))return null;
  return params.size===(params.has('plan')?3:2)?href:null;
}

export function openSystemFromSpec(event,win=window){
  if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
  const target=event.currentTarget.getAttribute('href'),state={systemSpec:win.location.hash};
  if(!systemSpecOrigin(state,target))return;
  event.preventDefault();
  const oldURL=win.location.href;
  win.history.pushState(state,'',target);
  win.dispatchEvent(new win.HashChangeEvent('hashchange',{oldURL,newURL:win.location.href}));
}
