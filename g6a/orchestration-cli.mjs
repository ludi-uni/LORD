import {spawn} from 'node:child_process';
import {stat,writeFile,realpath,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

import {restrictions} from '../g3b/l1-config.mjs';
import {withNormalDevinWorkspace} from './normal-devin-workspace.mjs';
import {resolveCodexRuntime} from './codex-runtime.mjs';
import {invokeCodexReview} from './codex-review-transport.mjs';

export const cliCatalog=[
  {id:'codex',label:'Codex',command:'codex',destination:'OpenAI / Codex (gpt-6.2-sol)'},
  {id:'claude',label:'Claude Code',command:'claude',destination:'Anthropic / Claude Code'},
  {id:'devin',label:'Devin',command:'devin',destination:'Cognition / Devin CLI'},
  {id:'agy',label:'agy',command:'agy',destination:'Google / Antigravity CLI'},
  {id:'qoder',label:'Qoder',command:'qodercli',destination:'Qoder / Qoder CLI'}
].map(c=>({...c,kind:'cli',version:'1',billing:'このCLIに設定した契約・利用枠'}));
// Suggested identifiers. Provider aliases and account entitlements are resolved by the native CLI.
export const cliModels={
  codex:['gpt-6.2-sol','gpt-6.2-astra','gpt-6.1-terra','gpt-6.1-sol','gpt-6-astra','gpt-6-sol','gpt-6-luna','gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna'],
  claude:['sonnet','opus','haiku','fable'],
  devin:['swe-2-1','swe-2-medium','swe-2-high','swe-2-max','swe-2-medium-lightning','swe-2-high-lightning','swe-2-max-lightning','claude-sonnet-4','claude-opus-4.6','opus','codex'],
  agy:['gemini-4-neon-high','gemini-4-neon-medium','gemini-4-carbon-medium','gemini-4-hydrogen-medium','gemini-3.8-flash-medium'],
  qoder:['auto','efficient']
};
const entries=new Map(cliCatalog.map(c=>[c.id,c]));
// Native CLIs share an on-disk profile per provider. One LORD process may run
// separate providers concurrently, but must never have two calls mutate one
// provider profile at once.
const runtimeQueues=new Map();
function runtimeKey(home){const value=path.resolve(home);return process.platform==='win32'?value.toLowerCase():value;}
function acquireRuntime(key,signal){
  signal?.throwIfAborted();
  let queue=runtimeQueues.get(key);if(!queue){queue={busy:false,waiting:[]};runtimeQueues.set(key,queue);}
  return new Promise((resolve,reject)=>{
    const entry={resolve,reject,signal,onAbort:null};
    const remove=()=>{const index=queue.waiting.indexOf(entry);if(index>=0)queue.waiting.splice(index,1);};
    entry.onAbort=()=>{remove();reject(signal.reason??Error('CLIの開始前に取り消されました。'));};
    if(signal)signal.addEventListener('abort',entry.onAbort,{once:true});
    queue.waiting.push(entry);
    const next=()=>{
      if(queue.busy)return;const current=queue.waiting.shift();
      if(!current){runtimeQueues.delete(key);return;}
      queue.busy=true;if(current.signal)current.signal.removeEventListener('abort',current.onAbort);
      current.resolve(()=>{if(!queue.busy)return;queue.busy=false;next();});
    };
    next();
  });
}
export function cliProfile(id,env=process.env){
  if(!entries.has(id))return null;
  const configured=env['LORD_CLI_'+id.toUpperCase()+'_CONFIG_DIR'];
  if(configured)return path.isAbsolute(configured)?configured:null;
  if(id==='codex'){
    const root=env.LORD_PHASE1_ROOT||(env.LOCALAPPDATA&&path.join(env.LOCALAPPDATA,'LORD-Phase1'));
    return root&&path.isAbsolute(root)?path.join(root,'codex-home'):null;
  }
  return env.LOCALAPPDATA&&path.isAbsolute(env.LOCALAPPDATA)?path.join(env.LOCALAPPDATA,'LORD','orchestration','profiles',id):null;
}
export async function resolveCliPath(id,{env=process.env}={}){
  if(!entries.has(id))return null;
  const fixed=env['LORD_CLI_'+id.toUpperCase()+'_PATH'];
  const name=entries.get(id).command+(process.platform==='win32'?'.exe':'');
  const candidates=fixed?[fixed]:String(env.PATH??env.Path??'').split(path.delimiter).filter(path.isAbsolute).map(p=>path.join(p,name));
  for(const candidate of candidates){
    if(!path.isAbsolute(candidate)||process.platform==='win32'&&path.extname(candidate).toLowerCase()!=='.exe')continue;
    try{if((await stat(candidate)).isFile())return candidate;}catch{}
  }
  return null;
}
async function configuration(id,env){
  const home=cliProfile(id,env);
  if(!home||!path.isAbsolute(home)||!(await stat(home)).isDirectory())return null;
  if(id==='codex'){
    const canonical=await realpath(home);
    if(path.relative(home,canonical)!=='')return null;
    for(const other of [env.CODEX_HOME,env.USERPROFILE&&path.join(env.USERPROFILE,'.codex')].filter(Boolean)){
      const a=path.relative(other,canonical),b=path.relative(canonical,other);
      const overlaps=rel=>!rel||!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep);
      if(overlaps(a)||overlaps(b))return null;
    }
  }
  const binary=await resolveCliPath(id,{env});return binary?{home,binary}:null;
}
export async function cliAvailable(id,{env=process.env}={}){
  try{return entries.has(id)&&!!await configuration(id,env);}catch{return false;}
}

async function projectRuntime(id,config,{refresh=false,signal}={}){
  const env=childEnvironment(id,config.home);
  if(id!=='codex')return {...config,env};
  const resolved=await resolveCodexRuntime(config.binary,env,{fixed:!!process.env.LORD_CLI_CODEX_PATH,refresh,signal});
  return {...resolved,home:config.home,env};
}

// Metadata reads use the same executable, dedicated home and per-profile
// serialization as inference. Never queue a catalog check behind a running turn.
export async function withCatalogProfile(id,read){
  const config=await configuration(id,process.env).catch(()=>null);
  if(!config)throw Error('unavailable');
  const key=runtimeKey(config.home);
  if(runtimeQueues.has(key))throw Error('busy');
  const release=await acquireRuntime(key);
  try{return await read(await projectRuntime(id,config,{refresh:true}));}
  finally{release();}
}
const denyDevin=['read','edit','grep','glob','exec','Read(/**)','Write(/**)','Fetch(https://*/*)','Fetch(http://*/*)','mcp__*'];
const denyAgy=['read_file','write_file','read_url','execute_url','command','mcp'].map(action=>action+'(*)');
export async function cliRequest(id,prompt,cwd,home,model=null,qualificationCall=null,callSessionId=null,diagnostic=false,structuredUsage=false,independentReview=false){
  if(model!==null&&(typeof model!=='string'||!model||model.startsWith('-')||model.trim()!==model||/[\u0000-\u001f\u007f]/.test(model)))throw Error('モデル名を確認してください。');
  const selection=model===null?[]:['--model',model];
  if(id==='codex'){
    // Keep the dedicated home's normal ChatGPT credential store, as connection-setup does.
    const flags=[...restrictions],at=flags.indexOf('cli_auth_credentials_store="keyring"');
    if(at<1||flags[at-1]!=='-c')throw Error('Codexの設定を確認してください。');
    flags.splice(at-1,2);
    if(independentReview)return {reviewFlags:flags,model:model??'gpt-6.2-sol'};
    return {args:['exec','--ephemeral','--ignore-user-config','--ignore-rules','--skip-git-repo-check',...(structuredUsage?['--json']:[]),
      ...flags,'-c','model_provider="openai"','--model',model??'gpt-6.2-sol','--color','never','-'],input:prompt};
  }
  if(id==='claude')return {args:[...selection,...(diagnostic?['--session-id',callSessionId??randomUUID()]:[]),'--print','--output-format',diagnostic?'json':'text','--input-format','text','--safe-mode','--restricted','--tools','','--permission-mode','plan','--permission-prompts','none','--strict-mcp-config','--disable-slash-commands','--no-session-persistence'],input:prompt};
  if(id==='qoder')return {args:[...selection,'--config-dir',home,'--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--permission-mode','dont_ask','--no-session-persistence','--tools','','--print','--input-format','text','--output-format','text'],input:prompt};
  if(id==='agy')return {args:[...selection,'--mode','plan','--disable-slash-commands','--settings',JSON.stringify({permissions:{deny:denyAgy}}),'--input-format','stream-json','--output-format','stream-json'],input:JSON.stringify({event:'user',message:{content:prompt}})+'\n'};
  if(id==='devin'){
    if(qualificationCall!==null&&(![1,2].includes(qualificationCall)||model!=='swe-2-medium'))throw Error('合成試験の呼び出し条件を確認してください。');
    const privateDir=qualificationCall===null?await mkdtemp(path.join(tmpdir(),'lord-devin-request-')):cwd;
    const suffix=qualificationCall===null?'':'-'+qualificationCall;
    const file=path.join(privateDir,'task'+suffix+'.txt'),config=path.join(privateDir,'devin'+suffix+'.json');
    const imports=['agents_standard','cursor','windsurf','claude','copilot','codex','kiro','opencode','zed','cloud'];
    try{
      await writeFile(config,JSON.stringify({version:1,subagents_enabled:false,permission_mode:'auto',permissions:{deny:denyDevin},read_config_from:Object.fromEntries(imports.map(k=>[k,false]))}),{flag:'wx',mode:0o600});
      await writeFile(file,prompt,{flag:'wx',mode:0o600});
      return {args:[...selection,'--config',config,'--process-model','in-process','--respect-workspace-trust','true','--prompt-file',file,'--print'],input:'',cleanup:qualificationCall===null?()=>rm(privateDir,{recursive:true,force:true}):undefined};
    }catch(error){
      if(qualificationCall===null)await rm(privateDir,{recursive:true,force:true});
      throw error;
    }
  }
  throw Error('未登録のCLIです。');
}
export function cliResult(id,text,{diagnostic=false}={}){
  if(id==='claude'&&diagnostic)return parseClaudeResult(text).text;
  if(id!=='agy')return text;
  const results=text.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line)).filter(x=>x.event==='result');
  if(results.length!==1||results[0].result?.status!=='SUCCESS'||typeof results[0].result.response!=='string')throw Error('agyの完了結果を確認できません。');
  return results[0].result.response;
}
function safeNumber(value){return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined;}
export function parseClaudeResult(text,expectedSessionId=null){
  let value;try{value=JSON.parse(text);}catch{throw Error('Claudeの構造化完了結果を確認できません。');}
  if(!value||value.type!=='result'||value.subtype!=='success'||value.is_error===true||typeof value.result!=='string'||!value.result.trim()||expectedSessionId&&value.session_id!==expectedSessionId)throw Error('Claudeの構造化完了結果を確認できません。');
  const usage={};
  if(value.usage&&typeof value.usage==='object')for(const key of ['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens']){const n=safeNumber(value.usage[key]);if(n!==undefined)usage[key]=n;}
  const model=typeof value.model==='string'&&/^[\w.-]{1,100}$/.test(value.model)?value.model:undefined;
  const sessionId=typeof value.session_id==='string'&&/^[\w-]{1,128}$/.test(value.session_id)?value.session_id:undefined;
  const providerReportedCostUsdEstimate=safeNumber(value.total_cost_usd);
  return {text:value.result,diagnostic:{receivedStructuredFinalResult:true,...(sessionId?{providerSessionId:sessionId}:{}),...(model?{providerModel:model}:{}),...(Object.keys(usage).length?{providerUsage:usage}:{}),...(providerReportedCostUsdEstimate!==undefined?{providerReportedCostUsdEstimate,providerCostLabel:'provider-reported estimate; not verified billed amount'}:{})}};
}
export function parseCodexExecResult(text){
  let rows;try{rows=text.split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));}catch{throw Error('Codexの構造化完了結果を確認できません。');}
  if(!rows.length||rows.at(-1)?.type!=='turn.completed'||rows.filter(row=>row?.type==='turn.completed').length!==1||
    rows.some(row=>typeof row?.type!=='string'||/failed|error/i.test(row.type)))throw Error('Codexの構造化完了結果を確認できません。');
  const messages=rows.filter(row=>row.type==='item.completed'&&row.item?.type==='agent_message');
  const last=messages.at(-1)?.item;
  // Older clients omit phase. Never take an unlabelled multi-message stream
  // or a partial answer as the response to an approved operation.
  if(typeof last?.text!=='string'||!last.text.trim()||
    !(messages.length===1&&last.phase==null||last.phase==='final_answer'&&
      messages.slice(0,-1).every(row=>['commentary','partial_answer'].includes(row.item.phase))))
    throw Error('Codexの構造化完了結果を確認できません。');
  const usage=rows.at(-1).usage,read=key=>safeNumber(usage?.[key]);
  return {text:last.text,usage:{inputTokens:read('input_tokens'),outputTokens:read('output_tokens'),cachedInputTokens:read('cached_input_tokens')}};
}
function usageReport(onUsage,value){
  if(typeof onUsage!=='function')return;
  const report={};for(const key of ['model','inputTokens','outputTokens','cachedInputTokens','estimatedUSD'])if(value[key]!==undefined)report[key]=value[key];
  try{onUsage(report);}catch{/* Observation cannot change a completed dispatch. */}
}
export function childEnvironment(id,home){
  const env={};
  for(const name of ['SystemRoot','WINDIR','PATH','TEMP','TMP','ComSpec','LANG'])if(process.env[name])env[name]=process.env[name];
  Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:path.join(home,'AppData','Roaming'),LOCALAPPDATA:path.join(home,'AppData','Local'),XDG_CONFIG_HOME:path.join(home,'.config')});
  if(id==='codex')env.CODEX_HOME=home;
  if(id==='claude')env.CLAUDE_CONFIG_DIR=home;
  return env;
}
export async function invokeCli(id,prompt,{cwd,signal,model,qualificationCall=null,normalProjectId,normalWorkspaceIdentity,onDiagnostic,onUsage,onBeforeContact,onContact,spawnProcess=spawn,independentReview=false}={}){
  const normalWorkspace=normalProjectId!==undefined;
  if(!entries.has(id)||(!normalWorkspace&&!path.isAbsolute(cwd))||normalWorkspace&&(id!=='devin'||qualificationCall!==null||!normalWorkspaceIdentity)||typeof prompt!=='string'||!prompt.trim())throw Error('CLIの要求を確認してください。');
  signal?.throwIfAborted();
  const config=await configuration(id,process.env);if(!config)throw Error('CLIの登録と専用の認証設定を確認してください。');
  const run=async workingDirectory=>{
    const {binary,env}=await projectRuntime(id,config,{signal});
    const structuredUsage=typeof onUsage==='function';
    const claudeDiagnostic=id==='claude'&&typeof onDiagnostic==='function';
    const claudeStructured=id==='claude'&&(claudeDiagnostic||structuredUsage);
    const claudeSessionId=claudeStructured?randomUUID():null;
    const request=await cliRequest(id,prompt,workingDirectory,config.home,model,qualificationCall,claudeSessionId,claudeStructured,structuredUsage,independentReview);
    if(request.reviewFlags)return invokeCodexReview({binary,flags:request.reviewFlags,cwd:workingDirectory,env,signal,
      model:request.model,prompt,onBeforeContact,onContact,spawnProcess,onUsage:usage=>usageReport(onUsage,usage)});
    try{
      const {args,input}=request;
      // The caller rechecks approval immediately after it owns the shared
      // profile and before a child is created. A revoked queued request never
      // reaches the native CLI. Once this point passes, conservatively record
      // that dispatch might happen, including a synchronous spawn failure.
      signal?.throwIfAborted();onBeforeContact?.();signal?.throwIfAborted();onContact?.();
      const output=await new Promise((resolve,reject)=>{
        const child=spawnProcess(binary,args,{cwd:workingDirectory,env,signal,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
        let report=()=>{};
        const abortOutcome=()=>signal?.aborted?(signal.reason?.name==='TimeoutError'?'timeout':'abort'):null;
        const onAbort=()=>{report({event:'aborted',localOutcome:abortOutcome()??'abort',receivedStructuredFinalResult:false});};
        if(signal){if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true});}
        const startedAt=new Date().toISOString();
        report=detail=>{try{if(claudeDiagnostic)onDiagnostic({provider:'claude',startedAt,localPid:child.pid??null,...detail});}catch{}};
        report({event:'started',...(claudeSessionId?{providerSessionId:claudeSessionId}:{}),receivedStructuredFinalResult:false});
        const chunks=[];let bytes=0,overflow=false;
        child.stdout.on('data',chunk=>{bytes+=chunk.length;if(bytes<=1048576)chunks.push(chunk);else if(!overflow){overflow=true;child.kill();}});
        child.stderr.resume(); // CLI diagnostics can contain prompts and credentials.
        let processError=null;
        child.stdin.on('error',()=>{});child.once('error',error=>{processError=error;if(signal)signal.removeEventListener('abort',onAbort);report({event:'process-error',localOutcome:abortOutcome()??'spawn-error',receivedStructuredFinalResult:false});});
        child.once('close',(code,closeSignal)=>{
          if(signal)signal.removeEventListener('abort',onAbort);
          const localOutcome=abortOutcome()??(overflow?'output-limit':'close');
          if(code!==0||overflow||processError){report({event:'closed',localOutcome,exitCode:code??null,closeSignal:closeSignal??null,receivedStructuredFinalResult:false});reject(Error('CLIが正常終了しませんでした。'));return;}
          const result=Buffer.concat(chunks).toString('utf8');
          if(claudeStructured){
            try{const parsed=parseClaudeResult(result,claudeSessionId);report({event:'closed',localOutcome,exitCode:code,closeSignal:closeSignal??null,...parsed.diagnostic});resolve(result);}
            catch{report({event:'closed',localOutcome,exitCode:code,closeSignal:closeSignal??null,receivedStructuredFinalResult:false});reject(Error('CLIが正常終了しませんでした。'));}
          }else resolve(result);
        });
        try{signal?.throwIfAborted();child.stdin.end(input);}catch(error){child.kill();}
      });
      if(id==='codex'&&structuredUsage){const parsed=parseCodexExecResult(output);usageReport(onUsage,{model:undefined,...parsed.usage});return parsed.text;}
      if(id==='claude'&&claudeStructured){
        const parsed=parseClaudeResult(output,claudeSessionId),usage=parsed.diagnostic.providerUsage??{};
        usageReport(onUsage,{model:parsed.diagnostic.providerModel,inputTokens:usage.input_tokens,outputTokens:usage.output_tokens,
          cachedInputTokens:usage.cache_read_input_tokens,estimatedUSD:parsed.diagnostic.providerReportedCostUsdEstimate});
        return parsed.text;
      }
      return cliResult(id,output,{diagnostic:false});
    }finally{await request.cleanup?.();}
  };
  const release=await acquireRuntime(runtimeKey(config.home),signal);
  try{
    signal?.throwIfAborted();
    if(normalWorkspace)return await withNormalDevinWorkspace(normalProjectId,normalWorkspaceIdentity,({cwd:workspace})=>run(workspace));
    return await run(cwd);
  }finally{release();}
}
