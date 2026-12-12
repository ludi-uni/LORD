import {recordId,requestId} from './client.mjs';

const previewFor=text=>{
  const characters=Array.from(text.trim().replace(/\s+/gu,' '));
  return characters.length>48?characters.slice(0,48).join('')+'…':characters.join('');
};

export function localDraftRows(drafts,resultFor,dialogs){
  if(!drafts||typeof drafts!=='object'||Array.isArray(drafts)||typeof resultFor!=='function')return [];
  const available=new Set(Array.isArray(dialogs)?dialogs.filter(dialog=>dialog&&typeof dialog==='object'&&recordId(dialog.id)).map(dialog=>dialog.id):[]);
  const rows=[];
  for(const [id,text] of Object.entries(drafts)){
    if(typeof text!=='string'||!text.trim()||(id!=='new'&&(!recordId(id)||!available.has(id))))continue;
    try{if(resultFor(id)!=null)continue;}catch{continue;}
    rows.push({id,preview:previewFor(text)});
  }
  const newIndex=rows.findIndex(row=>row.id==='new');
  if(newIndex>0)rows.unshift(rows.splice(newIndex,1)[0]);
  return rows;
}

export async function resolveLocalDraft(id,signal,read){
  if(id==='new'||!recordId(id)||typeof read!=='function')throw new TypeError('Invalid local draft');
  const resolved=await read('request-for-dialog/'+id,'resolved',signal);
  if(!requestId(resolved?.id))throw new TypeError('Invalid resolved request');
  return resolved.id;
}

// A request may contain several conversations. Never fall back to its first one.
export function matchesDraftRequest(request,expectedId,dialog){
  return requestId(expectedId)&&request?.id===expectedId&&dialog!=='new'&&recordId(dialog)&&
    Array.isArray(request.conversations)&&request.conversations.some(row=>row?.id===dialog);
}
