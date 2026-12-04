import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const supervisor=fileURLToPath(new URL('../scripts/workspace-job.ps1',import.meta.url));
const descendant=(parent,child)=>{const rel=path.relative(parent,child);return rel===''||(!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};

// The caller provisions proofRoot outside the roles' readable/writable scope.
// Job Objects account for processes only; this is not an ACL/network boundary.
export function bindWindowsWorkspaceJob(launch,{proofRoot,powershell,deadline,reserveMs=3500}){
  assert.equal(process.platform,'win32');
  for(const p of [proofRoot,powershell,launch.exe,launch.options.cwd])assert.ok(path.isAbsolute(p)&&fs.realpathSync(p)===p,'workspace path is not canonical');
  assert.ok(fs.statSync(proofRoot).isDirectory()&&!descendant(proofRoot,launch.options.cwd)&&!descendant(launch.options.cwd,proofRoot),'proof root overlaps workspace');
  const ms=Math.min(300000,deadline-Date.now())-reserveMs;assert.ok(Number.isSafeInteger(ms)&&ms>0,'insufficient job deadline');
  const dir=fs.mkdtempSync(path.join(proofRoot,'lord-job-')),proof=path.join(dir,'exit.json'),nonce=randomBytes(16).toString('hex');
  const payload=JSON.stringify({exe:launch.exe,argv:launch.args,cwd:launch.options.cwd,proof,nonce,ms});
  const request={exe:powershell,args:['-NoProfile','-NonInteractive','-File',supervisor],options:{...launch.options,env:{...launch.options.env,LORD_JOB_PAYLOAD:payload}}};
  let consumed=false;
  // Persistable reference to this attempt's evidence, so a restarted host can read the
  // supervisor's accounting later. Only the nonce digest leaves this process.
  const binding=Object.freeze({proof,nonceSha256:createHash('sha256').update(nonce).digest('hex')});
  return {launch:request,binding,
  // Only host code can request a stop in this protected per-attempt directory.
  requestStop(){
    try{fs.writeFileSync(proof+'.stop',nonce,{flag:'wx',flush:true});return true;}
    catch(e){return e?.code==='EEXIST';}
  },settle({process}={}){
    if(consumed)return null;consumed=true;
    try {
      if(process?.observed!==true||process.processError||process.stopRequested)return null;
      const st=fs.lstatSync(proof);assert.ok(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size<=512&&fs.realpathSync(proof)===proof);
      const v=JSON.parse(fs.readFileSync(proof,'utf8'));
      assert.equal(v.nonce,nonce);assert.ok(Number.isSafeInteger(v.pid)&&v.pid>0&&Number.isSafeInteger(v.total)&&v.total>0&&v.active===0&&Number.isSafeInteger(v.exitCode)&&v.exitCode>=0&&typeof v.stopRequested==='boolean');
      assert.equal(process.code,v.stopRequested?124:v.exitCode);assert.equal(process.signal,null);
      return {kind:'windows-job-v1',pid:v.pid,total:v.total,active:0,exitCode:v.exitCode,stopRequested:v.stopRequested};
    }catch{return null;}
  }};
}
