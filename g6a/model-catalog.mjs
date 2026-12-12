import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {cliProfile} from './orchestration-cli.mjs';
import {modelRows} from './cli-models.mjs';

const errors=new Set(['failed','invalid','busy','timeout','unavailable','unsupported']);
const validTime=value=>Number.isSafeInteger(value)&&value>0&&Number.isFinite(new Date(value).getTime());

export function modelChanges(before,after){
  const prior=new Set(before.ids),current=new Set(after.ids);
  return {
    added:after.ids.filter(id=>!prior.has(id)),
    removed:before.ids.filter(id=>!current.has(id)),
    updated:after.ids.filter(id=>prior.has(id)&&before.labels[id]!==undefined&&before.labels[id]!==after.labels[id]),
    previousLabels:Object.fromEntries(before.ids.filter(id=>before.labels[id]&&before.labels[id]!==after.labels[id]).map(id=>[id,before.labels[id]])),
  };
}

// Store validated identifiers and display labels only, scoped to this LORD data
// root and the configured CLI profile. Never store subprocess output or tokens.
function cacheFile(root,id){
  const home=cliProfile(id);
  if(!root||!home)return null;
  const binding=createHash('sha256').update(home).digest('hex').slice(0,20);
  return path.join(root,`cli-models-${id}-${binding}.json`);
}
function readCache(file){
  try{
    const info=fs.lstatSync(file);
    if(!info.isFile()||info.nlink!==1||info.size>4*1024*1024)return;
    const value=JSON.parse(fs.readFileSync(file,'utf8'));
    if(value.version!==1||!validTime(value.fetchedAt))return;
    return {...modelRows(value.rows),fetchedAt:value.fetchedAt};
  }catch{return undefined;}
}
function saveCache(file,observed){
  if(!file)return false;
  const temp=file+'.'+randomUUID()+'.tmp';
  try{
    const rows=observed.ids.map(id=>({id,label:observed.labels[id]}));
    fs.writeFileSync(temp,JSON.stringify({version:1,rows,fetchedAt:observed.fetchedAt}),{flag:'wx',mode:0o600});
    fs.renameSync(temp,file);
    return true;
  }catch{
    try{fs.unlinkSync(temp);}catch{}
    return false;
  }
}

export function attachModelCatalog(adapter,{root,configured,discover,clock=Date.now}){
  const file=cacheFile(root,adapter.id);
  const original=adapter.models;
  let previous=readCache(file);
  let diff={added:[],removed:[],updated:[],previousLabels:{}};
  function publish(source,checkedAt,error=null,cached=true){
    // Explicit operator lists remain authoritative even after a successful read.
    if(previous&&!configured)adapter.models=previous.ids;
    adapter.modelCatalog={
      source:configured?'configured':source,checkedAt,fetchedAt:previous?.fetchedAt??null,
      observed:previous?.ids??[],labels:previous?.labels??{},error,cached,...diff,
    };
  }
  publish(previous?'cache':'bundled',previous?.fetchedAt??null);
  let pending;
  async function refresh(){
    try{
      const result=await discover(adapter.id);
      const observed={...result,fetchedAt:clock()};
      diff=modelChanges(previous??{ids:original,labels:{}},observed);
      previous=observed;
      publish('cli',observed.fetchedAt,null,saveCache(file,observed));
    }catch(error){
      const code=error?.name==='TimeoutError'?'timeout':errors.has(error?.message)?error.message:'failed';
      publish(previous?'cache':'bundled',clock(),code,adapter.modelCatalog.cached);
    }
  }
  adapter.refreshModels=()=>{
    if(!pending)pending=refresh().finally(()=>{pending=null;});
    return pending;
  };
  return adapter;
}
