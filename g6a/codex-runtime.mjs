import {execFile} from 'node:child_process';
import {stat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run=promisify(execFile);
const script=fileURLToPath(new URL('./codex-installations.ps1',import.meta.url));
const options={windowsHide:true,shell:false,maxBuffer:16384};

async function installations(binary,signal){
  const windows=process.env.SystemRoot;
  if(!windows||!path.isAbsolute(windows))return [];
  const directory=path.join(windows,'System32','WindowsPowerShell','v1.0');
  const env={PSModulePath:path.join(directory,'Modules')};
  for(const key of ['SystemRoot','WINDIR','ProgramFiles','ProgramData','LOCALAPPDATA','TEMP','TMP'])
    if(process.env[key])env[key]=process.env[key];
  const {stdout}=await run(path.join(directory,'powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-File',script,'-PathBinary',binary],
    {...options,timeout:10000,cwd:directory,env,signal});
  const rows=JSON.parse(stdout);
  if(!Array.isArray(rows)||rows.length>3)return [];
  return rows.filter(row=>['desktop','standalone','path'].includes(row?.source)&&
    typeof row.binary==='string'&&path.isAbsolute(row.binary)&&path.basename(row.binary).toLowerCase()==='codex.exe');
}

async function versionOutput(binary,env,signal){
  const {stdout}=await run(binary,['--version'],{...options,timeout:3000,cwd:env.CODEX_HOME,env,signal});
  return stdout;
}

function newer(a,b){
  const left=a.split('.').map(Number),right=b.split('.').map(Number);
  return (left[0]-right[0]||left[1]-right[1]||left[2]-right[2])>0;
}

async function identity(binary){
  const file=await stat(binary).catch(()=>null);
  return file?.isFile()?[file.dev,file.ino,file.size,file.mtimeMs,file.ctimeMs].join('/'):null;
}

// Only called while holding the dedicated profile lock. A catalog refresh always
// rediscovers Store updates, even if this process inherited an older PATH.
export function createCodexResolver({platform=process.platform,find=installations,version=versionOutput}={}){
  let cached;
  return async function resolve(binary,env,{fixed,refresh=false,signal}={}){
    signal?.throwIfAborted();
    async function probe(file){
      const raw=await version(file,env,signal).catch(()=>'');
      signal?.throwIfAborted();
      return /^codex-cli (\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(raw.trim())?.[1]??null;
    }
    if(fixed||platform!=='win32'){
      return {binary,runtime:{source:fixed?'configured':'path',version:refresh?await probe(binary):null}};
    }
    if(!refresh&&cached?.original===binary&&cached.identity===await identity(cached.choice.binary))return cached.choice;
    const verified=await find(binary,signal).catch(()=>[]);
    signal?.throwIfAborted();
    let best;
    for(const row of verified){
      const v=await probe(row.binary);
      if(v&&(!best||newer(v,best.runtime.version)||v===best.runtime.version&&row.binary===binary)){
        best={binary:row.binary,runtime:{source:row.source,version:v}};
      }
    }
    const stamp=best&&await identity(best.binary);
    if(stamp){
      cached={original:binary,choice:best,identity:stamp};
      return best;
    }
    // Hosts without Appx or a verifiable release keep their existing PATH behavior.
    cached=undefined;
    return {binary,runtime:{source:'path',version:null}};
  };
}

export const resolveCodexRuntime=createCodexResolver();
