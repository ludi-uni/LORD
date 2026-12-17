import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {check} from './tree-store-v2.mjs';

const localHost=process.platform==='win32'?'npipe:////./pipe/dockerDesktopLinuxEngine':'unix:///var/run/docker.sock';
const quote=s=>"'"+s.replaceAll("'", "'\"'\"'")+"'";
const shell=setup=>String.raw`
nonce=$1; limit=$2; shift 2; names=''
while [ "$1" != -- ]; do names="$names $1"; shift; done
shift
export PATH=/usr/local/bin:/usr/bin:/bin
if ! test -x "$1"; then printf '\nLORD_RUNNER_%s missing-executable\n' "$nonce" >&2; exit 127; fi
umask 077
cleanenv() { /usr/bin/env -i PATH="$PATH" HOME=/tmp TMPDIR=/tmp LANG=C.UTF-8 LC_ALL=C.UTF-8 TERM=dumb CI=1 "$@"; }
${setup.length?'cleanenv '+setup.map(quote).join(' ')+String.raw` >&2 || { printf '\nLORD_RUNNER_%s dependency-missing\n' "$nonce" >&2; exit 78; }`:''}
cleanenv "$@"
result=$?
for name in $names; do
  file=/out/$name
  if [ -f "$file" ] && [ ! -L "$file" ]; then
    printf '\nLORD_RUNNER_%s artifact %s ' "$nonce" "$name" >&2
    head -c "$limit" "$file" | base64 | tr -d '\n' >&2
    printf '\n' >&2
  fi
done
exit "$result"`;
const cap=n=>Math.ceil(n/3)*4;
const ok=r=>r.code===0&&!r.interrupted&&!r.error;
function spawnCLI(exe,before,env) {
  return (args,{timeout=12000,maxBytes=128*1024,signal}={})=>new Promise(resolve=>{
    if(signal?.aborted) {resolve({interrupted:'stop-requested',stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)});return;}
    const p=spawn(exe,[...before,...args],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    let interrupted,error,bytes=0;
    const stdout=[],stderr=[];
    function interrupt(reason) {if(!interrupted){interrupted=reason;p.kill();}}
    function collect(list,chunk){
      const room=maxBytes-bytes;
      if(room>0)list.push(chunk.subarray(0,room));
      bytes+=chunk.length;
      if(bytes>maxBytes)interrupt('output-limit');
    }
    const stop=()=>interrupt('stop-requested');
    signal?.addEventListener('abort',stop,{once:true});
    const timer=setTimeout(()=>interrupt('timed-out'),Math.max(1,timeout));
    if(signal?.aborted)stop();
    p.stdout.on('data',data=>collect(stdout,data)); p.stderr.on('data',data=>collect(stderr,data));
    p.on('error',e=>{error=e.code??e.message;});
    p.on('close',(code,osSignal)=>{
      clearTimeout(timer); signal?.removeEventListener('abort',stop);
      resolve({code,osSignal,error,interrupted,stdout:Buffer.concat(stdout),stderr:Buffer.concat(stderr)});
    });
  });
}
function mount(src,dst) {
  check(path.isAbsolute(src)&&!/["\r\n,]/.test(src),'invalid-bind-path');
  return `type=bind,source=${src},target=${dst},readonly,bind-recursive=disabled`;
}
function info(raw) {
  try {return JSON.parse(raw.stdout.toString('utf8'));} catch {return null;}
}
function mountReadback(r,cache,masks,oracle) {
  const mounts=ok(r)?info(r):null;
  if(!Array.isArray(mounts))return false;
  const binds=mounts.filter(m=>m.Type==='bind');
  const expected=['/src',...(cache?['/cache']:[]),...(oracle?['/oracle']:[])];
  if(binds.length!==expected.length||!expected.every(p=>binds.some(m=>m.Destination===p&&m.RW===false)))return false;
  return mounts.every(m=>m.Type==='bind' || (m.Type==='tmpfs' &&
    (['/tmp','/out'].includes(m.Destination)||masks.includes(m.Destination)&&m.RW===false)))&&
    masks.every(p=>mounts.some(m=>m.Type==='tmpfs'&&m.Destination===p&&m.RW===false));
}
function dockerState(id,r) {
  const s=ok(r)?info(r):null;
  if(!s||!['created','running','exited','dead','removing','paused','restarting'].includes(s.Status)||typeof s.Running!=='boolean'||!Number.isSafeInteger(s.ExitCode)||typeof s.OOMKilled!=='boolean')return null;
  return {id,status:s.Status,running:s.Running,exitCode:s.ExitCode,oomKilled:s.OOMKilled,error:String(s.Error??'').slice(0,512)};
}
export function createDockerBackend() {
  return Object.freeze({async run({profile,command,source,cache,oracle,signal,deadline}) {
    const cfg=fs.mkdtempSync(path.join(os.tmpdir(),'lord-runner-docker-'));
    const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR};
    const call=spawnCLI(process.platform==='win32'?'docker.exe':'docker',['--config',cfg,'--host',localHost],env);
    try{return await runDocker({call,profile,command,source,cache,oracle,signal,deadline});}
    finally{fs.rmSync(cfg,{recursive:true,force:true});}
  }});
}
// Internal seam for deterministic transport-loss tests. Production composition only uses createDockerBackend().
export async function runDocker({call,profile,command,source,cache,oracle,signal,deadline}) {
  const name='lord-runner-'+randomUUID(), nonce=randomUUID().replaceAll('-','');
  const {limits:l}=command, maxArtifactBytes=l.outMiB*1024**2;
  const events=[];
  const log=(stage,data={})=>events.push({stage,at:Date.now(),...data});
  const available=()=>Math.max(0,deadline-Date.now());
  const beforeLaunch=(args,opts={})=>call(args,{signal,timeout:Math.min(available(),12000),...opts});
  let id=null, created=false, started=false, createUncertain=false, inspected=null, removed=false, released=true;
  let status='environment-missing', exitCode=null, output={stdout:Buffer.alloc(0),stderr:Buffer.alloc(0)}, reason;
  try {
    if(signal?.aborted||!available()) {status=signal?.aborted?'stop-requested':'timed-out';return finish();}
    const image=await beforeLaunch(['image','inspect','--format','{{json .}}',profile.image.id]);
    const meta=ok(image)?info(image):null;
    const masks=profile.image.maskedVolumes;
    const volumes=Object.keys(meta?.Config?.Volumes??{}).sort();
    if(!meta||meta.Id!==profile.image.id||`${meta.Os}/${meta.Architecture}`!==profile.image.platform||JSON.stringify(volumes)!==JSON.stringify([...masks].sort())) {
      status=image.interrupted==='stop-requested'?'stop-requested':image.interrupted==='timed-out'?'timed-out':'environment-missing';
      reason='image-unavailable-or-unapproved-config';log('image-rejected',{reason});return finish();
    }
    log('image-verified',{id:meta.Id,platform:profile.image.platform});
    if(signal?.aborted||!available()) {status=signal?.aborted?'stop-requested':'timed-out';return finish();}
    const args=['create','--name',name,'--label','lord.runner=phase1p2','--pull=never','--platform',profile.image.platform,
      '--network=none','--read-only','--user=65534:65534','--cap-drop=ALL','--security-opt=no-new-privileges','--ipc=none','--init',
      '--cpus',String(l.cpuMillis/1000),'--memory',`${l.memoryMiB}m`,'--memory-swap',`${l.memoryMiB}m`,'--pids-limit',String(l.pids),
      '--ulimit','nofile=512:512','--ulimit','core=0:0','--restart=no','--no-healthcheck','--log-driver=none',
      '--tmpfs',`/tmp:rw,nosuid,nodev,noexec,size=${l.tmpMiB}m,mode=1777`,'--tmpfs',`/out:rw,nosuid,nodev,noexec,size=${l.outMiB}m,mode=1777`,
      '--mount',mount(source,'/src'),...(cache?['--mount',mount(cache,'/cache')]:[]),...(oracle?['--mount',mount(oracle,'/oracle')]:[]),
      ...masks.flatMap(p=>['--mount',`type=tmpfs,target=${p},readonly,tmpfs-size=65536,tmpfs-mode=0555`]),
      '--workdir',command.cwd==='.'?'/src':`/src/${command.cwd}`,
      '--entrypoint=/bin/sh',profile.image.id,'-c',shell(command.setupArgv),'lord-runner',nonce,String(maxArtifactBytes+1),...command.artifacts,'--',...command.argv];
    log('create-issued',{name});
    // A lost acknowledgement can leave a late create. Never release on ambiguous create.
    createUncertain=true; released=false;
    const create=await beforeLaunch(args);
    if(!ok(create)||!(/^[a-f0-9]{64}$/.test(create.stdout.toString().trim()))) {
      status=create.interrupted==='stop-requested'?'stop-requested':create.interrupted==='timed-out'?'timed-out':'outcome-unknown';
      reason='create-not-acknowledged'; output=create;
      log('create-not-acknowledged',{code:create.code??null,interrupted:create.interrupted??null});
    } else {
      id=create.stdout.toString().trim(); created=true; createUncertain=false; log('created',{id});
      const layout=await beforeLaunch(['inspect','--format','{{json .Mounts}}',id]);
      if(signal?.aborted||!available()) status=signal?.aborted?'stop-requested':'timed-out';
      else if(!mountReadback(layout,cache,masks,oracle)) {reason='mount-readback-rejected';log('mount-rejected');}
      else {
        log('mounts-verified',{cache:Boolean(cache),masks});
        log('start-issued',{id}); started=true;
        const r=await call(['start','--attach',id],{signal,timeout:Math.min(l.wallMs,available()),maxBytes:l.logBytes+cap(maxArtifactBytes)+16*256});
        output=r; inspected=dockerState(id,await call(['inspect','--format','{{json .State}}',id]));
        if(inspected)log('state-observed',inspected);
        if(r.interrupted)status=r.interrupted;
        else if(inspected?.oomKilled)status='oom';
        else if(!inspected||inspected.running||!['exited','dead'].includes(inspected.status))status='termination-unconfirmed';
        else if(r.error||r.osSignal||!Number.isSafeInteger(r.code)||r.code!==inspected.exitCode||inspected.error)status='outcome-unknown';
        else {exitCode=inspected.exitCode;status=exitCode===0?'normal-exit':'nonzero-exit';}
      }
    }
  } catch(e) {reason=e.code??e.message;status=started||createUncertain?'outcome-unknown':'environment-missing';}
  finally {
    if(!released) {
      const target=id??name;
      try {
        if(started&&(!inspected||inspected.running||!['exited','dead'].includes(inspected.status))) {
          const kill=await call(['kill','--signal=KILL',target]); log('kill-issued',{acknowledged:ok(kill)});
          inspected=dockerState(id,await call(['inspect','--format','{{json .State}}',target]));
          if(inspected)log('state-observed',inspected);
        }
        const rm=await call(['rm','-f',target]); log('remove-issued',{acknowledged:ok(rm)});
        const left=await call(['ps','-aq','--filter',`name=^/${name}$`]);
        removed=ok(left)&&left.stdout.toString().trim()==='';
        const localClosed=!started||Boolean(inspected&&!inspected.running&&['exited','dead'].includes(inspected.status));
        released=removed&&!createUncertain&&localClosed&&!['outcome-unknown','termination-unconfirmed'].includes(status);
        log('cleanup-observed',{removed,localClosed,released});
      } catch(e) {log('cleanup-error',{reason:e.code??e.message});}
    }
  }
  return finish();
  function finish(){
    const localClosed=!started&&!createUncertain||Boolean(inspected&&!inspected.running&&['exited','dead'].includes(inspected.status));
    return {status,exitCode,reason:reason??null,nonce,maxArtifactBytes,output,events,
      stop:{localClosed,external:['outcome-unknown','termination-unconfirmed'].includes(status)||!released?'unknown':'settled'},
      container:{name,id,created,started,removed,state:inspected,released}};
  }
}
