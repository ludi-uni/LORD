import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {restrictions} from '../g3b/l1-config.mjs';
import {withCatalogProfile} from './orchestration-cli.mjs';

const maxOutput=4*1024*1024;
const modelId=/^[a-zA-Z0-9][a-zA-Z0-9_./:+@-]*(?:\[[0-9]+[mk]\])?$/i;
const invalid=()=>{throw Error('invalid');};
export function modelRows(rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>4096)invalid();
  const values=new Map();
  for(const row of rows){
    const id=row?.id;
    if(typeof id!=='string'||id.length>120||!modelId.test(id)||id==='constructor'||id==='prototype')invalid();
    const label=typeof row.label==='string'&&row.label.length<=120&&!/[\x00-\x1f\x7f]/.test(row.label)?row.label.trim():'';
    if(!values.has(id))values.set(id,label||id);
  }
  return {ids:[...values.keys()],labels:Object.fromEntries(values)};
}

function json(value){
  try{return JSON.parse(value);}catch{invalid();}
}

export function parseCliModels(id,output){
  if(id==='devin'){
    const {families}=json(output);
    if(!Array.isArray(families))invalid();
    return modelRows(families.flatMap(family=>{
      if(!Array.isArray(family?.variants)||!Array.isArray(family.aliases??[]))invalid();
      return [...family.variants.map(v=>({id:v.model_uid,label:v.label})),
        ...(family.aliases??[]).map(alias=>({id:alias,label:family.family_label}))];
    }));
  }
  if(id==='claude'){
    const frames=output.trim().split(/\r?\n/).map(json);
    const result=frames.find(x=>x.type==='control_response'&&x.response?.request_id==='lord-models')?.response;
    if(result?.subtype!=='success'||!Array.isArray(result.response?.models))invalid();
    return modelRows(result.response.models.filter(m=>m.value!=='default').map(m=>{
      const name=m.description?.split(' · ')[0]??'';
      return {id:m.value,label:/^(Opus|Sonnet|Haiku|Fable) [0-9.]+$/i.test(name)?name:m.displayName};
    }));
  }
  if(id!=='agy'&&id!=='qoder')invalid();
  const text=stripVTControlCharacters(output).trim();
  if(/^[\[{]/.test(text)){
    const value=json(text),rows=Array.isArray(value)?value:value?.models;
    if(!Array.isArray(rows))invalid();
    return modelRows(rows.map(row=>typeof row==='string'?{id:row}:{id:row?.modelID??row?.id??row?.model,label:row?.name}));
  }
  // Accept ID lists and simple tables, never convert arbitrary diagnostic text to options.
  const rows=[];
  for(const line of text.split(/\r?\n/)){
    const s=line.trim();
    if(!s||/^(?:available models|models|model(?: id)?(?:\s{2,}.*)?):?$/i.test(s)||/^[-=|+ ]+$/.test(s))continue;
    const token=s.replace(/^[-*•]\s+/,'').replace(/^\|\s*/,'').split(/\s{2,}|\t|\s*\|\s*/)[0];
    if(!/^(?:[a-z0-9]+[-._:/][a-z0-9._:/+-]+|auto|efficient|quality|performance|ultimate)$/i.test(token))invalid();
    rows.push({id:token});
  }
  return modelRows(rows);
}

function listProcess(binary,args,{cwd,env,signal},input='',codex=false,rpcCalls=null){
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const child=spawn(binary,args,{cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
    let size=0,buffer='',diagnostic='',failure=null,finished=false;
    const rows=[],cursors=new Set(),rpcResults=[];
    let expected=1;
    const stop=reason=>{failure??=reason;child.kill();};
    const abort=()=>stop('timeout');
    signal.addEventListener('abort',abort,{once:true});
    const write=value=>child.stdin.write(JSON.stringify(value)+'\n');
    function page(cursor){
      write({id:++expected,method:'model/list',params:{limit:256,includeHidden:false,...(cursor?{cursor}:{})}});
    }
    function nextRpc(){
      const request=rpcCalls[rpcResults.length];
      if(!request){finished=true;child.stdin.end();return;}
      write({id:++expected,method:request.method,params:request.params});
    }
    function receive(line){
      const packet=json(line);
      if(packet.id==null)return;
      if(packet.method||packet.id!==expected||packet.error||!packet.result||finished)invalid();
      if(expected===1){write({method:'initialized'});if(rpcCalls)nextRpc();else page();return;}
      if(rpcCalls){rpcResults.push(packet.result);nextRpc();return;}
      const {data,nextCursor}=packet.result;
      if(!Array.isArray(data))invalid();
      for(const m of data)if(m.hidden!==true)rows.push({id:m.model??m.id,label:m.displayName});
      if(nextCursor){
        if(typeof nextCursor!=='string'||cursors.has(nextCursor)||cursors.size>=15)invalid();
        cursors.add(nextCursor);page(nextCursor);
      }else{finished=true;child.stdin.end();}
    }
    child.on('error',()=>{failure??='failed';});
    child.stdin.on('error',()=>{if(!finished)stop('failed');});
    for(const stream of [child.stdout,child.stderr]){
      stream.setEncoding('utf8');
      stream.on('data',chunk=>{
        if(failure)return;
        size+=Buffer.byteLength(chunk);
        if(size>maxOutput){stop('invalid');return;}
        if(stream===child.stderr){diagnostic+=chunk;return;}
        buffer+=chunk;
        if(codex){
          const lines=buffer.split('\n');buffer=lines.pop();
          try{for(const line of lines)if(line.trim())receive(line);}catch{stop('invalid');}
        }
      });
    }
    child.on('close',code=>{
      signal.removeEventListener('abort',abort);
      if(failure||code!==0||codex&&!finished){reject(Error(failure??'failed'));return;}
      resolve(codex?(rpcCalls?rpcResults:rows):buffer.trim()||diagnostic.trim());
    });
    if(codex)write({id:1,method:'initialize',params:{clientInfo:{name:'lord-models',version:'1'}}});
    else child.stdin.end(input);
  });
}

const unknownFunding=()=>({state:'unknown',eligible:null,additionalSpend:null,credits:null});
function validModel(value){return typeof value==='string'&&value.length<=120&&modelId.test(value);}
export function fundingMetadata(account,limits){
  if(account?.account?.type!=='chatgpt')return unknownFunding();
  const value=limits?.rateLimitsByLimitId?.codex??limits?.rateLimits;
  const windows=[value?.primary,value?.secondary].filter(window=>window!=null);
  if(!windows.length||!windows.every(window=>Number.isFinite(window?.usedPercent)&&window.usedPercent>=0&&window.usedPercent<=100&&
    Number.isSafeInteger(window.windowDurationMins)&&window.windowDurationMins>0))return unknownFunding();
  const credits=value?.credits;
  if(typeof credits?.hasCredits!=='boolean'||typeof credits?.unlimited!=='boolean')return {state:'unknown',eligible:true,additionalSpend:null,credits:null};
  if(credits.hasCredits||credits.unlimited)return {state:'unknown',eligible:true,additionalSpend:null,credits:true};
  return {state:windows.some(window=>window.usedPercent>=100)?'exhausted':'available',eligible:true,additionalSpend:false,credits:false};
}

export async function readFundingMetadata(binary,args,options){
  const [account,limits]=await listProcess(binary,args,options,'',true,[
    {method:'account/read',params:{refreshToken:false}},{method:'account/rateLimits/read',params:{}}]);
  return fundingMetadata(account,limits);
}

// A fresh account metadata read for the included-only gate. It never starts a
// turn, refreshes credentials, changes settings, or exposes provider replies.
export async function checkCodexFunding({signal,model,mode}={}){
  if(mode!=='included-only'||!validModel(model))return unknownFunding();
  try{
    return await withCatalogProfile('codex',async({binary,env})=>{
      const cwd=await mkdtemp(path.join(tmpdir(),'lord-funding-'));
      const timeout=AbortSignal.timeout(15000),combined=signal?AbortSignal.any([signal,timeout]):timeout;
      try{
        const flags=[...restrictions],index=flags.indexOf('cli_auth_credentials_store="keyring"');
        if(index<1||flags[index-1]!=='-c')return unknownFunding();
        flags.splice(index-1,2);
        return await readFundingMetadata(binary,[...flags,'app-server','--stdio'],
          {cwd,env:{...env,NO_COLOR:'1',DISABLE_AUTOUPDATER:'1'},signal:combined});
      }finally{await rm(cwd,{recursive:true,force:true,maxRetries:2}).catch(()=>{});}
    });
  }catch{return unknownFunding();}
}

export async function discoverModels(id){
  return withCatalogProfile(id,async({binary,home,env,runtime})=>{
    const cwd=await mkdtemp(path.join(tmpdir(),'lord-models-'));
    const options={cwd,env:{...env,NO_COLOR:'1',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},signal:AbortSignal.timeout(15000)};
    try{
      if(id==='codex'){
        const flags=[...restrictions],index=flags.indexOf('cli_auth_credentials_store="keyring"');
        if(index<1||flags[index-1]!=='-c')invalid();
        flags.splice(index-1,2);
        const rows=await listProcess(binary,[...flags,'app-server','--stdio'],options,'',true);
        return {...modelRows(rows),runtime};
      }
      if(id==='claude'){
        const args=['--print','--input-format','stream-json','--output-format','stream-json','--verbose',
          '--safe-mode','--restricted','--tools','','--permission-mode','plan','--permission-prompts','none',
          '--strict-mcp-config','--disable-slash-commands','--no-session-persistence'];
        const handshake={type:'control_request',request_id:'lord-models',request:{subtype:'initialize'}};
        return parseCliModels(id,await listProcess(binary,args,options,JSON.stringify(handshake)+'\n'));
      }
      const help=await listProcess(binary,['--help'],options);
      if(id==='qoder'?!help.includes('--list-models'):!/^\s*models\s+/m.test(help))throw Error('unsupported');
      const args=id==='devin'?['models','list','--format','json','--process-model','in-process']:
        id==='agy'?['models']:['--config-dir',home,'--list-models'];
      return parseCliModels(id,await listProcess(binary,args,options));
    }finally{await rm(cwd,{recursive:true,force:true,maxRetries:2}).catch(()=>{});}
  });
}
