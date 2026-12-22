// One ephemeral, read-only project turn. Only turn/start carries the prompt.
// exec --json in older Codex drops the message phase, including on commentary.
import path from 'node:path';
import {createInterface} from 'node:readline';
import {codexReviewResult} from './codex-review-result.mjs';
import {codexFailureCode} from './codex-failure.mjs';

const limit=1024*1024;
const message='Codexの最終回答を確認できません。';
// Static role guidance only. The task and plan stay behind the turn/start permission check.
const instructionOnlyGuidance='実装指示の文書を作る工程です。提供された資料だけを使用し、ツール（execを含む）、内部照会、ファイル確認、探索は行わないでください。'+
  '途中報告を省き、簡潔な手順を最終回答1件で返してください。実行済みとは報告せず、現物の確認は実装担当と独立レビューに委ねてください。';
function fail(code){const error=Error(message);error.code=code;throw error;}
function requireReview(ok,code='protocol-error'){if(!ok)fail(code);}
const samePath=(a,b)=>typeof a==='string'&&path.isAbsolute(a)&&path.relative(a,b)==='';
function lastMatchesTotal(usage,last){
  const keys=['inputTokens','outputTokens'];
  if(!keys.every(key=>Number.isSafeInteger(usage?.[key])&&Number.isSafeInteger(last?.[key])))return null;
  if(keys.some(key=>last[key]>usage[key]))return null;
  return keys.every(key=>last[key]===usage[key]);
}

function checkConfig({config:c,layers}){
  const requireConfig=ok=>requireReview(ok,'config-rejected');
  const p=c?.permissions?.lordl1,fs=p?.filesystem;
  // app-server doesn't support exec's --ignore-user-config/--ignore-rules.
  // Reject inherited settings before creating a thread; never edit the profile.
  requireConfig(Array.isArray(layers)&&layers.every(l=>l.name?.type==='sessionFlags'||l.disabledReason||
    l.config&&Object.keys(l.config).length===0));
  requireConfig(c?.model_provider==='openai'&&c.forced_login_method==='chatgpt'&&
    c.approval_policy==='never'&&c.web_search==='disabled'&&c.default_permissions==='lordl1'&&
    c.project_doc_max_bytes===0&&c.include_environment_context===false&&
    !c.instructions&&!c.developer_instructions&&!c.model_instructions_file&&
    c.features?.shell_tool===false&&c.features.hooks===false&&c.features.apps===false&&c.features.plugins===false&&
    !Object.keys(c.mcp_servers??{}).length&&p?.network?.enabled===false&&!p.extends&&
    fs?.[':minimal']==='read'&&fs[':workspace_roots']?.['.']==='read'&&
    Object.keys(fs[':workspace_roots']).length===1&&Object.keys(fs).every(k=>[':minimal',':workspace_roots','glob_scan_max_depth'].includes(k))&&
    (process.platform!=='win32'||c.windows?.sandbox==='mxc'));
}

async function runOnce(ctx,disabled){
  const {binary,flags,cwd,env,signal,model,prompt,instructionOnly,spawnProcess,onContact,onBeforeContact,onUsage,onCodexObservation}=ctx;
  const observe=detail=>{try{onCodexObservation?.(detail);}catch{/* Observers cannot alter the verdict. */}};
  const abortCode=()=>signal?.reason?.name==='TimeoutError'?'timeout':'aborted';
  let latestUsage,latestState='unavailable',outputLimit=false;
  if(signal?.aborted){observe({code:abortCode(),usageState:'unavailable'});throw signal.reason;}
  const args=[...flags,'-c','model_provider="openai"','-c','include_environment_context=false','-c','analytics.enabled=false'];
  if(disabled.length)args.push('-c','skills.config=['+disabled.map(name=>'{name='+JSON.stringify(name)+',enabled=false}').join(',')+']');
  let child;
  try{child=spawnProcess(binary,[...args,'app-server','--stdio'],{cwd,env,signal,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});}
  catch{observe({code:'process-start',usageState:'unavailable'});fail('process-start');}
  let failed=false,streamFailed=false,bytes=0,seq=0,closed=false,startFailed=false;
  const exit=new Promise(resolve=>{
    child.once('error',()=>{failed=true;startFailed=!child.pid;streamFailed=true;});
    child.once('close',(code,reason)=>{closed=true;resolve(code===0&&!reason);});
  });
  child.stderr.resume();
  child.stdin.on('error',()=>{failed=true;streamFailed=true;});
  child.stdout.on('error',()=>{failed=true;streamFailed=true;});
  child.stdout.on('data',b=>{bytes+=b.length;if(bytes>limit&&!failed){failed=true;outputLimit=true;child.kill();}});
  const input=createInterface({input:child.stdout,crlfDelay:Infinity}),lines=input[Symbol.asyncIterator]();
  const ioCode=()=>outputLimit?'output-limit':startFailed?'process-start':streamFailed?'stream-error':'process-exit';
  const send=record=>{
    signal?.throwIfAborted();requireReview(!failed&&child.stdin.writable&&!child.stdin.destroyed,ioCode());
    child.stdin.write(JSON.stringify(record)+'\n');
  };
  async function next(){
    let row;
    try{row=await lines.next();}catch{fail('stream-error');}
    signal?.throwIfAborted();requireReview(!failed,ioCode());
    if(row.done)return null;
    let obj;try{obj=JSON.parse(row.value);}catch{fail('protocol-error');}requireReview(obj&&typeof obj==='object'&&!Array.isArray(obj));
    // Tool calls and approval requests are not allowed by this transport.
    requireReview(!(obj.method&&Object.hasOwn(obj,'id'))&&obj.method!=='error'&&obj.error==null,'provider-error');
    return obj;
  }
  const pending=[];
  const metadata=m=>['thread/status/changed','account/rateLimits/updated','warning','configWarning','remoteControl/status/changed'].includes(m);
  async function rpc(method,params){
    const id=++seq;send({id,method,params});
    for(;;){
      const row=await next();
      if(!row){
        child.stdin.end();
        if(!await exit)fail('process-exit');
        fail(method==='turn/start'?'turn-incomplete':'protocol-error');
      }
      if(row.id===id){requireReview(!row.error&&!row.method&&row.result,'provider-error');return row.result;}
      requireReview(typeof row.method==='string'&&!Object.hasOwn(row,'id'));
      if(method==='turn/start'){requireReview(pending.length<512);pending.push(row);}
      else requireReview(!/^(turn|item)\//.test(row.method));
    }
  }
  let ended=false;
  function verifyMetadata(row,threadId,turnId){
    requireReview(metadata(row.method)&&!Object.hasOwn(row,'id'));
    const p=row.params;
    if(threadId)requireReview((p?.threadId==null||p.threadId===threadId)&&
      (p?.turnId==null||p.turnId===turnId)&&(p?.turn==null||p.turn.id===turnId),'scope-mismatch');
  }
  async function end(collector,threadId,turnId){
    child.stdin.end();
    for(;;){
      const row=await next();if(!row)break;
      verifyMetadata(row,threadId,turnId);
    }
    requireReview(await exit,outputLimit?'output-limit':'process-exit');ended=true;signal?.throwIfAborted();requireReview(!failed,ioCode());
    if(!collector)return;
    if(collector.usage)onUsage?.(collector.usage);
    if(collector.code)fail(collector.code);
    return collector.finish().text;
  }
  try{
    await rpc('initialize',{clientInfo:{name:'lord-review',version:'1'},capabilities:{experimentalApi:true}});
    send({method:'initialized'});
    checkConfig(await rpc('config/read',{cwd,includeLayers:true}));
    const skills=async()=>{
      const {data}=await rpc('skills/list',{cwds:[cwd],forceReload:true});
      requireReview(Array.isArray(data)&&data.length===1&&samePath(data[0].cwd,cwd)&&Array.isArray(data[0].skills));
      return data[0].skills.filter(s=>s.enabled!==false).map(s=>s.name);
    };
    const enabled=await skills();
    if(enabled.length){
      requireReview(!disabled.length&&enabled.length<=256&&enabled.every(n=>typeof n==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(n)));
      await end();return {disable:[...new Set(enabled)]};
    }
    const options={model,approvalPolicy:'never',permissions:'lordl1',environments:[]};
    const t=await rpc('thread/start',{...options,cwd,modelProvider:'openai',allowProviderModelFallback:false,
      ...(instructionOnly===true?{developerInstructions:instructionOnlyGuidance}:{}),
      selectedCapabilityRoots:[],runtimeWorkspaceRoots:[],dynamicTools:[],ephemeral:true});
    const threadId=t.thread?.id;
    requireReview(typeof threadId==='string'&&threadId.trim()&&t.thread.ephemeral===true&&t.modelProvider==='openai'&&t.model===model&&
      (t.thread.turns==null||Array.isArray(t.thread.turns)&&!t.thread.turns.length)&&
      samePath(t.cwd,cwd)&&samePath(t.thread.cwd,cwd)&&t.activePermissionProfile?.id==='lordl1'&&
      t.approvalPolicy==='never'&&t.sandbox?.type==='readOnly'&&t.sandbox.networkAccess===false&&
      Array.isArray(t.instructionSources)&&!t.instructionSources.length&&Array.isArray(t.runtimeWorkspaceRoots)&&!t.runtimeWorkspaceRoots.length,'config-rejected');
    const servers=await rpc('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'});
    requireReview(Array.isArray(servers.data)&&!servers.data.length&&!servers.nextCursor&&!(await skills()).length,'config-rejected');
    // The host checks the approved request and persists the dispatch before
    // the prompt leaves this process. Host failures are not protocol errors.
    signal?.throwIfAborted();
    try{onBeforeContact?.();}catch{fail('precheck-denied');}
    signal?.throwIfAborted();
    try{onContact?.();}catch(error){
      fail(error?.code==='ERR_SQLITE_ERROR'&&error.errcode===5?'dispatch-busy':'dispatch-failed');
    }
    const {turn}=await rpc('turn/start',{...options,threadId,input:[{type:'text',text:prompt,text_elements:[]}]});
    requireReview(typeof turn?.id==='string'&&turn.id.trim()&&turn.status==='inProgress'&&!turn.error);
    // The same ephemeral thread passed both the config and server-list
    // checks above. Never acknowledge a tool request on behalf of the model.
    const collector=codexReviewResult(threadId,turn.id,{emptyMcpRegistry:true,onUsage:(usage,last)=>{
      latestUsage=usage;latestState='partial';
      observe({usage,usageState:'partial',...(instructionOnly===true?{lastMatchesTotal:lastMatchesTotal(usage,last)}:{})});
    }});
    function deliver(row){
      requireReview(row&&typeof row.method==='string'&&!Object.hasOwn(row,'id'));
      if(metadata(row.method))return verifyMetadata(row,threadId,turn.id);
      if(row.method==='turn/completed')requireReview(row.params?.threadId===threadId&&row.params.turn?.id===turn.id,'scope-mismatch');
      collector.observe(row);
      if(row.method==='turn/completed'&&collector.usage){
        latestUsage=collector.usage;latestState='reported';
        observe({usage:latestUsage,usageState:'reported'});
      }
    }
    for(const row of pending)deliver(row);
    while(!collector.terminal){
      const row=await next();
      if(!row){
        child.stdin.end();
        fail(await exit?'turn-incomplete':'process-exit');
      }
      deliver(row);
    }
    return {text:await end(collector,threadId,turn.id)};
  }catch(e){
    const code=signal?.aborted?abortCode():(codexFailureCode(e?.code)?e.code:'protocol-error');
    if(latestUsage&&['protocol-error','usage-invalid','scope-mismatch','inventory-invalid','unexpected-item'].includes(code))latestState='partial';
    observe(latestUsage?{code,usage:latestUsage,usageState:latestState}:{code,usageState:'unavailable'});
    if(signal?.aborted)throw signal.reason;
    const failure=Error(message);failure.code=code;throw failure;
  }finally{
    if(!ended&&!closed){child.stdin.destroy();child.kill();}
    input.close();await exit;
  }
}

export async function invokeCodexTurn(context){
  const ctx={...context,signal:context.signal??AbortSignal.timeout(300000)};
  const first=await runOnce(ctx,[]);
  // A second process is allowed only before ANY turn, to start without
  // discovered local skills. Never retry an attempted model request.
  if(!first.disable)return first.text;
  return (await runOnce(ctx,first.disable)).text;
}

// Keep the original review entry point for registered consumers.
export const invokeCodexReview=invokeCodexTurn;
