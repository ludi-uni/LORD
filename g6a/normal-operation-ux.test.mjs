// First-run / daily-use UX boundaries for the normal (non-production) operation.
// No model, no authentication, no network: registrations are local fakes that never send.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Core} from '../g2/core.mjs';
import {normalOperation} from './normal-operation.mjs';
import {appFor} from './server.mjs';
import {devicePairing} from './device-pairing.mjs';
import {connectionStatus} from './connections.mjs';

const origin='http://127.0.0.1:4798';
function local(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-ux-test-')),c=new Core(root);
  t.after(()=>{c.db.close();fs.rmSync(root,{recursive:true,force:true});});
  return c;
}
async function paired(app,code='paired-for-test'){
  const headers={Host:new URL(origin).host,Origin:origin,'Content-Type':'application/json'};
  const res=await app.request(origin+'/api/pair',{method:'POST',headers,body:JSON.stringify({code})});
  assert.equal(res.status,200);
  const cookies=res.headers.getSetCookie();headers.Cookie=cookies.map(x=>x.split(';')[0]).join('; ');
  const request=(route,body)=>app.request(origin+'/api/'+route,{headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
  return {request,cookies,headers};
}
const lease={isolated:true,noAdditionalSpend:true,settle(){}};
// A fake that claims qualification but whose transport is never reached by these tests.
const qualifiedEnv=extra=>({environment:{lease,qualified:()=>true,...extra}});

test('first run: unregistered environment is reported as setup, never as connected; drafting stays possible',async t=>{
  const c=local(t),core=normalOperation(c),{request}=await paired(appFor(origin,'paired-for-test',core));
  const caps=await (await request('ui-capabilities')).json();
  assert.equal(caps.publicTrial,true);
  assert.deepEqual([caps.connections.consultation.state,caps.connections.consultation.reason],['setup-required','environment-not-registered']);
  assert.equal(caps.connections.consultation.label,'OpenAI Codex');
  assert.notEqual(caps.connections.workspace.state,'ready');
  const {id}=await (await request('dialogs',{})).json();
  const row=(await (await request('dialogs')).json()).find(x=>x.id===id);
  assert.equal(row.canSend,false);assert.equal(row.sendBlocked,'connection');
  assert.equal((await request('dialogs/'+id+'/turn',{})).status,409);
  assert.equal(c.q('select count(*) n from attempts').n,0);
});

test('qualified consultation shows ready and enables the send UI; workspace still needs registered targets',async t=>{
  const c=local(t),core=normalOperation(c,{registration:qualifiedEnv()}),{request}=await paired(appFor(origin,'paired-for-test',core));
  const caps=await (await request('ui-capabilities')).json();
  assert.equal(caps.connections.consultation.state,'ready');assert.equal(caps.consultationUnqualified,false);
  assert.deepEqual([caps.connections.workspace.state,caps.connections.workspace.reason],['setup-required','target-not-registered']);
  const {id}=await (await request('dialogs',{})).json();
  const row=(await (await request('dialogs')).json()).find(x=>x.id===id);
  assert.equal(row.canSend,true);assert.equal(row.sendBlocked,undefined);
});

test('another provider is never sent through Codex and is reported as unsupported (no fallback)',async t=>{
  const c=local(t),core=normalOperation(c,{registration:qualifiedEnv({providers:{consultation:'claude-code'}})}),{request}=await paired(appFor(origin,'paired-for-test',core));
  const caps=await (await request('ui-capabilities')).json();
  assert.deepEqual([caps.connections.consultation.state,caps.connections.consultation.reason],['setup-required','provider-unsupported']);
  assert.equal(caps.connections.workspace.provider,'openai-codex');
  const {id}=await (await request('dialogs',{})).json();
  assert.equal((await (await request('dialogs')).json()).find(x=>x.id===id).canSend,false);
  assert.equal((await request('dialogs/'+id+'/turn',{})).status,409);
  assert.equal(c.q('select count(*) n from attempts').n,0);
});

test('expired sign-in / changed config / failing status probe block sending and ask to reconnect',async t=>{
  for(const [status,reason] of [[()=>({reason:'sign-in-expired'}),'sign-in-expired'],[()=>({reason:'configuration-changed'}),'configuration-changed'],[()=>{throw Error('probe');},'not-confirmed'],[()=>'weird','not-confirmed'],[()=>({}),'not-confirmed']]){
    const c=local(t),core=normalOperation(c,{registration:qualifiedEnv({status})}),{request}=await paired(appFor(origin,'paired-for-test',core));
    const caps=await (await request('ui-capabilities')).json();
    assert.equal(caps.connections.consultation.state,'reconnect-required');assert.equal(caps.connections.consultation.reason,reason);
    assert.equal(caps.consultationUnqualified,true);
    const {id}=await (await request('dialogs',{})).json();
    assert.equal((await request('dialogs/'+id+'/turn',{})).status,409);
    assert.equal(c.q('select count(*) n from attempts').n,0);
  }
  assert.equal(connectionStatus(qualifiedEnv({status:()=>({reason:null})}),{role:'consultation',leaseOk:true,qualified:true}).state,'ready');
});

test('remembered browser keeps working after a restart; unknown, expired and forgotten devices do not',async t=>{
  const c=local(t),file=path.join(c.root,'paired-devices.json');let clock=Date.now();
  const pairing=devicePairing(file,{days:30,now:()=>clock});
  const first=await paired(appFor(origin,'code-one',normalOperation(c),{pairing}),'code-one');
  const device=first.cookies.find(x=>x.startsWith('lord_device='));
  assert.match(device,/HttpOnly; SameSite=Strict; Path=\/api; Max-Age=2592000/);
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),new RegExp(device.split(';')[0].split('=')[1]));
  // Restart: new process secret and code, same remembered-device file.
  const restarted=appFor(origin,'code-two',normalOperation(c),{pairing:devicePairing(file,{now:()=>clock})});
  const get=cookie=>restarted.request(origin+'/api/system',{headers:{Host:new URL(origin).host,...(cookie?{Cookie:cookie}:{})}});
  assert.equal((await get(device.split(';')[0])).status,200);
  assert.equal((await get()).status,401);
  assert.equal((await get('lord_device='+'0'.repeat(64))).status,401);
  assert.equal((await get('lord_device=not-hex')).status,401);
  clock+=31*86400*1000;
  assert.equal((await get(device.split(';')[0])).status,401,'expired device must pair again');
  clock-=31*86400*1000;pairing.forgetAll();
  assert.equal((await get(device.split(';')[0])).status,401);
  // maxDevices=1 keeps only the newest device.
  const single=devicePairing(path.join(c.root,'single.json'),{maxDevices:1});const a=single.issue(),b=single.issue();
  assert.equal(single.verify(a),false);assert.equal(single.verify(b),true);
  // Without the option (production callers) no device cookie is issued.
  const plain=await paired(appFor(origin,'code-three',normalOperation(c)),'code-three');
  assert.ok(!plain.cookies.some(x=>x.startsWith('lord_device=')));
});

test('launcher: loopback only, no pairing across restart, and a second start only reopens the page',{timeout:60000},async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-ux-launch-')),port=4990+Math.floor(Math.random()*8),o=`http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(root,'ui','assets'),{recursive:true});
  fs.writeFileSync(path.join(root,'ui','index.html'),'<script type="module" src="/request-ui/assets/fixture.js"></script>');
  fs.writeFileSync(path.join(root,'ui','assets','fixture.js'),'// fixture');
  const script=fileURLToPath(new URL('./start-normal-operation.mjs',import.meta.url)),env={...process.env,LORD_PHASE1_ROOT:root,LORD_PHASE1_PORT:String(port),LORD_NO_OPEN:'1'};
  const procs=[];t.after(async()=>{for(const p of procs)if(p.exitCode===null&&p.signalCode===null){const gone=new Promise(r=>p.once('exit',r));p.kill();await gone;}fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});});
  const start=(override={})=>new Promise((done,fail)=>{const p=spawn(process.execPath,[script],{env:{...env,...override},cwd:path.dirname(script)});procs.push(p);let out='',err='';
    p.stdout.on('data',d=>{out+=d;if(out.includes(`LORDを起動しました： ${o}/request-ui/`))done({p,out,err,ready:true});});p.stderr.on('data',d=>err+=d);p.on('exit',()=>done({p,out,err,exited:true}));p.on('error',fail);});
  const one=await start();assert.ok(one.ready,'server did not start');
  const post=(route,Origin)=>fetch(o+route,{method:'POST',headers:{Origin,'Content-Type':'application/json'},body:'{}'});
  assert.equal((await post('/api/pair',o)).status,404);
  assert.equal((await post('/api/dialogs','http://example.invalid')).status,403);
  assert.equal((await post('/api/dialogs',o)).status,200);
  assert.equal((await fetch(o+'/request-ui/')).status,200);
  assert.equal((await fetch(o+'/api/system')).status,200);
  const localPost=(route,body)=>fetch(o+'/api/'+route,{method:'POST',headers:{Origin:o,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await localPost('orchestration/connections',{id:'codex',previous:[],classifications:['oss']})).status,200);
  const p=await (await localPost('orchestration/projects',{name:'Local test',classification:'oss',allowed:['codex'],roles:{planner:'codex',worker:'codex',reviewer:'codex'}})).json();
  assert.ok(p.id);
  const workspace='project-workspace/'+p.id;
  const session=await (await localPost(workspace+'/sessions',{title:'Local draft',key:crypto.randomUUID()})).json();
  assert.ok(session.id);
  const goal=await (await localPost(workspace+'/goals',{dialogId:session.id,decisionIds:[],specificationId:null,body:{
    purpose:'Draft only',requirements:['Record'],successCriteria:['Readable'],scope:['Local'],constraints:[],delegation:[],budget:{maxCalls:0,maxRuns:0,maxJPY:0}
  }})).json();
  assert.ok(goal.id);
  const again=await start();assert.equal(again.exited,true);assert.match(again.out,/既に起動しています/);
  const otherRoot=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-ux-other-root-'));t.after(()=>fs.rmSync(otherRoot,{recursive:true,force:true,maxRetries:10,retryDelay:200}));
  const differentRoot=await start({LORD_PHASE1_ROOT:otherRoot});assert.equal(differentRoot.exited,true);assert.match(differentRoot.err,/使用元を、このデータフォルダーの LORD と確認できません/);assert.equal(fs.existsSync(path.join(otherRoot,'lord-instance.lock')),false);
  const lockFile=path.join(root,'lord-instance.lock'),savedLock=fs.readFileSync(lockFile);
  fs.writeFileSync(lockFile,JSON.stringify({pid:one.p.pid+1,at:Date.now()}));
  const mismatchedLock=await start();assert.equal(mismatchedLock.exited,true);assert.match(mismatchedLock.err,/使用元を、このデータフォルダーの LORD と確認できません/);
  fs.writeFileSync(lockFile,savedLock);
  const asset=path.join(root,'ui','assets','fixture.js');
  fs.unlinkSync(asset);
  const broken=await start();assert.ok(broken.exited);assert.match(broken.err,/fixture\.js/);
  fs.writeFileSync(asset,'// restored');
  one.p.kill();await new Promise(r=>one.p.once('exit',r));
  const two=await start();assert.ok(two.ready);
  const saved=await (await fetch(o+'/api/'+workspace)).json();
  assert.equal(saved.sessions[0].id,session.id);
  assert.equal(saved.goals[0].id,goal.id);
  assert.equal(saved.goals[0].state,'draft');
  assert.deepEqual(saved.runs,[]);
  assert.equal((await fetch(o+'/api/system')).status,200,'no code or cookie is required after restart');
});

test('launcher refuses a port held by another program instead of claiming LORD is running',{timeout:30000},async t=>{
  const {createServer}=await import('node:http'),port=4980+Math.floor(Math.random()*8),root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-ux-foreign-port-'));let requests=0;
  const other=createServer((q,r)=>{requests++;r.end('not lord');});await new Promise(r=>other.listen(port,'127.0.0.1',r));t.after(()=>{other.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});});
  const script=fileURLToPath(new URL('./start-normal-operation.mjs',import.meta.url));
  const p=spawn(process.execPath,[script],{env:{...process.env,LORD_PHASE1_ROOT:root,LORD_PHASE1_PORT:String(port),LORD_NO_OPEN:'1'},cwd:path.dirname(script)});
  let err='';p.stderr.on('data',d=>err+=d);const code=await new Promise(r=>p.on('exit',r));
  assert.equal(code,1);assert.match(err,/使用元を、このデータフォルダーの LORD と確認できません/);assert.equal(requests,0,'unrecognized listener must not receive an HTTP probe');
});
