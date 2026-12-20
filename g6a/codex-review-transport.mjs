// One ephemeral read-only repair review. Only turn/start carries the prompt.
// exec --json in older Codex drops the message phase, including on commentary.
import path from 'node:path';
import {createInterface} from 'node:readline';
import {codexReviewResult} from './codex-review-result.mjs';

const limit=1024*1024;
const message='Codexの独立レビューの完了を確認できません。';
function requireReview(ok){if(!ok)throw Error(message);}
const samePath=(a,b)=>typeof a==='string'&&path.isAbsolute(a)&&path.relative(a,b)==='';

function checkConfig({config:c,layers}){
  const p=c?.permissions?.lordl1,fs=p?.filesystem;
  // app-server doesn't support exec's --ignore-user-config/--ignore-rules.
  // Reject inherited settings before creating a thread; never edit the profile.
  requireReview(Array.isArray(layers)&&layers.every(l=>l.name?.type==='sessionFlags'||l.disabledReason||
    l.config&&Object.keys(l.config).length===0));
  requireReview(c?.model_provider==='openai'&&c.forced_login_method==='chatgpt'&&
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
  const {binary,flags,cwd,env,signal,model,prompt,spawnProcess,onContact,onBeforeContact,onUsage}=ctx;
  signal?.throwIfAborted();
  const args=[...flags,'-c','model_provider="openai"','-c','include_environment_context=false','-c','analytics.enabled=false'];
  if(disabled.length)args.push('-c','skills.config=['+disabled.map(name=>'{name='+JSON.stringify(name)+',enabled=false}').join(',')+']');
  const child=spawnProcess(binary,[...args,'app-server','--stdio'],{cwd,env,signal,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
  let failed=false,bytes=0,seq=0,closed=false;
  const exit=new Promise(resolve=>{
    child.once('error',()=>{failed=true;});
    child.once('close',(code,reason)=>{closed=true;resolve(code===0&&!reason);});
  });
  child.stderr.resume();
  child.stdin.on('error',()=>{failed=true;});
  child.stdout.on('error',()=>{failed=true;});
  child.stdout.on('data',b=>{bytes+=b.length;if(bytes>limit&&!failed){failed=true;child.kill();}});
  const input=createInterface({input:child.stdout,crlfDelay:Infinity}),lines=input[Symbol.asyncIterator]();
  const send=record=>{
    signal?.throwIfAborted();requireReview(!failed&&child.stdin.writable&&!child.stdin.destroyed);
    child.stdin.write(JSON.stringify(record)+'\n');
  };
  async function next(){
    const row=await lines.next();signal?.throwIfAborted();requireReview(!failed);
    if(row.done)return null;
    const obj=JSON.parse(row.value);requireReview(obj&&typeof obj==='object'&&!Array.isArray(obj));
    // A server request for permission or a tool is never a valid review.
    requireReview(!(obj.method&&Object.hasOwn(obj,'id'))&&obj.method!=='error'&&obj.error==null);
    return obj;
  }
  const pending=[];
  const metadata=m=>['thread/status/changed','account/rateLimits/updated','warning','configWarning','remoteControl/status/changed'].includes(m);
  async function rpc(method,params){
    const id=++seq;send({id,method,params});
    for(;;){
      const row=await next();requireReview(row);
      if(row.id===id){requireReview(!row.error&&!row.method&&row.result);return row.result;}
      requireReview(typeof row.method==='string'&&!Object.hasOwn(row,'id'));
      if(metadata(row.method)||row.method==='thread/started')continue;
      if(method==='turn/start'){requireReview(pending.length<512);pending.push(row);}
      else requireReview(!/^(turn|item)\//.test(row.method));
    }
  }
  let ended=false;
  async function end(collector){
    child.stdin.end();
    for(;;){
      const row=await next();if(!row)break;
      requireReview(metadata(row.method));
    }
    requireReview(await exit);ended=true;signal?.throwIfAborted();requireReview(!failed);
    if(!collector)return;
    // Account for a completed turn even when its answer must be rejected.
    if(collector.usage)onUsage?.(collector.usage);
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
      selectedCapabilityRoots:[],runtimeWorkspaceRoots:[],dynamicTools:[],ephemeral:true});
    const threadId=t.thread?.id;
    requireReview(typeof threadId==='string'&&threadId.trim()&&t.thread.ephemeral===true&&t.modelProvider==='openai'&&t.model===model&&
      (t.thread.turns==null||Array.isArray(t.thread.turns)&&!t.thread.turns.length)&&
      samePath(t.cwd,cwd)&&samePath(t.thread.cwd,cwd)&&t.activePermissionProfile?.id==='lordl1'&&
      t.approvalPolicy==='never'&&t.sandbox?.type==='readOnly'&&t.sandbox.networkAccess===false&&
      Array.isArray(t.instructionSources)&&!t.instructionSources.length&&Array.isArray(t.runtimeWorkspaceRoots)&&!t.runtimeWorkspaceRoots.length);
    const servers=await rpc('mcpServerStatus/list',{threadId,detail:'toolsAndAuthOnly'});
    requireReview(Array.isArray(servers.data)&&!servers.data.length&&!servers.nextCursor&&!(await skills()).length);
    signal?.throwIfAborted();onBeforeContact?.();signal?.throwIfAborted();onContact?.();
    const {turn}=await rpc('turn/start',{...options,threadId,input:[{type:'text',text:prompt,text_elements:[]}]});
    requireReview(typeof turn?.id==='string'&&turn.id.trim()&&turn.status==='inProgress'&&!turn.error);
    const collector=codexReviewResult(threadId,turn.id);
    function deliver(row){
      requireReview(row&&typeof row.method==='string'&&!Object.hasOwn(row,'id'));
      if(row.method==='turn/completed')requireReview(row.params?.threadId===threadId&&row.params.turn?.id===turn.id);
      if(!metadata(row.method))collector.observe(row);
    }
    for(const row of pending)deliver(row);
    while(!collector.terminal)deliver(await next());
    return {text:await end(collector)};
  }catch(e){
    if(signal?.aborted)throw signal.reason;
    throw Error(message);
  }finally{
    if(!ended&&!closed){child.stdin.destroy();child.kill();}
    input.close();await exit;
  }
}

export async function invokeCodexReview(context){
  const ctx={...context,signal:context.signal??AbortSignal.timeout(300000)};
  const first=await runOnce(ctx,[]);
  // A second process is allowed only before ANY turn, to start without
  // discovered local skills. Never retry an attempted model request.
  if(!first.disable)return first.text;
  return (await runOnce(ctx,first.disable)).text;
}
