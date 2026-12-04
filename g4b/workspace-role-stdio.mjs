import assert from 'node:assert/strict';
import readline from 'node:readline';
import {openWorkspaceProcess,requireWorkspaceClosure} from './workspace-process.mjs';

// One role invocation. Startup/auth/profile checks belong to prepare(), not to
// a caller-supplied model message. Only the process/RPC layer is replaceable.
export async function workspaceRoleStdio({launch,prepare,request,boundary,deadline,stopArea,readStoppedArea}){
  boundary.preparing();boundary.contact();
  const proc=openWorkspaceProcess(launch.exe,launch.args,launch.options,{deadline:Math.min(deadline,Date.now()+300000)});
  const {child,closed}=proc;
  const rl=readline.createInterface({input:child.stdout}), lines=rl[Symbol.asyncIterator]();
  void closed.then(()=>rl.close());
  let sequence=0, thread, accepted, terminal, output, started=false, phase='stdio-start';
  const notifications=[];
  let reason='unclassified';
  const require=(condition,code)=>{if(!condition){reason=code;throw Error(code);}};
  async function next(){
    const v=await lines.next();require(!v.done,'stdio-ended');require(Buffer.byteLength(v.value)<=262144,'stdio-frame-limit');
    let x;try{x=JSON.parse(v.value);}catch{require(false,'invalid-stdio-json');}
    require(x&&typeof x==='object','invalid-stdio-message');require(!(x.method&&x.id!=null),'unexpected-host-request');return x;
  }
  async function rpc(method,params){
    phase=method;const id=++sequence;child.stdin.write(JSON.stringify({id,method,params})+'\n');
    for(;;){
      const x=await next();if(x.id===id){require(!x.error,'rpc-rejected');return x.result;}
      require(typeof x.method==='string'&&x.id==null,'unexpected-rpc-response');
      if(method==='turn/start'&&relevant(x)){require(notifications.length<512,'turn-queue-limit');notifications.push(x);}
    }
  }
  function relevant(x){
    const p=x.params;
    return p?.threadId===thread&&(['turn/started','turn/completed'].includes(x.method)||
      (x.method==='item/completed'&&['fileChange','agentMessage'].includes(p.item?.type)));
  }
  function observe(x){
    if(!relevant(x))return;
    const p=x.params;
    assert.ok(!terminal,'events after terminal');
    if(x.method==='turn/started'){require(p.turn?.id===accepted&&p.turn?.status==='inProgress','invalid-turn-start');started=true;}
    if(x.method==='item/completed'){
      require(p.turnId===accepted,'item-turn-mismatch');
      if(p.item.type==='fileChange')require(request.role==='writer'||request.role==='repair','read-only-file-change');
      if(p.item.type==='agentMessage'){require(typeof p.item.text==='string'&&Buffer.byteLength(p.item.text)<=16384,'invalid-agent-message');output=p.item.text;}
    }
    if(x.method==='turn/completed'){require(p.turn?.id===accepted,'terminal-turn-mismatch');terminal=p.turn;}
  }
  try{
    const prepared=await prepare(rpc,line=>child.stdin.write(line+'\n'),request);
    assert.ok(typeof prepared?.thread==='string'&&prepared.thread.length>0);thread=prepared.thread;
    phase='before-turn-intent';boundary.beforeRequest();
    const ref=await rpc('turn/start',{...prepared.options,threadId:thread,input:[{type:'text',text:JSON.stringify(request.packet),text_elements:[]}],...(request.role==='consultation'?{outputSchema:request.schema}:{})});
    accepted=ref?.turn?.id;assert.ok(typeof accepted==='string'&&accepted.length);boundary.accepted();
    phase='turn-terminal';for(const x of notifications.splice(0))observe(x);
    while(!terminal)observe(await next());
    require(started,'turn-start-missing');require(terminal?.id===accepted,'terminal-missing');require(terminal.status==='completed','terminal-not-successful');boundary.terminal();
    phase='process-close';child.stdin.end();const close=await closed;requireWorkspaceClosure(close,accepted,terminal,deadline);
    return {thread,turn:accepted,process:close,output};
  }catch(e){
    // Ask the Job supervisor to terminate its own area, so it can record its
    // accounting. If it fails to respond, retain the original hard stop.
    let stopping=false;try{stopping=stopArea?.()===true;}catch{/* fall back */}
    const fallback=stopping?setTimeout(()=>proc.stop('adapter-error'),2000):null;
    if(!stopping)proc.stop('adapter-error');
    const close=await closed;clearTimeout(fallback);
    try{
      let area=null;try{area=readStoppedArea?.(close)??null;}catch{/* no proof */}
      boundary.diagnostic?.({phase,reason,closeObserved:close.observed,exitCode:close.code,stopRequested:!!close.stopRequested||area?.stopRequested===true,jobEmpty:area?.active===0});
      if(area)await boundary.failedArea?.(area,close);
    }finally{boundary.stopped();}throw e;
  }
  finally{rl.close();proc.stop('cleanup');await closed;}
}
