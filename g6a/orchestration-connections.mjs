import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cliCatalog,cliModels,cliAvailable,invokeCli,cliProfile} from './orchestration-cli.mjs';
import {discoverModels,checkCodexFunding} from './cli-models.mjs';
import {attachModelCatalog} from './model-catalog.mjs';

const maxBytes=128*1024;
const boundedText=(v,n)=>typeof v==='string'&&v.trim()&&v.length<=n;
export const connectionId=v=>typeof v==='string'&&/^[a-z][a-z0-9_-]{0,47}$/.test(v);
function endpoint(value){
  const url=new URL(value);
  const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if(url.username||url.password||url.search||url.hash||!(url.protocol==='https:'||local&&url.protocol==='http:'))throw Error('接続先URLを確認してください。');
  return url.href;
}
async function chatCompletion(c,prompt,{signal,onUsage}){
  const key=c.keyEnv&&process.env[c.keyEnv];
  if(c.keyEnv&&!key)throw Error('APIの認証設定を確認してください。');
  const response=await fetch(c.url,{method:'POST',redirect:'error',signal,
    headers:{'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{})},
    body:JSON.stringify({model:c.model,messages:[{role:'user',content:prompt}],max_tokens:c.maxTokens})});
  if(!response.ok){await response.body?.cancel();throw Error('APIが要求を完了できませんでした。');}
  const chunks=[];let size=0;
  for await(const chunk of response.body){
    size+=chunk.length;if(size>maxBytes)throw Error('API応答が上限を超えました。');chunks.push(chunk);
  }
  const data=JSON.parse(Buffer.concat(chunks).toString('utf8')),result=data.choices?.[0];
  if(result?.finish_reason!=='stop'||typeof result.message?.content!=='string')throw Error('API応答が完了していません。');
  onUsage?.({model:data.model,inputTokens:data.usage?.prompt_tokens,outputTokens:data.usage?.completion_tokens,
    cachedInputTokens:data.usage?.prompt_tokens_details?.cached_tokens});
  return result.message.content;
}

// Only the host operator can install executable adapters. Browser input selects registered IDs.
export function buildConnections(extra=[],cliModelCatalog={},{root,discover=discoverModels}={}){
  if(!cliModelCatalog||typeof cliModelCatalog!=='object'||Array.isArray(cliModelCatalog)||Object.keys(cliModelCatalog).some(k=>!Object.hasOwn(cliModels,k)))throw Error('CLIモデル一覧を確認してください。');
  function modelList(values,defaultModel){
    if(!Array.isArray(values)||values.length>256||values.some(v=>!boundedText(v,120)||v!==v.trim()||v.startsWith('-')||/[\u0000-\u001f\u007f]/.test(v)))throw Error('モデル候補を確認してください。');
    if(defaultModel!==null&&!values.includes(defaultModel))throw Error('既定モデルを候補にも登録してください。');
    return [...new Set(values)];
  }
  if(!Array.isArray(extra))throw Error('接続登録は配列で指定してください。');
  const entries=new Map(cliCatalog.map(c=>[c.id,{
    id:c.id,label:c.label,kind:'cli',destination:c.id==='codex'?'OpenAI / Codex':c.destination,legacyDestination:c.destination,
    models:modelList(cliModelCatalog[c.id]??cliModels[c.id],c.id==='codex'?'gpt-6.2-sol':null),defaultModel:c.id==='codex'?'gpt-6.2-sol':null,billing:c.billing??'CLIに設定した契約・利用枠',version:c.version??'1',
    runtimeSerialized:true,available:()=>cliAvailable(c.id),invoke:(prompt,ctx)=>invokeCli(c.id,prompt,ctx)
  }]));
  for(const adapter of entries.values()){
    attachModelCatalog(adapter,{root,configured:Object.hasOwn(cliModelCatalog,adapter.id),discover});
    if(adapter.id==='codex'&&root)adapter.checkFunding=async context=>{
      const {connectionSetup}=await import('./connection-setup.mjs');
      const {lease}=connectionSetup({root}).environment;
      // The subscription probe alone cannot establish the owner's no-overage setting.
      const confirmed=()=>lease.home===cliProfile('codex')&&lease.fundingMode==='included-only'&&lease.noAdditionalSpend===true;
      if(!confirmed())return null;
      const status=await checkCodexFunding(context);
      return confirmed()?status:null;
    };
  }
  for(const c of extra){
    if(!c||!connectionId(c.id)||entries.has(c.id)||!['cli','sdk','api'].includes(c.kind)||
      !['label','destination','billing','version'].every(k=>boundedText(c[k],200)))throw Error('接続ID・送信先・利用条件・設定版を確認してください。');
    const entry={id:c.id,label:c.label,kind:c.kind,destination:c.destination,billing:c.billing,version:c.version,models:modelList(c.models??(c.model?[c.model]:[]),c.model??null),defaultModel:c.model??null};
    if(c.kind==='api'){
      if(!boundedText(c.model,120)||c.keyEnv!==undefined&&!/^[A-Z][A-Z0-9_]{0,127}$/.test(c.keyEnv))throw Error('APIのモデル・認証設定を確認してください。');
      const config={url:endpoint(c.url),model:c.model,keyEnv:c.keyEnv,maxTokens:c.maxTokens??2048};
      if(!Number.isSafeInteger(config.maxTokens)||config.maxTokens<1||config.maxTokens>8192)throw Error('API出力上限を確認してください。');
      entry.legacyDestination=c.destination+' ('+config.url+', '+config.model+')';
      entry.destination=c.destination+' ('+config.url+')';
      entry.version+= '/'+config.maxTokens;
      Object.assign(entry,{available:()=>!config.keyEnv||!!process.env[config.keyEnv],invoke:(p,ctx)=>chatCompletion({...config,model:ctx.model??config.model},p,ctx)});
    }else{
      if(typeof c.invoke!=='function'||typeof c.available!=='function')throw Error('CLI/SDKの接続確認と実行アダプターが必要です。');
      Object.assign(entry,{available:()=>c.available(),invoke:(p,ctx)=>c.invoke(p,ctx)});
    }
    if(c.checkFunding!==undefined){
      if(typeof c.checkFunding!=='function')throw Error('利用枠の確認方法が不正です。');
      entry.checkFunding=context=>c.checkFunding(context);
    }
    entries.set(c.id,entry);
  }
  return entries;
}

async function hostRegistration(root){
  const file=process.env.LORD_ORCHESTRATION_REGISTRATION;
  if(!file)return {entries:buildConnections([],{}, {root}),acceptances:new Map()};
  if(!isAbsolute(file))throw Error('接続登録のファイルには絶対パスを指定してください。');
  const {connections=[],cliModelCatalog,goalAcceptances=[],capabilityMapRoot}=await import(pathToFileURL(file).href);
  if(!Array.isArray(connections))throw Error('接続登録ファイルに connections がありません。');
  const acceptances=indexGoalAcceptances(goalAcceptances);
  return {entries:buildConnections(connections,cliModelCatalog,{root}),acceptances,capabilityMapRoot};
}

export function indexGoalAcceptances(goalAcceptances){
  if(!Array.isArray(goalAcceptances))throw Error('独立検収の登録を確認してください。');
  const acceptances=new Map();
  for(const policy of goalAcceptances){
    if(typeof policy?.projectId!=='string'||!policy.projectId||
      !['prepare','begin','validatePlan','verify','reviewData','bindReview','confirm','intact'].every(key=>typeof policy[key]==='function'))
      throw Error('プロジェクトの検収登録が不正または重複しています。');
    const {projectId,task}=policy,prior=acceptances.get(projectId);
    // Existing opaque registrations own a single project. Never use them as
    // fallbacks for a missing or ambiguous task.
    if(task===undefined&&!prior){acceptances.set(projectId,policy);continue;}
    if(typeof task!=='string'||!task.trim()||task!==task.trim()||Buffer.byteLength(task)>6000||
      (prior&&(!(prior instanceof Map)||prior.has(task))))throw Error('依頼の検収登録が不正または重複しています。');
    const tasks=prior??new Map();
    tasks.set(task,policy);
    acceptances.set(projectId,tasks);
  }
  return acceptances;
}
export async function hostConnections(root){return (await hostRegistration(root)).entries;}

// Invalid owner configuration closes the new routes without taking the existing desk offline.
export async function loadOrchestrationFactory(root){
  const {projectOrchestration,OrchestrationError}=await import('./project-orchestration.mjs');
  try{
    const {entries,acceptances,capabilityMapRoot}=await hostRegistration(root);
    const catalog=capabilityMapRoot===undefined?null:
      (await import('./capability-map.mjs')).loadCapabilityMap(capabilityMapRoot);
    return c=>projectOrchestration(c,entries,undefined,undefined,undefined,acceptances,catalog);
  }catch{
    console.error('LORD: プロジェクトの接続登録を読み込めません。管理者が設定を確認してください。');
    const unavailable=()=>{throw new OrchestrationError('ホストの接続登録を読み込めません。管理者が設定を確認してください。');};
    return c=>({...projectOrchestration(c,new Map()),catalog:unavailable,registerConnection:unavailable,registerProject:unavailable,listFolders:unavailable,setFolder:unavailable,setRouting:unavailable,setModels:unavailable,prepare:unavailable,approve:unavailable});
  }
}
