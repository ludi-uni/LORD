// Dev-only Codex app-server runner for the two explicitly approved bgdesk tools.
// It does not accept a prompt, provider, model, CLI path, shell command, or MCP config.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {bindWindowsWorkspaceJob} from './windows-workspace-job.mjs';
import {openWorkspaceProcess} from './workspace-process.mjs';

const executableLauncher=()=>path.join(process.env.LOCALAPPDATA??'', 'Programs','OpenAI','Codex','bin','codex.exe');
const qualifiedRelease=()=>path.join(process.env.USERPROFILE??'', '.codex','packages','standalone','releases','0.171.0-x86_64-pc-windows-msvc','bin','codex.exe');
const expectedSha256='cefea4ffee1fff04983a99c0dda99944d8b380e891e740a28b32f4b815a6e0b7';
const modelId='gpt-6.2-sol';
const protocolClient='lord-trusted-bgdesk';
const maxLineBytes=1024*1024;
const maxToolCalls=32;
const maxToolTextBytes=8192;
const powershellPath=()=>path.join(process.env.SystemRoot??process.env.WINDIR??'', 'System32','WindowsPowerShell','v1.0','powershell.exe');
const schema=()=>({type:'object',properties:{},required:[],additionalProperties:false});

export const bgdeskDynamicTools=Object.freeze([
  Object.freeze({name:'bg_observe',description:'Read the currently authorized background desk observation. Takes no arguments.',inputSchema:schema()}),
  Object.freeze({name:'bg_mark',description:'Record the currently authorized background desk mark. Takes no arguments.',inputSchema:schema()})
]);

export class TrustedCodexGateError extends Error {
  constructor(code){super(code);this.name='TrustedCodexGateError';this.code=code;}
}
const fail=code=>{throw new TrustedCodexGateError(code)};
const isRecord=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exactEmpty=v=>isRecord(v)&&Object.keys(v).length===0;
const digest=b=>createHash('sha256').update(b).digest('hex');
const inside=(root,child)=>{const rel=path.relative(root,child);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};
const canonicalDirectory=p=>{
  if(typeof p!=='string'||!path.isAbsolute(p))fail('path-invalid');
  let real;try{real=fs.realpathSync(p)}catch{fail('path-unavailable')}
  if(real!==p||!fs.statSync(p).isDirectory())fail('path-not-canonical-directory');
  return real;
};
const emptyDirectory=p=>{try{return fs.readdirSync(p).length===0}catch{return false}};
const safeSkill=v=>isRecord(v)&&Object.keys(v).sort().join(',')==='sha256,text'&&typeof v.text==='string'&&Buffer.byteLength(v.text)<=16384&&/^[a-f0-9]{64}$/.test(v.sha256)&&digest(Buffer.from(v.text,'utf8'))===v.sha256;
const restrictedArgs=[
  '-c','windows.sandbox=mxc',
  '-c','default_permissions="lord_bgdesk_read"',
  '-c','permissions.lord_bgdesk_read={filesystem={":minimal"="read",":workspace_roots"={"."="read"}},network={enabled=false}}',
  '-c','forced_login_method="chatgpt"',
  '-c','cli_auth_credentials_store="keyring"',
  '-c','project_doc_max_bytes=0',
  '-c','agents.enabled=false',
  '-c','skills.bundled.enabled=false',
  '-c','skills.include_instructions=false',
  '-c','web_search="disabled"',
  '-c','approval_policy="never"',
  '-c','shell_environment_policy.inherit="none"',
  '-c','history.persistence="none"',
  '-c','model_provider="openai"',
  '--enable','skip_host_skill_discovery',
  ...['hooks','plugins','remote_plugin','apps','browser_use','in_app_browser','computer_use','memories','multi_agent_v2','shell_tool','shell_snapshot','skill_search','code_mode','goals','view_image','image_generation','sleep_tool','request_permissions_tool','unified_exec','unified_exec_tty'].flatMap(k=>['--disable',k]),
];
const invocationArgs=restrictedArgs;

function validateInput({cwd,home,proofRoot,deadline,signal,onTool,beforeTurn,skill,preflightOnly}){
  cwd=canonicalDirectory(cwd);home=canonicalDirectory(home);proofRoot=canonicalDirectory(proofRoot);
  if(cwd===home||inside(cwd,home)||inside(home,cwd)||inside(proofRoot,cwd)||inside(proofRoot,home)||inside(cwd,proofRoot)||inside(home,proofRoot))fail('paths-overlap');
  if(!emptyDirectory(cwd))fail('workspace-not-empty');
  // A dedicated home may contain only Codex's own auth record. Config, sessions,
  // rules, skills, plugins, and project material must never be inherited.
  let homeEntries;try{homeEntries=fs.readdirSync(home)}catch{fail('home-unavailable')}
  if(homeEntries.some(n=>n!=='auth.json'))fail('home-not-isolated');
  if(homeEntries.includes('auth.json')){
    try{const st=fs.lstatSync(path.join(home,'auth.json'));if(!st.isFile()||st.isSymbolicLink()||st.size>128*1024)fail('home-not-isolated')}catch{fail('home-not-isolated')}
  }
  if(!Number.isSafeInteger(deadline)||deadline<=Date.now()||deadline-Date.now()>300000)fail('deadline-invalid');
  if(signal!==undefined&&(!signal||typeof signal.addEventListener!=='function'))fail('abort-signal-invalid');
  if(typeof onTool!=='function')fail('tool-callback-required');
  if(!preflightOnly&&typeof beforeTurn!=='function')fail('before-turn-required');
  if(!safeSkill(skill))fail('skill-invalid');
  return {cwd,home,proofRoot,deadline,signal,onTool,beforeTurn,skill,preflightOnly:preflightOnly===true};
}

function envFor(home){
  const dirs={local:path.join(home,'AppData','Local'),roaming:path.join(home,'AppData','Roaming'),temp:path.join(home,'temp')};
  for(const p of Object.values(dirs))fs.mkdirSync(p,{recursive:true});
  const systemRoot=process.env.SystemRoot??process.env.WINDIR;
  if(!systemRoot||!path.isAbsolute(systemRoot))fail('windows-runtime-unavailable');
  return {SystemRoot:systemRoot,WINDIR:systemRoot,PATH:path.join(systemRoot,'System32'),TEMP:dirs.temp,TMP:dirs.temp,USERPROFILE:home,LOCALAPPDATA:dirs.local,APPDATA:dirs.roaming,CODEX_HOME:home};
}
function requireNoCustomSources(config){
  if(!isRecord(config)||config.default_permissions!=='lord_bgdesk_read'||config.approval_policy!=='never')fail('permissions-unconfirmed');
  const p=config.permissions?.lord_bgdesk_read;
  if(!isRecord(p)||p.filesystem?.[':minimal']!=='read'||p.filesystem?.[':workspace_roots']?.['.']!=='read'||p.network?.enabled!==false)fail('filesystem-or-network-policy-unconfirmed');
  if(config.features?.shell_tool!==false||config.skills?.bundled?.enabled===true||config.agents?.enabled===true)fail('tool-policy-unconfirmed');
  for(const [,server] of Object.entries(config.mcp_servers??{}))if(server?.enabled!==false)fail('mcp-not-disabled');
}
function accountGate(account,quota,models){
  if(account?.account?.type!=='chatgpt')return {ok:false,reason:'chatgpt-auth-unconfirmed'};
  const limits=quota?.rateLimitsByLimitId?.codex??quota?.rateLimits;
  const windows=[limits?.primary,limits?.secondary].filter(Boolean);
  if(!windows.length||!windows.every(w=>Number.isFinite(w.usedPercent)&&w.usedPercent>=0&&w.usedPercent<100))return {ok:false,reason:'included-quota-unknown-or-exhausted'};
  const credits=limits?.credits;
  if(credits?.unlimited!==false||credits?.hasCredits!==false)return {ok:false,reason:'credits-present-or-unknown'};
  const rows=Array.isArray(models?.data)?models.data:Array.isArray(models?.models)?models.models:null;
  const m=rows?.find(x=>x.id===modelId);
  if(!m)return {ok:false,reason:'model-unavailable'};
  const imageSupport=m.supportsImages===true||m.supports_images===true||m.inputModalities?.includes('image')===true||m.input_modalities?.includes('image')===true||m.modalities?.input?.includes('image')===true||m.properties?.inputFormat?.supportsImage===true;
  if(!imageSupport)return {ok:false,reason:'model-image-support-unknown'};
  return {ok:true,reason:null};
}
function dynamicCall(params,{threadId,turnId,seen}){
  if(!isRecord(params)||params.threadId!==threadId||params.turnId!==turnId||typeof params.callId!=='string'||params.callId.length<1||params.callId.length>200||seen.has(params.callId))fail('tool-call-identity-invalid');
  if(params.namespace!==undefined&&params.namespace!==''&&params.namespace!=='functions')fail('tool-namespace-unapproved');
  if(!['bg_observe','bg_mark'].includes(params.tool)||!exactEmpty(params.arguments))fail('tool-call-unapproved');
  if(seen.size>=maxToolCalls)fail('tool-call-limit');
  seen.add(params.callId);return params.tool;
}
function safeToolResult(v){
  if(!isRecord(v)||v.success!==true||!Array.isArray(v.contentItems)||v.contentItems.length>8)fail('tool-result-invalid');
  const contentItems=v.contentItems.map(x=>{
    if(!isRecord(x))fail('tool-result-invalid');
    if(x.type==='inputText'&&Object.keys(x).sort().join(',')==='text,type'&&typeof x.text==='string'&&Buffer.byteLength(x.text)<=maxToolTextBytes)return {type:'inputText',text:x.text};
    if(x.type==='inputImage'&&Object.keys(x).sort().join(',')==='imageUrl,type'&&typeof x.imageUrl==='string'){
      const match=x.imageUrl.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]*={0,2})$/);
      if(!match||Buffer.from(match[1],'base64').byteLength>2*1024*1024)fail('tool-result-invalid');
      return {type:'inputImage',imageUrl:x.imageUrl};
    }
    fail('tool-result-invalid');
  });
  return {contentItems,success:true};
}
export function validateBgdeskDynamicCall(params,identity){return dynamicCall(params,identity)}
export function validateBgdeskToolResult(result){return safeToolResult(result)}

async function runBounded(exe,args,options,{proofRoot,powershell,deadline,signal}){
  const job=bindWindowsWorkspaceJob({exe,args,options},{proofRoot,powershell,deadline});
  const proc=openWorkspaceProcess(job.launch.exe,job.launch.args,job.launch.options,{deadline});
  let stdout='',overflow=false;
  proc.child.stdout.setEncoding('utf8');
  proc.child.stdout.on('data',chunk=>{stdout+=chunk;if(Buffer.byteLength(stdout)>maxLineBytes){overflow=true;job.requestStop()}});
  const abort=()=>job.requestStop();signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted)job.requestStop();
  const closed=await proc.closed;signal?.removeEventListener('abort',abort);
  if(closed.observed!==true)fail('process-closure-unknown');
  const area=job.settle({process:closed});
  if(!area||area.active!==0)fail('job-closure-unconfirmed');
  if(signal?.aborted)fail('aborted');
  if(overflow)fail('tool-inventory-too-large');
  if(closed.code!==0||closed.signal!==null||closed.stopRequested||area.exitCode!==0||area.stopRequested)fail('local-preflight-failed');
  return {stdout,process:{exitCode:closed.code,active:area.active,total:area.total}};
}
export function inspectTrustedToolInventory(jsonText){
  let rows;try{rows=JSON.parse(jsonText)}catch{return {ok:false,reason:'tool-inventory-invalid'}}
  if(!Array.isArray(rows))return {ok:false,reason:'tool-inventory-unavailable'};
  const block=rows.find(x=>x?.type==='additional_tools');
  if(!block||!Array.isArray(block.tools))return {ok:false,reason:'tool-inventory-unavailable'};
  const names=[];
  const nestedNames=[];
  const walk=x=>{
    if(!x||typeof x!=='object')return;
    if(typeof x.name==='string')names.push(x.name);
    if(typeof x.description==='string'){
      for(const declaration of x.description.matchAll(/declare\s+const\s+tools\s*:\s*\{([\s\S]*?)\}/gi)){
        for(const method of declaration[1].matchAll(/(?:^|[\s,;])([A-Za-z_$][\w$]*)\s*\(/gm))nestedNames.push(method[1]);
      }
    }
    if(Array.isArray(x))for(const v of x)walk(v);else for(const v of Object.values(x))walk(v)
  };
  walk(block.tools);
  return block.tools.length===0?{ok:true,reason:null,names,nestedNames}:{ok:false,reason:'additional-host-tools-exposed',names:[...new Set(names)],nestedNames:[...new Set(nestedNames)]};
}
// The pinned 0.171.0 ThreadStartResponse schema has no effective-tools field.
// A locally supplied property or empty offline prompt inventory cannot attest
// the server's actual model-visible tool list, so the live-turn gate stays shut.
export function verifyTrustedToolReadback(_threadResponse){return {ok:false,reason:'effective-tool-readback-unavailable'}}
function bounded(promise,signal,deadline){
  return new Promise((resolve,reject)=>{
    let done=false;let timer;
    const finish=(fn,v)=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);fn(v)};
    const abort=()=>finish(reject,new TrustedCodexGateError('aborted'));
    timer=setTimeout(()=>finish(reject,new TrustedCodexGateError('deadline')),Math.max(1,deadline-Date.now()));
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)return abort();
    Promise.resolve(promise).then(v=>finish(resolve,v),e=>finish(reject,e));
  });
}

async function invoke({cwd,home,proofRoot,deadline,signal,onTool,beforeTurn,skill,preflightOnly=false}){
  const input=validateInput({cwd,home,proofRoot,deadline,signal,onTool,beforeTurn,skill,preflightOnly});
  if(process.platform!=='win32')fail('windows-job-required');
  const launcher=executableLauncher(),release=qualifiedRelease(),powershell=powershellPath();let exe;
  try{exe=fs.realpathSync(release);if(fs.realpathSync(launcher)!==exe||digest(fs.readFileSync(exe))!==expectedSha256)fail('codex-binary-unqualified')}catch(e){if(e instanceof TrustedCodexGateError)throw e;fail('codex-binary-unavailable')}
  try{if(fs.realpathSync(powershell)!==powershell||!fs.statSync(powershell).isFile())fail('windows-supervisor-unavailable')}catch{fail('windows-supervisor-unavailable')}
  const env=envFor(home),args=[...invocationArgs,'app-server','--stdio'];
  const inventoryRun=await runBounded(exe,[...invocationArgs,'debug','prompt-input','Offline inventory check only; do not execute operations.'],{cwd:input.cwd,env},{proofRoot:input.proofRoot,powershell,deadline:input.deadline,signal:input.signal});
  const builtinTools=inspectTrustedToolInventory(inventoryRun.stdout);
  if(!builtinTools.ok){
    const gates={binary:{ok:true},workspace:{ok:true},home:{ok:true},config:{ok:false},thread:{ok:false},model:{ok:false},funding:{ok:false},mcp:{ok:false},skills:{ok:false},tools:{ok:false,reason:builtinTools.reason,names:builtinTools.names??[],nestedNames:builtinTools.nestedNames??[]}};
    if(input.preflightOnly)return {preflightOnly:true,ready:false,gates,process:inventoryRun.process};
    fail('additional-host-tools-exposed');
  }
  const job=bindWindowsWorkspaceJob({exe,powershell,args,options:{cwd:input.cwd,env}},{proofRoot:input.proofRoot,powershell,deadline:input.deadline});
  const proc=openWorkspaceProcess(job.launch.exe,job.launch.args,job.launch.options,{deadline:input.deadline});
  const p=proc.child,lines=readline.createInterface({input:p.stdout}),iter=lines[Symbol.asyncIterator]();
  let seq=0,threadId=null,turnId=null,terminal=null,started=false,toolCount=0,protocolFailure=null,finished=false;
  const gates={binary:{ok:true},workspace:{ok:true},home:{ok:true},config:{ok:false},thread:{ok:false},model:{ok:false},funding:{ok:false},mcp:{ok:false},skills:{ok:false},tools:{ok:false,reason:builtinTools.reason,names:builtinTools.names??[],nestedNames:builtinTools.nestedNames??[]}};
  const seenCalls=new Set();
  const next=async()=>{
    const row=await iter.next();if(row.done)fail('app-server-closed-early');
    if(Buffer.byteLength(row.value)>maxLineBytes)fail('app-server-frame-too-large');
    let x;try{x=JSON.parse(row.value)}catch{fail('app-server-json-invalid')}
    if(!isRecord(x))fail('app-server-frame-invalid');
    return x;
  };
  const write=x=>{if(p.stdin.destroyed||!p.stdin.writable)fail('app-server-stdin-closed');p.stdin.write(JSON.stringify(x)+'\n')};
  const rpc=async(method,params)=>{
    const id=++seq;write({jsonrpc:'2.0',id,method,params});
    for(;;){const x=await next();if(x.id===id){if(x.error)fail('app-server-rpc-rejected');return x.result}await dispatch(x)}
  };
  const dispatch=async x=>{
    if(x.method&&x.id!==undefined){
      if(x.method!=='item/tool/call'){write({jsonrpc:'2.0',id:x.id,error:{code:-32601,message:'Not authorized'}});fail('app-server-request-unapproved')}
      if(!threadId||!turnId)fail('tool-call-outside-active-turn');
      let name;try{name=dynamicCall(x.params,{threadId,turnId,seen:seenCalls})}catch(e){write({jsonrpc:'2.0',id:x.id,error:{code:-32602,message:'Not authorized'}});throw e}
      toolCount++;
      try{
        const result=safeToolResult(await bounded(input.onTool(name,{signal,deadline}),signal,deadline));
        if(signal?.aborted||Date.now()>=deadline)fail(signal?.aborted?'aborted':'deadline');
        write({jsonrpc:'2.0',id:x.id,result});
      }catch(e){
        throw e instanceof TrustedCodexGateError?e:new TrustedCodexGateError('broker-tool-failed');
      }
      return;
    }
    if(!x.method){if(x.id!==undefined)fail('app-server-response-id-unmatched');return}
    const params=x.params;
    if(x.method==='turn/started'){
      if(!isRecord(params)||params.threadId!==threadId||typeof params.turn?.id!=='string'||params.turn.status!=='inProgress'||(turnId&&turnId!==params.turn.id))fail('turn-start-identity-invalid');
      turnId=params.turn.id;started=true;return;
    }
    if(x.method==='turn/completed'){
      if(!isRecord(params)||params.threadId!==threadId||params.turn?.id!==turnId||!turnId)fail('turn-terminal-identity-invalid');
      terminal=params.turn;return;
    }
    if(x.method==='item/completed'){
      if(!isRecord(params)||params.threadId!==threadId||params.turnId!==turnId||!isRecord(params.item))fail('turn-item-identity-invalid');
      if(!['agentMessage','reasoning','dynamicToolCall','userMessage'].includes(params.item.type))fail('unexpected-turn-item');
      if(params.item.type==='dynamicToolCall'&&params.item.status==='failed')fail('dynamic-tool-failed');
      return;
    }
    if(['thread/tokenUsage/updated','item/started','item/agentMessage/delta','item/reasoning/summaryTextDelta','item/reasoning/summaryPartAdded','item/plan/delta'].includes(x.method)){
      if(!isRecord(params)||params.threadId!==threadId||(params.turnId!==undefined&&params.turnId!==turnId))fail('turn-event-identity-invalid');
      return;
    }
    if(x.method==='error')fail('provider-turn-error');
    // Any unrecognized notification might represent an operation outside this adapter contract.
    fail('app-server-notification-unapproved');
  };
  const close=async()=>{
    try{p.stdin.end()}catch{}
    const closed=await proc.closed;finished=true;
    if(closed.observed!==true||closed.code!==0||closed.signal!==null||closed.stopRequested||closed.processError)fail('process-closure-unknown');
    const area=job.settle({process:closed});
    if(!area||area.active!==0||area.exitCode!==0||area.stopRequested)fail('job-closure-unconfirmed');
    finished=true;
    return {process:{exitCode:closed.code,active:area.active,total:area.total},gates};
  };
  const blocked=async(gate,reason,code)=>{
    gates[gate]={ok:false,reason};
    if(input.preflightOnly){const result=await close();return {preflightOnly:true,ready:false,gates:result.gates,process:result.process}}
    fail(code);
  };
  const abort=()=>job.requestStop();
  signal?.addEventListener('abort',abort,{once:true});
  try{
    if(signal?.aborted)fail('aborted');
    const init=await rpc('initialize',{clientInfo:{name:protocolClient,version:'1'},capabilities:{experimentalApi:true}});
    if(!isRecord(init))fail('initialize-invalid');
    write({jsonrpc:'2.0',method:'initialized',params:{}});
    let config;
    try{({config}=await rpc('config/read',{cwd:input.cwd,includeLayers:false}));requireNoCustomSources(config);gates.config={ok:true}}
    catch(e){return await blocked('config',e?.code??'permissions-unconfirmed','permissions-unconfirmed')}
    const startedThread=await rpc('thread/start',{cwd:input.cwd,model:modelId,modelProvider:'openai',allowProviderModelFallback:false,approvalPolicy:'never',permissions:'lord_bgdesk_read',environments:[],runtimeWorkspaceRoots:[],selectedCapabilityRoots:[],dynamicTools:bgdeskDynamicTools,ephemeral:true});
    if(!isRecord(startedThread)||startedThread.model!==modelId||startedThread.modelProvider!=='openai'||startedThread.approvalPolicy!=='never'||startedThread.activePermissionProfile?.id!=='lord_bgdesk_read'||startedThread.sandbox?.type!=='readOnly'||!isRecord(startedThread.thread)||typeof startedThread.thread.id!=='string'||startedThread.thread.ephemeral!==true)return await blocked('thread','thread-policy-unconfirmed','thread-policy-unconfirmed');
    gates.thread={ok:true};
    const effectiveToolProof=verifyTrustedToolReadback(startedThread);
    gates.tools={ok:false,reason:effectiveToolProof.reason,names:builtinTools.names??[],nestedNames:builtinTools.nestedNames??[]};
    if(!effectiveToolProof.ok){
      if(input.preflightOnly){const result=await close();return {preflightOnly:true,ready:false,gates:result.gates,process:result.process}}
      fail(effectiveToolProof.reason);
    }
    threadId=startedThread.thread.id;
    const mcp=await rpc('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'});
    if(!isRecord(mcp)||!Array.isArray(mcp.data)||mcp.data.length!==0||mcp.nextCursor)return await blocked('mcp','mcp-not-empty','mcp-not-empty');gates.mcp={ok:true};
    const skills=await rpc('skills/list',{cwds:[input.cwd],forceReload:true});
    if(!isRecord(skills)||!Array.isArray(skills.data)||skills.data.length!==1||skills.data[0].cwd!==input.cwd||!Array.isArray(skills.data[0].skills)||skills.data[0].skills.some(s=>s.enabled===true))return await blocked('skills','inherited-skill-detected','inherited-skill-detected');gates.skills={ok:true};
    let account,quota,models;
    try{account=await rpc('account/read',{refreshToken:false});quota=await rpc('account/rateLimits/read',{});models=await rpc('model/list',{})}
    catch{return await blocked('funding','funding-readback-unavailable','funding-readback-unavailable')}
    const funding=accountGate(account,quota,models);gates.model={ok:funding.ok,reason:funding.reason};gates.funding={ok:funding.ok,reason:funding.reason};
    if(!funding.ok){
      gates.tools={ok:false,names:bgdeskDynamicTools.map(t=>t.name),reason:builtinTools.reason??'funding-gate-blocked'};
      if(input.preflightOnly){const result=await close();return {preflightOnly:true,ready:false,gates:result.gates,process:result.process}}
      fail(funding.reason);
    }
    if(!builtinTools.ok||!effectiveToolProof.ok){if(input.preflightOnly){const result=await close();return {preflightOnly:true,ready:false,gates:result.gates,process:result.process}}fail(effectiveToolProof.reason??'effective-tools-unresolved')}
    gates.tools={ok:true,names:bgdeskDynamicTools.map(t=>t.name),reason:null,nestedNames:[]};
    if(input.preflightOnly){const result=await close();return {preflightOnly:true,ready:true,gates:result.gates,process:result.process}}
    if(signal?.aborted||Date.now()>=deadline)fail(signal?.aborted?'aborted':'deadline');
    if(await bounded(input.beforeTurn({skillSha256:input.skill.sha256,signal,deadline}),signal,deadline)!==true)fail('before-turn-not-approved');
    if(signal?.aborted||Date.now()>=deadline)fail(signal?.aborted?'aborted':'deadline');
    const turnText=`Approved skill digest: ${input.skill.sha256}\n\n${input.skill.text}\n\nSynthetic verification: operate only on the synthetic background desk fixture, use only bg_observe and bg_mark, and report only what those tools return. The two tools take no arguments. Do not read or write files, run commands, use MCP, call other tools, or infer missing state.`;
    const turn=await rpc('turn/start',{threadId,model:modelId,modelProvider:'openai',allowProviderModelFallback:false,approvalPolicy:'never',permissions:'lord_bgdesk_read',environments:[],input:[{type:'text',text:turnText,text_elements:[]} ]});
    if(!isRecord(turn)||typeof turn.turn?.id!=='string'||!turn.turn.id)fail('turn-acceptance-unconfirmed');
    // The app-server must announce the exact accepted turn before tool calls or terminal events.
    while(!terminal){const x=await next();await dispatch(x)}
    if(!started||terminal.id!==turn.turn.id||terminal.status!=='completed')fail('turn-terminal-unconfirmed');
    const result=await close();return {preflightOnly:false,ready:true,threadId,turnId:turn.turn.id,toolCalls:toolCount,gates:result.gates,process:result.process};
  }catch(error){
    if(!finished)job.requestStop();
    const closed=await proc.closed;finished=true;
    if(closed.observed===true){const area=job.settle({process:closed});if(!area||area.active!==0)protocolFailure='job-closure-unconfirmed'}else protocolFailure='process-closure-unknown';
    if(protocolFailure)throw new TrustedCodexGateError(protocolFailure);
    throw error instanceof TrustedCodexGateError?error:new TrustedCodexGateError('trusted-codex-failed');
  }finally{
    signal?.removeEventListener('abort',abort);lines.close();if(!finished)job.requestStop();
  }
}

export async function runTrustedCodex(options){return invoke(options??{});}

