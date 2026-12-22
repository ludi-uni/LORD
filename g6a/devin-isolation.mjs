import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,realpath,rm,lstat,readdir,readFile,writeFile,stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const source=fileURLToPath(new URL('./devin-isolation.cs',import.meta.url));
let compiled;
// Keep only the framework compiler's output bytes in this server process.
// Never reuse an executable path, catalog decision, token or permission.
async function prepareBroker(compiler,broker,dir,signal){
  const code=await readFile(source);
  const {mtimeNs,size}=await stat(compiler,{bigint:true});
  if(compiled?.compiler===compiler&&compiled.mtimeNs===mtimeNs&&compiled.size===size&&compiled.code.equals(code)){
    await writeFile(broker,compiled.image,{flag:'wx',signal});
    return;
  }
  const snapshot=path.join(dir,'broker.cs');
  await writeFile(snapshot,code,{flag:'wx',signal});
  await exec(compiler,['/nologo','/noconfig','/reference:System.dll','/out:'+broker,snapshot],
    {cwd:dir,windowsHide:true,timeout:30000,maxBuffer:262144,signal});
  compiled={compiler,mtimeNs,size,code,image:await readFile(broker)};
}
const fail=(devinCode='profile-preflight')=>{
  throw Object.assign(Error('Devin の共有スキル隔離を確認できません。送信を停止しました。'),{devinCode});
};
export function checkDevinSkills(text){
  let rows;
  try{rows=JSON.parse(text);}catch{fail('skill-catalog');}
  if(!Array.isArray(rows)||rows.some(row=>row?.provider!=='Builtin'||
    !['declarative-repo-setup','upload-secrets'].includes(row.name)))fail('skill-catalog');
  return rows.length;
}

async function direct(p){
  if(!path.isAbsolute(p)||path.relative(p,await realpath(p))!==''||(await lstat(p)).isSymbolicLink())fail();
}

// Reject a local skill tree even when it is invisible to the restricted CLI.
async function checkProfile(roam){
  if((await readdir(roam,{withFileTypes:true,recursive:true})).some(entry=>entry.isSymbolicLink()))fail();
  const devin=path.join(roam,'devin'),cli=path.join(devin,'cli');
  for(const dir of [roam,devin,path.join(roam,'cognition'),cli]){
    let entries;
    try{entries=await readdir(dir,{withFileTypes:true});}
    catch(error){if(error.code==='ENOENT'&&dir!==roam)continue;throw error;}
    for(const entry of entries){
      if(entry.isSymbolicLink()||entry.name.toLowerCase()==='skills')fail();
    }
  }
}

// Keep the broker outside the child's writable scratch directory. Each grant
// uses an independent, unassigned restricting SID, never a local user/group.
const recordName='release.json',ownerName='owner.json';
export const requestOwner=home=>[ownerName,JSON.stringify({pid:process.pid,home})];
const running=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
// A LORD that stopped during a call could not revoke its grants or delete the
// request. Finish that work from the record it left, using a freshly built
// broker. A record is only acted on for this profile and after its owner ended.
export async function releaseInterruptedDevin(home,{signal}={}){
  const result={released:0,remaining:0};
  if(process.platform!=='win32'||process.arch!=='x64')return result;
  const temp=os.tmpdir(),compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const names=await readdir(temp),kept=new Set();
  const discard=dir=>rm(dir,{recursive:true,force:true,maxRetries:3});
  for(const name of names){
    if(!/^lord-devin-broker-[A-Za-z0-9]{6}$/.test(name))continue;
    const dir=path.join(temp,name);
    let row;
    try{
      await direct(dir);
      row=JSON.parse(await readFile(path.join(dir,recordName),'utf8'));
    }catch{continue;} // Not ours to judge: no complete record.
    const {pid,prefix,cwd,ended}=row??{};
    if(!Number.isSafeInteger(pid)||pid<1||!Array.isArray(prefix)||prefix.length!==5||![...prefix,cwd].every(item=>typeof item==='string')||
      !/^S-1-5-21-\d+-\d+-\d+-1001:[1-9]\d{0,8}$/.test(prefix[0])||path.relative(prefix[1],home)!==''||
      path.relative(path.dirname(prefix[2]),temp)!==''||!path.basename(prefix[2]).startsWith('lord-devin-request-')||ended!==true&&running(pid))continue;
    let fresh;
    try{
      fresh=await mkdtemp(path.join(temp,'lord-devin-release-'));
      // A broker that still runs holds this file open. Leave its grants alone.
      await rm(path.join(dir,'broker.exe'),{force:true});
      const broker=path.join(fresh,'broker.exe');
      await prepareBroker(compiler,broker,fresh,signal);
      let folder=cwd;
      try{await direct(cwd);}catch{folder=fresh;}
      await exec(broker,[...prefix,'--release-only'],{cwd:folder,windowsHide:true,timeout:30000,maxBuffer:262144});
      await discard(prefix[2]);
      await discard(dir);
      result.released++;
    }catch{result.remaining++;kept.add(path.basename(prefix[2]));} // Keep the record for the next attempt.
    finally{if(fresh)await discard(fresh).catch(()=>{});}
  }
  // A call can also stop before any grant. Its request then has an owner only.
  for(const name of names)try{
    const dir=path.join(temp,name);
    if(/^lord-devin-request-[A-Za-z0-9]{6}$/.test(name)&&!kept.has(name)){
      await direct(dir);
      const {pid,home:owner}=JSON.parse(await readFile(path.join(dir,ownerName),'utf8'));
      if(Number.isSafeInteger(pid)&&pid>0&&typeof owner==='string'&&path.relative(owner,home)===''&&!running(pid))await discard(dir);
    }else if(/^lord-devin-release-[A-Za-z0-9]{6}$/.test(name)&&Date.now()-(await lstat(dir)).mtimeMs>60*60_000){
      await direct(dir);await discard(dir);
    }
  }catch{/* No complete owner, already gone, or still in use. */}
  return result;
}
export const devinCallLimitMs=30*60_000;
export async function isolateDevin({binary,home,cwd,config,env,signal,callLimitMs=devinCallLimitMs}){
  if(!Number.isSafeInteger(callLimitMs)||callLimitMs<1||callLimitMs>=1e9)fail();
  if(process.platform!=='win32'||process.arch!=='x64'||!process.env.USERPROFILE||
    path.relative(home,process.env.USERPROFILE)===''||path.relative(home,os.homedir())==='')fail();
  const scratch=path.dirname(config);
  if(!path.basename(scratch).startsWith('lord-devin-request-')||path.relative(path.dirname(scratch),os.tmpdir())!=='')fail();
  const shared=path.join(os.homedir(),'.agents','skills');
  const roam=path.join(home,'AppData','Roaming');
  for(const f of [binary,home,cwd,scratch,roam])await direct(f);
  if((await readdir(cwd)).length||path.basename(binary).toLowerCase()!=='devin.exe')fail();
  await checkProfile(roam);
  // Old leftovers use their own identities. They must never stop a new call.
  try{await releaseInterruptedDevin(home,{signal});}catch{signal?.throwIfAborted();}
  const compiler=path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  const dir=await mkdtemp(path.join(os.tmpdir(),'lord-devin-broker-'));
  const broker=path.join(dir,'broker.exe');
  const nonce=randomBytes(12);
  const sid='S-1-5-21-'+[0,4,8].map(i=>nonce.readUInt32LE(i)).join('-')+'-1001';
  // The broker ends a call at this limit.
  const prefix=[sid+':'+callLimitMs,home,scratch,shared,binary];
  const options={cwd,windowsHide:true,timeout:30000,maxBuffer:262144};
  const record={pid:process.pid,prefix,cwd};
  let active=false,phase='broker-prepare';
  async function cleanup(){
    try{
      // The broker revokes grants on normal exit. Repeat removal if it was
      // interrupted by cancellation, timeout or a closed output pipe.
      if(active)await exec(broker,[...prefix,'--release-only'],options);
    }catch(error){
      // The record is the only way to find these grants again.
      await writeFile(path.join(dir,recordName),JSON.stringify({...record,ended:true}),{mode:0o600}).catch(()=>{});
      throw error;
    }
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
  try{
    await prepareBroker(compiler,broker,dir,signal);
    const cache=path.join(scratch,'Local');
    await mkdir(cache);
    const isolated={...env,PATH:path.join(process.env.SystemRoot,'System32'),DEVIN_CONFIG_HOME:roam,
      TEMP:scratch,TMP:scratch,LOCALAPPDATA:cache};
    // Written before the first grant, so an interrupted call can be cleaned up.
    await writeFile(path.join(dir,recordName),JSON.stringify(record),{flag:'wx',mode:0o600});
    active=true;
    phase='catalog-process';
    const {stdout}=await exec(broker,[...prefix,'--config',config,'--process-model','in-process','skills','list','--json'],
      {...options,env:isolated,signal});
    phase='skill-catalog';
    const builtinCount=checkDevinSkills(stdout);
    phase='workspace-preflight';
    if((await readdir(cwd)).length)fail();
    return {broker,prefix,env:isolated,cleanup,builtinCount};
  }catch(error){
    try{await cleanup();}catch{fail('release-check');}
    signal?.throwIfAborted();
    fail(phase==='catalog-process'&&error?.code===124?'broker-release':phase);
  }
}
