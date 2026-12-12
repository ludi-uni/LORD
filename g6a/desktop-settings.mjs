import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const script=fileURLToPath(new URL('./windows-desktop.ps1',import.meta.url));
const modes=['off','minimized','browser'];
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const valid=value=>exact(value,['completed','held'])&&typeof value.completed==='boolean'&&typeof value.held==='boolean';
const same=(a,b)=>a.completed===b.completed&&a.held===b.held;
const off={completed:false,held:false};

export function desktopPreferences(root){
  const file=path.join(root,'desktop-notifications.json');
  function read(){
    const info=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!info)return {...off};
    if(!info.isFile()||info.nlink!==1||info.size>1024||fs.realpathSync(file)!==file)throw Error('Invalid settings path');
    const value=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!valid(value))throw Error('Invalid notification settings');
    return value;
  }
  return {read,save(value,previous){
    if(!valid(value)||!valid(previous)||!same(read(),previous))return false;
    const tmp=file+'.'+randomUUID()+'.tmp';
    fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',flush:true});
    try{fs.renameSync(tmp,file);}finally{fs.rmSync(tmp,{force:true});}
    return true;
  }};
}

// Read only IDs and terminal states. No prompts, filenames or project names leave LORD.
export function watchDesktopJobs(db,notify,{production=false}={}){
  const revision=db.prepare('SELECT total_changes() AS writes, (SELECT data_version FROM pragma_data_version) AS external');
  // Access installations can predate both workspace and orchestration tables.
  const table=name=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const sources=[];
  if(table('orch_runs'))sources.push("j.state IN ('completed','held') AND EXISTS (SELECT 1 FROM orch_runs r WHERE r.id=j.id)");
  if(table('normal_workspace_requests'))sources.push("j.state IN ('delivered','held') AND EXISTS (SELECT 1 FROM normal_workspace_requests w WHERE w.job=j.id)");
  if(production&&table('inbox'))sources.push(`EXISTS (SELECT 1 FROM inbox i WHERE i.j=j.id AND
    ((j.state='delivered' AND i.kind='delivery') OR (j.state='held' AND i.kind='exception')))`);
  const read=db.prepare('SELECT j.id,j.state FROM jobs j WHERE '+(sources.map(sql=>'('+sql+')').join(' OR ')||'0'));
  let previous=null,last=null;
  return function poll(options,reset=false){
    if(!options.completed&&!options.held){previous=null;last=null;return;}
    const version=revision.get();
    if(!reset&&last&&last.writes===version.writes&&last.external===version.external)return;
    const current=new Map(read.all().map(row=>[row.id,row.state]));
    const counts={completed:0,held:0};
    if(previous&&!reset)for(const [id,state] of current){
      if(previous.get(id)===state)continue;
      const kind=state==='held'?'held':'completed';
      if(options[kind])counts[kind]++;
    }
    previous=current;last=version;
    if(counts.completed||counts.held)notify(counts);
  };
}

export async function windowsCommand(action,args=[]){
  const exe=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^LORD_/i.test(name)));
  const operation=execute(exe,['-NoLogo','-NoProfile','-NonInteractive','-STA','-File',script,action,...args],{
    env,windowsHide:true,timeout:action.startsWith('Apply')?65000:20000,maxBuffer:4096,
  });
  if(!action.startsWith('Notify'))return (await operation).stdout.trim();
  // Report submission immediately. The helper stays alive briefly to handle a click.
  return Promise.race([
    operation.then(result=>result.stdout.trim()),
    new Promise(resolve=>{
      let output='';
      operation.child.stdout.on('data',chunk=>{
        output+=chunk;
        if(output.trim()==='sent')resolve('sent');
      });
    }),
  ]);
}

export function createDesktopSettings({db,root,port,standard,accessOrigin=null,command=windowsCommand,preferences=desktopPreferences(root)}){
  const production=accessOrigin!==null;
  if(production&&(port!==4796||!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/.test(accessOrigin)||new URL(accessOrigin).origin!==accessOrigin)){
    throw Error('Invalid Access notification origin');
  }
  const invoke=(action,args)=>command(production?action+'Access':action,args);
  let options=off,noticeError=false,changing=false,testing=false;
  try{options=preferences.read();}catch{noticeError=true;}
  let lastTest=0;
  async function dispatch(counts){
    try{
      const result=await invoke('Notify',[accessOrigin??String(port),String(counts.completed),String(counts.held)]);
      noticeError=result!=='sent';
    }catch{noticeError=true;}
    return !noticeError;
  }
  const poll=watchDesktopJobs(db,counts=>void dispatch(counts),{production});
  const check=()=>{try{poll(options);}catch{noticeError=true;}};
  let reading=null;
  async function startup(){
    if(!standard)return 'unavailable';
    if(!reading)reading=Promise.resolve().then(()=>invoke('Status',[process.execPath]))
      .then(value=>modes.includes(value)||value==='conflict'?value:'unavailable',()=>'unavailable')
      .finally(()=>{reading=null;});
    return reading;
  }
  const get=async()=>({startup:await startup(),...options,noticeError,...(production?{production:true}:{})});
  return {
    get,accessOrigin,
    start(){
      check();
      const timer=setInterval(check,3000);
      timer.unref();
      return ()=>clearInterval(timer);
    },
    async post(operation,body){
      if(operation==='test'){
        if(!exact(body,[]))return {status:400};
        if(testing||Date.now()-lastTest<10000)return {status:429};
        testing=true;lastTest=Date.now();
        try{return await dispatch({completed:0,held:0})?{value:{ok:true}}:{status:503};}
        finally{testing=false;}
      }
      if(changing)return {status:409};
      changing=true;
      try{
        if(operation==='notifications'){
          if(!exact(body,['completed','held','previous'])||!valid(body.previous))return {status:400};
          const next={completed:body.completed,held:body.held};
          if(!valid(next))return {status:400};
          if(!same(options,body.previous))return {status:409};
          check();
          if(!preferences.save(next,body.previous))return {status:409};
          options=next;noticeError=false;poll(options,true);
        }else if(operation==='startup'){
          if(!standard)return {status:403};
          if(!exact(body,['mode','previous'])||!modes.includes(body.mode)||!modes.includes(body.previous))return {status:400};
          if(body.mode===body.previous)return {status:400};
          const result=await invoke('Apply',[process.execPath,body.mode,body.previous]);
          if(result==='cancelled')return {status:403};
          if(result==='conflict')return {status:409};
          if(result!==body.mode)return {status:503};
          if(reading)await reading;
          const updated=await get();
          return updated.startup===body.mode?{value:updated}:{status:409};
        }else return {status:404};
        return {value:await get()};
      }catch{return {status:503};}finally{changing=false;}
    }
  };
}

export function registerDesktopApi(app,desktop){
  app.get('/api/desktop/settings',async c=>c.json(await desktop.get()));
  for(const operation of ['startup','notifications','test']){
    app.post('/api/desktop/'+operation,async c=>{
      const body=await c.req.json().catch(()=>null);
      const result=await desktop.post(operation,body);
      return result.status?c.json({error:'desktop-settings'},result.status):c.json(result.value);
    });
  }
}
