import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {appFor} from './server.mjs';
import {createDesktopSettings,desktopPreferences,watchDesktopJobs} from './desktop-settings.mjs';

const off={completed:false,held:false},both={completed:true,held:true};
function fixture(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-desktop-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT);
    CREATE TABLE normal_workspace_requests(job TEXT UNIQUE);
    CREATE TABLE orch_runs(id TEXT PRIMARY KEY);
    INSERT INTO jobs VALUES ('old','completed'),('regular','running'),('other','running'),('project','running');
    INSERT INTO orch_runs VALUES ('old'),('project');
    INSERT INTO normal_workspace_requests VALUES ('regular');`);
  return {root,db,port:5100,standard:true};
}

test('only newly observed workspace and project results notify, once, with counts only',t=>{
  const {db}=fixture(t),calls=[];
  const poll=watchDesktopJobs(db,counts=>calls.push(counts));
  poll(both);
  assert.deepEqual(calls,[]);
  db.exec("UPDATE jobs SET state='held' WHERE id IN ('project','other');UPDATE jobs SET state='delivered' WHERE id='regular'");
  poll(both);poll(both);
  assert.deepEqual(calls,[{completed:1,held:1}]);
  db.exec("UPDATE jobs SET state='completed' WHERE id='project'");
  poll(both);
  assert.deepEqual(calls[1],{completed:1,held:0});
  watchDesktopJobs(db,counts=>calls.push(counts))(both);
  assert.equal(calls.length,2);
});

test('Access mode observes legacy inbox results without creating workspace or orchestration tables',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT);
    CREATE TABLE inbox(j TEXT,kind TEXT,digest TEXT,PRIMARY KEY(j,kind));
    INSERT INTO jobs VALUES ('old','delivered'),('pending','running'),('missing','delivered'),('failed','running');
    INSERT INTO inbox VALUES ('old','delivery','old');`);
  const calls=[],poll=watchDesktopJobs(db,counts=>calls.push(counts),{production:true});
  poll(both);
  db.exec(`UPDATE jobs SET state='delivered' WHERE id='pending';
    UPDATE jobs SET state='held' WHERE id='failed';
    INSERT INTO inbox VALUES ('pending','delivery','hidden'),('failed','exception','hidden');`);
  poll(both);poll(both);
  assert.deepEqual(calls,[{completed:1,held:1}]);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table'").get().n,2);
});

test('production settings require a matching verified Access owner and bind notification clicks to the configured HTTPS origin',async t=>{
  const config=fixture(t),origin='https://lord.example.test',calls=[];
  const desktop=createDesktopSettings({...config,port:4796,accessOrigin:origin,command:async(action,args)=>{
    calls.push([action,...args]);return action==='NotifyAccess'?'sent':'off';
  }});
  const access={origin,authorize:async value=>value==='fixture-owner'?()=>true:null};
  const app=appFor(origin,null,{desktop},{access,requestUiRoot:config.root});
  const request=(route,token,body,source=origin)=>app.request(origin+'/api/desktop/'+route,{
    headers:{host:new URL(origin).host,origin:source,'Cf-Access-Jwt-Assertion':token,'content-type':'application/json'},
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  assert.equal((await request('settings','')).status,403);
  assert.equal((await request('test','not-owner',{})).status,403);
  assert.equal((await request('startup','fixture-owner',{mode:'browser',previous:'off'},'https://other.example.test')).status,403);
  assert.equal((await request('test','fixture-owner',{url:'https://other.example.test'})).status,400);
  assert.deepEqual(calls,[]);
  assert.deepEqual(await (await request('settings','fixture-owner')).json(),{startup:'off',production:true,noticeError:false,...off});
  assert.equal((await request('test','fixture-owner',{})).status,200);
  assert.deepEqual(calls,[['StatusAccess',process.execPath],['NotifyAccess',origin,'0','0']]);
  for(const url of ['http://example.test','https://example.test/other','https://a@b.test','https://example.test:5555']){
    assert.throws(()=>createDesktopSettings({...config,port:4796,accessOrigin:url}),/Invalid Access/);
  }
});

test('enabling or changing preferences never replays old results or touches jobs',t=>{
  const {db}=fixture(t),calls=[];
  const poll=watchDesktopJobs(db,counts=>calls.push(counts));
  poll(off);
  db.exec("UPDATE jobs SET state='delivered' WHERE id='regular'");
  poll(both,true);
  db.exec("UPDATE jobs SET state='held' WHERE id='project'");
  poll({completed:true,held:false});poll(both,true);
  assert.deepEqual(calls,[]);
  db.exec("INSERT INTO jobs VALUES('fast','completed');INSERT INTO orch_runs VALUES('fast')");
  const count=()=>db.prepare('SELECT total_changes() n').get().n;
  const before=count();
  poll(both);poll(both);
  assert.deepEqual(calls,[{completed:1,held:0}]);
  assert.equal(count(),before);
});

test('settings persist locally, reject stale or invalid edits and preserve unexpected files',t=>{
  const {root}=fixture(t),settings=desktopPreferences(root);
  assert.deepEqual(settings.read(),off);
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.equal(settings.save(both,off),true);
  assert.deepEqual(desktopPreferences(root).read(),both);
  assert.equal(settings.save(off,off),false);
  assert.equal(settings.save({...both,path:'x'},both),false);
  const file=path.join(root,'desktop-notifications.json');
  fs.writeFileSync(file,'invalid');
  assert.throws(()=>settings.save(off,both));
  assert.equal(fs.readFileSync(file,'utf8'),'invalid');
});

test('desktop API is loopback-normal only, rejects foreign origins and never accepts paths or commands',async t=>{
  const config=fixture(t),calls=[];
  const desktop=createDesktopSettings({...config,command:async(name,args)=>{
    calls.push([name,args]);return name==='Status'?'off':name==='Notify'?'sent':'cancelled';
  }});
  const origin='http://127.0.0.1:5100',headers={host:'127.0.0.1:5100',origin,'content-type':'application/json'};
  const app=appFor(origin,null,{desktop},{localWithoutPairing:true,requestUiRoot:config.root});
  const post=(route,body,extra={})=>app.request(origin+'/api/desktop/'+route,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
  assert.equal((await post('startup',{mode:'browser',previous:'off'},{origin:'http://example.invalid'})).status,403);
  assert.equal((await post('startup',{mode:'browser',previous:'off',path:'x'})).status,400);
  assert.equal((await post('startup',{mode:'other',previous:'off'})).status,400);
  assert.equal((await post('notifications',{...both,completed:'yes',previous:off})).status,400);
  assert.equal((await post('test',{body:'arbitrary'})).status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await post('startup',{mode:'browser',previous:'off'})).status,403);
  assert.deepEqual(calls.shift(),['Apply',[process.execPath,'browser','off']]);
  assert.equal((await post('notifications',{...both,previous:off})).status,200);
  assert.equal((await post('notifications',{...off,previous:off})).status,409);
  assert.equal((await post('test',{})).status,200);
  assert.equal((await post('test',{})).status,429);
  assert.deepEqual(calls,[['Status',[process.execPath]],['Notify',['5100','0','0']]]);
  const paired=appFor(origin,'test-code',{desktop},{requestUiRoot:config.root});
  const cookie=(await paired.request(origin+'/api/pair',{method:'POST',headers,body:JSON.stringify({code:'test-code'})})).headers.get('set-cookie').split(';')[0];
  const res=await paired.request(origin+'/api/desktop/settings',{headers:{...headers,cookie}});
  assert.equal(res.status,404);
});

test('nonstandard instances cannot register startup and a failed notification is reported',async t=>{
  const calls=[];
  const desktop=createDesktopSettings({...fixture(t),standard:false,command:async action=>{calls.push(action);throw Error('simulated failure');}});
  assert.deepEqual(await desktop.get(),{...off,startup:'unavailable',noticeError:false});
  assert.equal((await desktop.post('startup',{mode:'browser',previous:'off'})).status,403);
  assert.equal((await desktop.post('test',{})).status,503);
  assert.equal((await desktop.get()).noticeError,true);
  assert.deepEqual(calls,['Notify']);
});

test('an enabled server detects completion with no browser clients and passes only counts to Windows',async t=>{
  const config=fixture(t),calls=[];
  desktopPreferences(config.root).save(both,off);
  const desktop=createDesktopSettings({...config,command:async(action,args)=>{
    calls.push([action,args]);return 'sent';
  }});
  const stop=desktop.start();t.after(stop);
  config.db.exec("UPDATE jobs SET state='delivered' WHERE id='regular';UPDATE jobs SET state='held' WHERE id='project'");
  await new Promise(resolve=>setTimeout(resolve,3300));
  assert.deepEqual(calls,[['Notify',['5100','1','1']]]);
});

test('startup requires a matching re-read and blocks duplicate changes during confirmation',async t=>{
  const config=fixture(t);
  let mode='off',confirm;
  const desktop=createDesktopSettings({...config,command:(action,args)=>{
    if(action==='Status')return mode;
    assert.equal(action,'Apply');
    return new Promise(resolve=>{confirm=()=>{mode=args[1];resolve(mode);};});
  }});
  const body={mode:'minimized',previous:'off'};
  const change=desktop.post('startup',body);
  assert.equal((await desktop.post('startup',body)).status,409);
  confirm();
  assert.equal((await change).value.startup,'minimized');
  const mismatch=createDesktopSettings({...config,command:async action=>action==='Status'?'off':'minimized'});
  assert.equal((await mismatch.post('startup',body)).status,409);
});

test('real Windows shortcut round trip in a private temporary folder, without changing Startup', {skip:process.platform!=='win32'},t=>{
  const {root}=fixture(t);
  const script=fileURLToPath(new URL('./windows-desktop.ps1',import.meta.url));
  const check=path.join(root,'shortcut-test.ps1');
  fs.writeFileSync(check,`\uFEFFparam($Helper,$Node)
$ErrorActionPreference='Stop'
. $Helper
$shell=New-Object -ComObject WScript.Shell
$link=Join-Path $PSScriptRoot 'LORD.lnk'
$entry=Join-Path $PSScriptRoot 'テスト 空白\\g6a\\start-normal-operation.mjs'
if((Get-LordLinkMode $shell $link $Node $entry) -ne 'off'){throw 'Initial value'}
if((Set-LordLinkMode $shell $link $Node $entry minimized off) -ne 'minimized'){throw 'Minimized'}
if((Set-LordLinkMode $shell $link $Node $entry browser off) -ne 'conflict'){throw 'Stale'}
if((Set-LordLinkMode $shell $link $Node $entry browser minimized) -ne 'browser'){throw 'Browser'}
if((Set-LordLinkMode $shell $link $Node $entry off browser) -ne 'off'){throw 'Disable'}
$foreign=$shell.CreateShortcut($link)
$foreign.TargetPath=$Node
$foreign.Description='Foreign'
$foreign.Save()
$bytes=[Convert]::ToBase64String([IO.File]::ReadAllBytes($link))
if((Set-LordLinkMode $shell $link $Node $entry off browser) -ne 'conflict'){throw 'Ownership'}
if([Convert]::ToBase64String([IO.File]::ReadAllBytes($link)) -cne $bytes){throw 'Foreign link modified'}
if((Get-LordNotice 2 1) -notmatch '完了 2 件、保留 1 件'){throw 'Counts'}
$prodLink=Join-Path $PSScriptRoot 'LORD-Access.lnk'
$prodEntry=Join-Path $PSScriptRoot 'テスト 空白\\g6a\\start-access-desktop.ps1'
if((Set-LordLinkMode $shell $prodLink $Node $prodEntry minimized off) -ne 'minimized'){throw 'Access minimized'}
if((Get-LordLinkMode $shell $prodLink $Node $entry) -ne 'conflict'){throw 'Wrong profile'}
if((Set-LordLinkMode $shell $prodLink $Node $prodEntry browser minimized) -ne 'browser'){throw 'Access browser'}
$saved=$shell.CreateShortcut($prodLink)
if($saved.Arguments -notlike '*start-access-desktop.ps1*' -or $saved.Arguments -match 'LORD_ACCESS_|https:'){throw 'Unsafe shortcut'}
if((Set-LordLinkMode $shell $prodLink $Node $prodEntry off browser) -ne 'off'){throw 'Access removal'}
if((Get-LordOrigin 'https://lord.example.test' $true) -ne 'https://lord.example.test'){throw 'Access URL'}
if((Get-LordOrigin 4798 $false) -ne 'http://127.0.0.1:4798'){throw 'Local URL'}
`);
  execFileSync(path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-STA','-File',check,script,process.execPath],{windowsHide:true,timeout:15000});
});
