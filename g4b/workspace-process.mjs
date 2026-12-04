import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';

// Lifecycle for the existing stdio adapter. No provider selection or retry.
// Only the child's close event establishes that its local process and pipes closed.
export function openWorkspaceProcess(executable,args,options,{deadline,stopGraceMs=2500}={}){
  const now=Date.now();
  assert.ok(Number.isSafeInteger(deadline)&&deadline>now&&deadline-now<=300000,'invalid workspace process deadline');
  assert.ok(Number.isSafeInteger(stopGraceMs)&&stopGraceMs>0&&stopGraceMs<=5000,'invalid stop grace');
  const child=spawn(executable,args,{...options,shell:false,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const started=Date.now();
  let observed=null,processError=false,requestedStop=null,grace;
  let resolveClosed;
  const closed=new Promise(resolve=>{resolveClosed=resolve;});
  const timer=setTimeout(()=>stop('deadline'),Math.max(1,deadline-started));
  child.once('error',()=>{processError=true;});
  child.stdin.on('error',()=>{});
  function stop(reason='abort'){
    if(observed||requestedStop)return;
    requestedStop=reason;
    grace=setTimeout(()=>resolveClosed({observed:false,code:null,signal:null,stopRequested:requestedStop,processError}),stopGraceMs);
    try { if(child.exitCode===null&&child.signalCode===null)child.kill(); }catch{/* no termination evidence */}
  }
  child.once('close',(code,signal)=>{
    clearTimeout(timer);clearTimeout(grace);
    observed={observed:true,code,signal,stopRequested:requestedStop,processError};resolveClosed(observed);
  });
  return {child,started,closed,stop};
}

export function requireWorkspaceClosure(result,accepted,terminal,deadline,now=Date.now()){
  assert.ok(typeof accepted==='string'&&accepted.length&&accepted===terminal?.id&&terminal.status==='completed','workspace turn terminal not confirmed');
  assert.ok(result?.observed===true&&result.code===0&&result.signal===null&&!result.stopRequested&&result.processError===false&&now<deadline,'workspace process closure not confirmed');
}
