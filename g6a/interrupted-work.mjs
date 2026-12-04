// Restart handling for normal Workspace requests that were left approved/running because the
// LORD process ended (window closed, crash, PC restart). Runs only in the process that holds the
// instance lock, so work owned by a still-running LORD is never put on hold.
//
// Two separate facts are recorded and shown:
//   local stop  – did the old local processes really end? Only OS evidence counts: the Windows Job
//                 Object's own accounting file for that attempt (active=0, matching nonce), or a
//                 system boot after the attempt started. Missing evidence stays "unconfirmed".
//   external    – what the provider did with an accepted/possibly-sent request. Never inferred.
// The original attempt is never resent. Only attempts interrupted by this mechanism are evaluated;
// older held/unknown slots and their audit are left untouched. Automatic release requires
// that attempt's own Job evidence (an OS restart alone is not enough), a valid owner approval, a
// contract allowing continuation after an unknown result, and the operator's area confirmation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {digest} from '../g4b/workspace-tree.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const json=s=>{try{return JSON.parse(s);}catch{return null;}};

// Job evidence written by scripts/workspace-job.cs after every process in the Job ended.
// Returns the area in the transport's form, or null.
export function readJobProof(binding){
  try{
    if(!binding||typeof binding.proof!=='string'||!/^[a-f0-9]{64}$/.test(binding.nonceSha256??''))return null;
    const st=fs.lstatSync(binding.proof);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>512||fs.realpathSync(binding.proof)!==binding.proof)return null;
    const v=JSON.parse(fs.readFileSync(binding.proof,'utf8'));
    if(!(typeof v.nonce==='string'&&sha(v.nonce)===binding.nonceSha256&&Number.isSafeInteger(v.pid)&&v.pid>0&&Number.isSafeInteger(v.total)&&v.total>0&&v.active===0&&Number.isSafeInteger(v.exitCode)&&typeof v.stopRequested==='boolean'))return null;
    return {kind:'windows-job-v1',pid:v.pid,total:v.total,active:0,exitCode:v.exitCode,stopRequested:v.stopRequested};
  }catch{return null;}
}
export const jobProofEnded=binding=>readJobProof(binding)!==null;

// settle: the operator's area confirmation (environment.lease.settle). Without it nothing is released.
export function interruptedWork(c,{bootTime=()=>Date.now()-os.uptime()*1000,now=Date.now,settle=null}={}){
  const log=(job,kind,data)=>c.u('insert into events(kind,data,project) values(?,?,?)',kind,JSON.stringify(data),job);
  const events=(job,kind)=>c.db.prepare('select data from events where project=? and kind=? order by seq').all(job,kind).map(r=>json(r.data)).filter(Boolean);
  const linked=()=>{try{return c.db.prepare('select j.* from normal_workspace_requests w join jobs j on j.id=w.job').all();}catch{return [];}};

  // Earliest recorded time this attempt could have started local processes.
  function startedAt(job,a){
    const times=[...events(job,'execution-boundary'),...events(job,'workspace-job-binding')].filter(x=>x.a===a&&Number.isSafeInteger(x.at)).map(x=>x.at);
    return times.length?Math.min(...times):null;
  }
  function localStop(job,a){
    const binding=events(job,'workspace-job-binding').findLast(x=>x.a===a);
    if(binding&&jobProofEnded(binding))return 'job-object';
    const t=startedAt(job,a),boot=bootTime();
    // A system boot after the start ends every local process of that attempt. One minute margin.
    if(t!==null&&Number.isFinite(boot)&&boot>t+60000)return 'os-restart';
    return null;
  }
  function sent(job,a){
    return events(job,'execution-boundary').some(x=>x.a===a&&['provider-contact-possible','request-intent','request-accepted'].includes(x.phase));
  }
  function ownerApproved(j){
    return j.approver==='paired-web-owner'&&typeof j.approval==='string'&&j.approval===digest(j.id+j.body);
  }
  function requestJob(request){
    return c.db.prepare('select w.request,j.* from normal_workspace_requests w join jobs j on j.id=w.job where w.request=?').get(request);
  }
  // This intentionally only admits the actual, provider-unknown slot holder. Its Job Object file
  // is reread on every describe/release; neither a prior observation nor an OS restart is enough.
  function manualContext(request){
    const j=requestJob(request);
    if(!j||j.state!=='held'||typeof settle!=='function'||c.q("select 1 from inbox where j=? and kind='delivery'",j.id)||c.q("select 1 from attempts where j=? and state in ('sending','reserved')",j.id)||c.q("select 1 from jobs where state in ('approved','running')"))return null;
    const held=c.q("select s.a from slot s join attempts t on t.a=s.a where t.j=? and t.state='unknown'",j.id);
    if(!held)return null;
    const interrupted=events(j.id,'workspace-interrupted').flatMap(x=>Array.isArray(x.attempts)?x.attempts:[]);
    if(!interrupted.includes(held.a))return null;
    const binding=events(j.id,'workspace-job-binding').findLast(x=>x.a===held.a),area=readJobProof(binding);
    // This is an explicit owner-confirmed manual action. Unlike automatic recovery it does not
    // reuse the contract's opt-in for unattended continuation; the signed held request is bound
    // into the one-use confirmation below.
    if(!area||!ownerApproved(j))return null;
    const proofBinding={proof:binding.proof,nonceSha256:binding.nonceSha256,at:binding.at};
    const external=sent(j.id,held.a)?'unknown':'not-sent';
    const token=JSON.stringify({request,job:j.id,attempt:held.a,approval:j.approval,contract:digest(j.body),proofBinding,area,external});
    return {j,a:held.a,area,external,digest:digest(token)};
  }

  // Startup (holdActive): mark interrupted jobs held. Afterwards (recheck): only re-evaluate the
  // local stop evidence of held slots; never touches approved/running work of this process.
  function recover({holdActive=false}={}){
    const report=[];
    for(const j of linked()){
      const s=json(j.body)??{};
      if(holdActive&&(j.state==='approved'||j.state==='running')){
        c.tx(()=>{
          if(!c.u("update jobs set state='held' where id=? and state in ('approved','running') and not exists(select 1 from inbox where j=? and kind='delivery')",j.id,j.id).changes)return;
          const open=c.db.prepare("select a,state from attempts where j=? and state in ('sending','reserved')").all(j.id);
          for(const t of open){
            c.u("update attempts set state='unknown' where a=? and state=?",t.a,t.state);
            log(j.id,'workspace-attempt-held',{a:t.a,automaticResend:false,cause:'lord-process-ended',external:sent(j.id,t.a)?'unknown':'not-sent'});
          }
          log(j.id,'workspace-interrupted',{previous:j.state,at:now(),attempts:open.map(t=>t.a),automaticResend:false,reasonText:'LORDの終了により作業が中断されました。'});
          c.u("insert or ignore into inbox values(?,'exception','LORD stopped during work')",j.id);
        });
      }
      // Only attempts that this mechanism itself interrupted are evaluated. Older held/unknown
      // slots and their audit stay exactly as they are (display only).
      const interrupted=events(j.id,'workspace-interrupted').flatMap(x=>Array.isArray(x.attempts)?x.attempts:[]);
      const held=c.q("select s.a from slot s join attempts t on t.a=s.a where t.j=? and t.state='unknown'",j.id);
      const state=c.q('select state from jobs where id=?',j.id)?.state;
      if(state!=='held'||!held){report.push({job:j.id,slot:'free'});continue;}
      if(!interrupted.includes(held.a)){report.push({job:j.id,slot:'held',untouched:true});continue;}
      const evidence=localStop(j.id,held.a),known=events(j.id,'workspace-local-stop').some(x=>x.a===held.a);
      if(evidence&&!known)log(j.id,'workspace-local-stop',{a:held.a,evidence,at:now(),external:sent(j.id,held.a)?'unknown':'not-sent'});
      if(!evidence){
        if(!events(j.id,'workspace-local-stop-unconfirmed').some(x=>x.a===held.a))log(j.id,'workspace-local-stop-unconfirmed',{a:held.a,at:now()});
        report.push({job:j.id,slot:'held',localStop:'unconfirmed'});continue;
      }
      // Automatic release needs all of: this attempt's own Job evidence (an OS restart alone is
      // not enough), a valid owner approval, the contract allowing continuation after an unknown
      // result, and the operator's area confirmation. Otherwise the hold is kept.
      const binding=events(j.id,'workspace-job-binding').findLast(x=>x.a===held.a),area=evidence==='job-object'?readJobProof(binding):null;
      const approved=ownerApproved(j);
      let accepted=false;
      if(area&&approved&&s.continueAfterUnknown===true&&typeof settle==='function'){
        try{accepted=settle({area,recovered:true,job:j.id,a:held.a,evidence})===true;}catch{accepted=false;}
      }
      if(accepted){
        c.tx(()=>{if(c.q('select a from slot')?.a!==held.a)return;
          log(j.id,'workspace-local-slot-release',{a:held.a,evidence,area,contract:'continueAfterUnknown',operatorSettled:true,external:sent(j.id,held.a)?'unknown':'not-sent',automaticResend:false});
          c.u('delete from slot where a=?',held.a);});
        report.push({job:j.id,slot:'released',localStop:evidence});
      }else report.push({job:j.id,slot:'held',localStop:evidence});
    }
    return report;
  }

  // Read model for the progress screen of one job.
  function describe(job){
    const interrupted=events(job,'workspace-interrupted').at(-1);
    const held=c.q("select s.a from slot s join attempts t on t.a=s.a where t.j=? and t.state='unknown'",job);
    if(!interrupted)return null;
    const interruptedAttempts=Array.isArray(interrupted.attempts)?interrupted.attempts:[];
    const releasedEvents=events(job,'workspace-local-slot-release').filter(x=>interruptedAttempts.includes(x.a));
    const releasedEvent=releasedEvents.at(-1)??null;
    // The live slot is authoritative. Once it is released, its own audit record remains the
    // authoritative attempt rather than an unordered historical unknown-attempt query.
    const last=held?.a??releasedEvent?.a??interruptedAttempts.at(-1)??null;
    const stop=last?events(job,'workspace-local-stop').findLast(x=>x.a===last):null;
    const released=last?releasedEvents.findLast(x=>x.a===last)??null:null;
    let value={
      interrupted:!!interrupted,previous:interrupted?.previous??null,at:interrupted?.at??null,
      localStop:!last?'no-attempt':stop?.evidence??released?.evidence??'unconfirmed',
      external:!last?'not-sent':sent(job,last)?'unknown':'not-sent',
      slot:held?'held':released?'released':'free',automaticResend:false,
      ...(released?.mode==='manual'||released?.releaseMode==='manual'?{releaseMode:'manual'}:{})
    };
    const request=c.db.prepare('select request from normal_workspace_requests where job=?').get(job)?.request;
    const manual=request?manualContext(request):null;
    if(manual)value={...value,localStop:'job-object',external:manual.external,manualRelease:{digest:manual.digest}};
    return value;
  }
  function release(request,{digest:releaseDigest}={}){
    if(typeof request!=='string'||typeof releaseDigest!=='string')throw Error('manual release confirmation is required');
    return c.tx(()=>{
      // Rebind all mutable facts while the write transaction is active; a stale offer can never
      // release a changed request, contract, proof, delivery, or replacement slot holder.
      const x=manualContext(request);
      if(!x||x.digest!==releaseDigest)throw Error('manual release confirmation changed');
      let accepted=false;
      try{accepted=settle({area:x.area,recovered:true,manual:true,job:x.j.id,a:x.a,evidence:'job-object'})===true;}catch{accepted=false;}
      if(!accepted)throw Error('operator area confirmation is required');
      if(c.q('select a from slot')?.a!==x.a)throw Error('manual release slot changed');
      log(x.j.id,'workspace-local-slot-release',{a:x.a,attempt:x.a,request,approval:x.j.approval,evidence:'job-object',area:x.area,contract:'manual-owner-confirmation',operatorSettled:true,actor:'owner-confirmation',external:x.external,reason:'owner-approved-manual-release',mode:'manual',releaseMode:'manual',automaticResend:false});
      if(c.u('delete from slot where a=?',x.a).changes!==1)throw Error('manual release slot changed');
      return {released:true};
    });
  }
  return {recover,describe,release};
}

// One LORD process per data folder. A live holder means "already running": never recover its work.
export function instanceLock(root,{pid=process.pid,alive=p=>{try{process.kill(p,0);return true;}catch(e){return e.code==='EPERM';}}}={}){
  const file=path.join(root,'lord-instance.lock');
  const sidecar=path.join(root,'lord-instance.lock.sqlite');
  const write=()=>{fs.writeFileSync(file,JSON.stringify({pid,at:Date.now()}),{flag:'wx',flush:true});};
  // The PID file remains the compatibility and diagnostic record.  It cannot itself arbitrate a
  // stale takeover: two starters can both observe it stale and each replace it.  This dedicated
  // SQLite transaction is held for this process's lifetime; SQLite releases it on a crash.
  const readHolder=()=>{
    try{return json(fs.readFileSync(file,'utf8'));}
    catch(e){if(e.code==='ENOENT')return null;throw e;}
  };
  const legacy=readHolder();
  if(Number.isSafeInteger(legacy?.pid)&&legacy.pid!==pid&&alive(legacy.pid))return {ok:false,pid:legacy.pid};
  let db;
  try{
    const st=fs.lstatSync(sidecar,{throwIfNoEntry:false});
    if(st&&(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||fs.realpathSync(sidecar)!==sidecar))throw Error('unexpected instance lock binding');
    db=new DatabaseSync(sidecar,{timeout:0});
    db.exec('BEGIN EXCLUSIVE');
  }catch(e){
    try{db?.close();}catch{/* nothing to release */}
    if(e.errcode===5||e.errcode===6)return {ok:false,pid:null}; // SQLITE_BUSY or SQLITE_LOCKED
    throw e;
  }
  try{
    // Re-read only after exclusive acquisition. This preserves an existing live legacy holder
    // while serializing stale-file replacement among current launchers.
    const other=readHolder();
    if(Number.isSafeInteger(other?.pid)&&other.pid!==pid&&alive(other.pid)){
      db.close();return {ok:false,pid:other.pid};
    }
    fs.rmSync(file,{force:true});write();
  }catch(e){
    try{db.close();}catch{/* nothing to release */}
    throw e;
  }
  let released=false;
  const release=()=>{
    if(released)return;
    released=true;
    try{if(readHolder()?.pid===pid)fs.rmSync(file,{force:true});}
    finally{db.close();}
  };
  return {ok:true,release};
}
