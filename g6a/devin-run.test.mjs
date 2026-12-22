// Drives invokeCli and the isolation broker with a stand-in executable and
// temporary folders. No provider, credential, account or network is used.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const windows=process.platform==='win32';
const compiler=windows?path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'):'';
const skip=!windows||!fs.existsSync(compiler);
const source=`using System;using System.IO;using System.Threading;
class P{static int Main(string[] a){
 if(string.Join(" ",a).Contains("skills list")){Console.Write("[]");return 0;}
 File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("DEVIN_CONFIG_HOME"),"started.txt"),"1");
 Thread.Sleep(30000);return 0;}}`;
const saved={};let root,home,sessions,binary,invokeCli,enable,isolateDevin,releaseInterruptedDevin,childEnvironment,cliRequest;
before(async()=>{
  if(skip)return;
  root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lord-devin-run-')));
  home=path.join(root,'profile');sessions=path.join(home,'AppData','Roaming','devin','cli');binary=path.join(root,'devin.exe');
  for(const dir of [sessions,path.join(home,'AppData','Local'),path.join(root,'local')])fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(sessions,'trusted_workspaces.json'),'{"trusted_paths":[]}');
  fs.writeFileSync(path.join(root,'stand-in.cs'),source);
  execFileSync(compiler,['/nologo','/out:'+binary,path.join(root,'stand-in.cs')],{windowsHide:true});
  for(const [key,value] of Object.entries({LORD_CLI_DEVIN_PATH:binary,LORD_CLI_DEVIN_CONFIG_DIR:home,LOCALAPPDATA:path.join(root,'local')})){saved[key]=process.env[key];process.env[key]=value;}
  ({invokeCli,childEnvironment,cliRequest}=await import('./orchestration-cli.mjs'));
  ({enableNormalDevinWorkspace:enable}=await import('./normal-devin-workspace.mjs'));
  ({isolateDevin,releaseInterruptedDevin}=await import('./devin-isolation.mjs'));
});
after(()=>{
  for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;
  if(root)fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
});

// The stand-in process writes the same rows Devin does: five requests, two answers.
async function call({model='swe-2-1',recorded='swe-2-1-medium',second='answer',tail='\n',approve=()=>{},resume=true}={}){
  const project=randomUUID(),workspace=enable(project),id=randomUUID(),spawned=[],marks=[];
  const file=path.join(sessions,'sessions.db');fs.rmSync(file,{force:true,maxRetries:10,retryDelay:100});
  const db=new DatabaseSync(file);
  db.exec('create table sessions(id text,working_directory text,model text,created_at integer,last_activity_at integer);create table message_nodes(session_id text,chat_message text);create table tool_call_state(session_id text)');
  const add=(role,content,request)=>{for(let i=0;i<(role==='user'?5:2);i++)db.prepare('insert into message_nodes values(?,?)').run(id,JSON.stringify({role,content,
    ...(role==='assistant'?{tool_calls:[],metadata:{finish_reason:'stop',request_id:request}}:{})}));};
  const spawnProcess=(_file,args,options)=>{
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new Writable({write(_a,_b,done){done();}}),pid:1,kill(){}});
    spawned.push(args);
    setTimeout(()=>{
      const now=Math.floor(Date.now()/1000);add('user',fs.readFileSync(args[args.indexOf('--prompt-file')+1],'utf8'));
      const answer=spawned.length>1?second:'';
      if(spawned.length===1)db.prepare('insert into sessions values(?,?,?,?,?)').run(id,options.cwd,recorded,now,now);
      add('assistant',answer,'r'+spawned.length);
      child.stdout.end(answer?answer+tail:'');child.stderr.end();
      setTimeout(()=>child.emit('close',answer?0:1,null),10);
    },10);
    return child;
  };
  let value,error;
  try{value=await invokeCli('devin','the request',{model,normalProjectId:project,normalWorkspaceIdentity:workspace.identity,spawnProcess,
    onBeforeContact(){marks.push('check');},onContact(){marks.push('contact');},
    ...(resume?{onDevinContinuation(detail){marks.push('approved');assert.match(detail.sessionDigest,/^[a-f0-9]{64}$/);approve();}}:{})});}
  catch(cause){error=cause;}finally{db.close();}
  return {value,error,spawned,marks,id};
}

test('a continued answer is returned once, in the form Devin really prints',{skip},async()=>{
  for(const tail of ['\n','\r\n','']){
    const r=await call({tail});
    assert.equal(r.error,undefined,r.error?.stack);
    assert.equal(r.value.trim(),'answer');assert.equal(r.spawned.length,2);
    assert.equal(r.spawned[1][r.spawned[1].indexOf('--resume')+1],r.id);
    assert.deepEqual(r.marks,['check','contact','check','approved'],'approval is checked again before the paid continuation');
  }
});

test('an unconfirmed, refused or unapproved continuation never becomes an answer',{skip},async()=>{
  const altered=await call({tail:'\nextra'});
  assert.equal(altered.error.devinCode,'continuation-unconfirmed');
  const empty=await call({second:''});
  assert.equal(empty.error.devinCode,'continuation-failure');assert.equal(empty.spawned.length,2,'no third call');
  const refused=await call({approve(){throw Error('limit');}});
  assert.equal(refused.error.message,'limit');assert.equal(refused.spawned.length,1);
  const off=await call({resume:false});
  assert.equal(off.error.devinCode,'provider-empty');assert.equal(off.spawned.length,1);
});

test('other models are diagnosed under their own name and never continued',{skip},async()=>{
  const high=await call({model:'swe-2-1-high',recorded:'swe-2-1-high'});
  assert.equal(high.error.devinCode,'provider-empty');assert.equal(high.spawned.length,1);
  const wrong=await call({model:'swe-2-1-high',recorded:'swe-2-1-medium'});
  assert.equal(wrong.error.devinCode,'process-failure');
});

test('request files are removed after success and failure',{skip},async()=>{
  const list=()=>fs.readdirSync(os.tmpdir()).filter(name=>/^lord-devin-(request|broker)-/.test(name)).sort();
  const before=list();await call();await call({second:''});
  assert.deepEqual(list().filter(name=>!before.includes(name)),[]);
});

async function isolated(t,options={}){
  const own=fs.mkdtempSync(path.join(root,'case-')),profile=path.join(own,'profile'),cwd=path.join(own,'work'),exe=path.join(own,'devin.exe');
  const env=childEnvironment('devin',profile);
  for(const dir of [cwd,env.APPDATA,env.LOCALAPPDATA])fs.mkdirSync(dir,{recursive:true});
  fs.copyFileSync(binary,exe);
  const request=await cliRequest('devin','offline',cwd,profile,'swe-2-1');t.after(request.cleanup);
  const broker=await isolateDevin({binary:exe,home:profile,cwd,env,config:request.args[request.args.indexOf('--config')+1],...options});
  const targets=[profile,path.join(profile,'AppData'),env.LOCALAPPDATA,env.APPDATA,cwd,path.dirname(request.args[request.args.indexOf('--config')+1])];
  const granted=()=>targets.filter(target=>fs.existsSync(target)&&execFileSync('icacls.exe',[target],{encoding:'latin1',windowsHide:true}).includes(broker.prefix[0].split(':')[0]));
  const run=()=>spawn(broker.broker,[...broker.prefix,'wait'],{cwd,env:broker.env,windowsHide:true,stdio:'ignore'});
  return {broker,exe,granted,run,profile,scratch:broker.prefix[2],started:path.join(env.APPDATA,'started.txt')};
}
const until=async(ready,ms=10000)=>{const end=Date.now()+ms;while(!ready()){assert.ok(Date.now()<end,'timed out');await new Promise(r=>setTimeout(r,50));}};

test('grants are removed after a killed broker even when the executable is gone',{skip},async t=>{
  const c=await isolated(t),child=c.run(),closed=new Promise(r=>child.once('exit',r));
  await until(()=>fs.existsSync(c.started));
  assert.ok(c.granted().length>=5,'the broker grants its folders while it runs');
  child.kill();await closed;
  await until(()=>{try{fs.rmSync(c.exe);return true;}catch{return false;}});
  await c.broker.cleanup();
  assert.deepEqual(c.granted(),[]);
  assert.equal(fs.existsSync(c.broker.broker),false);
});

test('the broker uses the given call limit, ends the child and revokes its grants',{skip},async t=>{
  const c=await isolated(t,{callLimitMs:1500}),began=Date.now(),child=c.run();
  const code=await new Promise(r=>child.once('exit',r));
  assert.equal(code,123);assert.ok(Date.now()-began<15000);
  assert.deepEqual(c.granted(),[]);await c.broker.cleanup();
});

test('a call interrupted by a stopped LORD is cleaned up by the next one, for its own profile only',{skip},async t=>{
  const c=await isolated(t),child=c.run(),closed=new Promise(r=>child.once('exit',r));
  await until(()=>fs.existsSync(c.started));
  const dir=path.dirname(c.broker.broker),record=path.join(dir,'release.json'),saved=JSON.parse(fs.readFileSync(record));
  const orphan=changes=>fs.writeFileSync(record,JSON.stringify({...saved,pid:ended,...changes}));
  const gone=spawn(process.execPath,['-e','']),ended=gone.pid;await new Promise(r=>gone.once('exit',r));
  assert.deepEqual(await releaseInterruptedDevin(c.profile),{released:0,remaining:0},'the owner still runs');
  orphan();
  assert.deepEqual(await releaseInterruptedDevin(c.profile),{released:0,remaining:1},'a live broker keeps its grants');
  assert.ok(c.granted().length>=5);
  child.kill();await closed;await new Promise(r=>setTimeout(r,300));
  assert.deepEqual(await releaseInterruptedDevin(home),{released:0,remaining:0},'another profile is never touched');
  orphan({prefix:[...saved.prefix.slice(0,2),c.profile,...saved.prefix.slice(3)]});
  assert.equal((await releaseInterruptedDevin(c.profile)).released,0);assert.ok(fs.existsSync(c.profile),'only a request folder may be deleted');
  orphan();assert.ok(c.granted().length>=5);
  assert.deepEqual(await releaseInterruptedDevin(c.profile),{released:1,remaining:0});
  assert.deepEqual(c.granted(),[]);assert.equal(fs.existsSync(c.scratch),false);assert.equal(fs.existsSync(dir),false);
});

const dead=async()=>{const p=spawn(process.execPath,['-e','']),pid=p.pid;await new Promise(r=>p.once('exit',r));return pid;};

test('leftovers that cannot be cleaned never stop a new call',{skip},async t=>{
  const c=await isolated(t),dir=path.dirname(c.broker.broker),record=path.join(dir,'release.json');
  fs.writeFileSync(record,JSON.stringify({...JSON.parse(fs.readFileSync(record)),pid:await dead()}));
  const child=c.run(),closed=new Promise(r=>child.once('exit',r));await until(()=>fs.existsSync(c.started));
  const work=path.join(path.dirname(c.profile),'work2');fs.mkdirSync(work);
  const request=await cliRequest('devin','offline',work,c.profile,'swe-2-1');t.after(request.cleanup);
  const next=await isolateDevin({binary:c.exe,home:c.profile,cwd:work,env:childEnvironment('devin',c.profile),config:request.args[request.args.indexOf('--config')+1]});
  await next.cleanup();assert.ok(fs.existsSync(record),'the older record waits for its broker');
  child.kill();await closed;await new Promise(r=>setTimeout(r,300));
  assert.equal((await releaseInterruptedDevin(c.profile)).released,1);assert.deepEqual(c.granted(),[]);
});

test('a failed release keeps its record and is finished later by the same LORD',{skip},async t=>{
  const c=await isolated(t),child=c.run(),closed=new Promise(r=>child.once('exit',r));await until(()=>fs.existsSync(c.started));
  child.kill();await closed;await new Promise(r=>setTimeout(r,300));
  fs.rmSync(c.broker.broker);
  await assert.rejects(c.broker.cleanup());
  assert.ok(c.granted().length>=5);
  assert.equal((await releaseInterruptedDevin(c.profile)).released,1);assert.deepEqual(c.granted(),[]);
});

test('a request left before any grant is removed by its profile after its owner ended',{skip},async t=>{
  const request=await cliRequest('devin','private request',root,home,'swe-2-1');t.after(request.cleanup);
  const dir=path.dirname(request.args[request.args.indexOf('--config')+1]),owner=path.join(dir,'owner.json');
  await releaseInterruptedDevin(home);assert.ok(fs.existsSync(dir),'the owner still runs');
  fs.writeFileSync(owner,JSON.stringify({pid:await dead(),home}));
  await releaseInterruptedDevin(path.join(root,'other'));assert.ok(fs.existsSync(dir));
  await releaseInterruptedDevin(home);assert.equal(fs.existsSync(dir),false);
});
