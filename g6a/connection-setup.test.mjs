// UI-driven first connection: automatic local preparation, the owner's own official sign-in, and an
// effective-permission/usage check that runs the (fake) app-server inside the real Windows Job
// Object supervisor. No real Codex, sign-in, model, credentials or network.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {Core} from '../g2/core.mjs';
import {normalOperation} from './normal-operation.mjs';
import {appFor} from './server.mjs';
import {connectionSetup,spendStatement} from './connection-setup.mjs';

const origin='http://127.0.0.1:4798';
const fake=fileURLToPath(new URL('./fixtures/fake-codex-app-server.mjs',import.meta.url));
const node=fs.realpathSync(process.execPath),pin=createHash('sha256').update(fs.readFileSync(node)).digest('hex');
const spendDigest=createHash('sha256').update(spendStatement).digest('hex');
const owner={type:'chatgpt',email:'owner@example.invalid',planType:'pro'};

function fixture(t,scenario={account:owner},opts={}){
  const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-setup-test-'));
  // The owner's usual Codex home (via CODEX_HOME and %USERPROFILE%\.codex) holds personal files.
  // LORD must neither use nor read it; it prepares root/codex-home instead.
  const user=path.join(base,'user'),usual=path.join(user,'.codex'),other=path.join(base,'usual-codex-home');
  for(const d of [usual,other]){fs.mkdirSync(d,{recursive:true});for(const f of ['AGENTS.md','auth.json','config.toml'])fs.writeFileSync(path.join(d,f),'owner-private '+f);}
  const env={...process.env,CODEX_HOME:other,USERPROFILE:user,OPENAI_API_KEY:'synthetic-not-a-key'};
  const root=path.join(base,'data'),home=path.join(root,'codex-home');fs.mkdirSync(home,{recursive:true});
  const c=new Core(root);t.after(()=>{c.db.close();fs.rmSync(base,{recursive:true,force:true,maxRetries:10,retryDelay:200});});
  const set=x=>fs.writeFileSync(path.join(home,'fake-scenario.json'),JSON.stringify(x));set(scenario);
  const logins=[];let clock=Date.now();
  const setup=connectionSetup({root,exe:node,pin,argsPrefix:[fake],spawnLogin:x=>logins.push(x),now:()=>clock,env,...opts});
  const calls=()=>{try{return fs.readFileSync(path.join(home,'calls.log'),'utf8').trim().split('\n').filter(Boolean);}catch{return [];}};
  return {c,root,home,usual,other,env,setup,set,logins,calls,advance:ms=>{clock+=ms;}};
}
async function paired(app){
  const headers={Host:new URL(origin).host,Origin:origin,'Content-Type':'application/json'};
  const res=await app.request(origin+'/api/pair',{method:'POST',headers,body:JSON.stringify({code:'paired-for-test'})});
  headers.Cookie=res.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
  return (route,body)=>app.request(origin+'/api/'+route,{headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
}
const caps=async request=>(await request('ui-capabilities')).json();

test('screen flow: prepare → official sign-in → effective check → owner spend confirmation → consultation can send; nothing is sent',{timeout:120000},async t=>{
  const f=fixture(t,{account:null}),core=normalOperation(f.c,{setup:f.setup}),request=await paired(appFor(origin,'paired-for-test',core));
  let x=await caps(request);
  assert.deepEqual([x.connections.consultation.state,x.connections.consultation.reason],['setup-required','environment-incomplete']);
  assert.equal(x.connectionSetup.roles.consultation.step,'prepare');
  const {id}=await (await request('dialogs',{})).json();
  assert.equal((await (await request('dialogs')).json())[0].canSend,false,'drafting works before connecting');

  assert.deepEqual(await (await request('connection/prepare',{})).json(),{ok:true});
  assert.ok(fs.statSync(path.join(f.root,'job-proof')).isDirectory());
  x=await caps(request);assert.equal(x.connectionSetup.roles.consultation.step,'login');
  assert.equal((await request('connection/login',{extra:1})).status,400);
  assert.deepEqual(await (await request('connection/login',{})).json(),{opened:true});
  assert.deepEqual(f.logins.map(({exe,args})=>({exe,args})),[{exe:node,args:['-c','forced_login_method=chatgpt','login']}],'the official CLI sign-in, nothing else');
  assert.equal(f.logins[0].env.CODEX_HOME,fs.realpathSync(f.home),'sign-in pinned to the dedicated home');
  assert.equal(f.logins[0].env.OPENAI_API_KEY,undefined,'the login helper does not inherit API credentials');

  // Not signed in yet: the check says so and nothing becomes sendable.
  let r=await (await request('connection/check',{})).json();
  assert.deepEqual([r.ok,r.reason],[false,'sign-in-required']);
  x=await caps(request);assert.equal(x.connections.consultation.reason,'sign-in-required');

  f.set({account:owner,credits:{hasCredits:true,unlimited:false}});
  r=await (await request('connection/check',{})).json();
  assert.equal(r.reason,'credits-present');
  x=await caps(request);assert.deepEqual(x.connectionSetup.roles.consultation,{reason:'credits-present',step:'check'});
  assert.equal((await (await request('dialogs')).json())[0].canSend,false);
  f.set({account:owner});
  r=await (await request('connection/check',{})).json();
  assert.deepEqual([r.ok,r.reason,r.roles.workspace.ok],[true,null,true]);
  x=await caps(request);
  assert.deepEqual([x.connections.consultation.state,x.connections.consultation.reason],['setup-required','spend-unconfirmed'],'LORD cannot verify spending; the owner must confirm');
  assert.equal(x.connectionSetup.account.plan,'pro');
  assert.equal((await request('connection/spend',{confirmed:true,statement:'other'})).status,409);
  assert.deepEqual(await (await request('connection/spend',{confirmed:true,statement:spendDigest})).json(),{confirmed:true});

  x=await caps(request);
  assert.equal(x.connections.consultation.state,'ready');assert.equal(x.consultationUnqualified,false);
  assert.deepEqual(x.workTargets,{new:true,existing:false,automaticNew:true});
  assert.deepEqual([x.connections.workspace.state,x.connections.workspace.reason],['ready',null]);
  assert.equal((await (await request('dialogs')).json()).find(d=>d.id===id).canSend,true);
  // Connection permission is not a send or an approval.
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  assert.ok(!f.calls().some(m=>/^(thread|turn)\//.test(m)),'no thread or model request during setup: '+f.calls().join(','));
  // Nothing identifying or secret is kept by LORD.
  const saved=fs.readFileSync(path.join(f.root,'connection-setup.json'),'utf8');
  assert.doesNotMatch(saved,/owner@example|token|secret/i);
  // The check ran under the Job Object and its accounting proved the area ended.
  assert.equal(JSON.parse(saved).checks.consultation.areaSettled,true);
});

test('funding selection defaults to included, needs new consent for existing credits, and cannot enable unbounded extra charges',{timeout:60000},async t=>{
  const f=fixture(t,{account:owner,credits:{hasCredits:true,unlimited:false}});
  const request=await paired(appFor(origin,'paired-for-test',normalOperation(f.c,{setup:f.setup})));
  assert.equal(f.setup.view().fundingMode,'included-only');
  f.setup.prepare();assert.equal((await f.setup.check()).reason,'credits-present');
  assert.equal((await request('connection/funding',{mode:'existing-credits',previous:'included-only'})).status,200);
  assert.equal((await request('connection/funding',{mode:'paid',previous:'included-only'})).status,409);
  assert.equal(f.setup.view().fundingMode,'existing-credits');
  assert.equal(f.setup.environment.lease.noAdditionalSpend,false);
  assert.equal((await f.setup.check()).ok,true);
  assert.throws(()=>f.setup.confirmSpend({confirmed:true,statement:spendDigest}));
  f.setup.confirmSpend({confirmed:true,statement:f.setup.view().spendDigest});
  assert.equal(f.setup.environment.lease.noAdditionalSpend,true);
  const {id}=await (await request('dialogs',{})).json();
  assert.equal((await request(`dialogs/${id}/turn`,{fundingMode:'included-only'})).status,409);
  assert.equal(f.c.q('select count(*) n from attempts').n,0);
  await request('connection/funding',{mode:'paid'});
  assert.equal((await f.setup.check()).reason,'paid-limit-unavailable');
  assert.equal(f.setup.environment.lease.noAdditionalSpend,false);
  await request('connection/funding',{mode:'included-only'});
  assert.equal(f.setup.environment.lease.noAdditionalSpend,false);
});

test('expiry: a sign-in failure during a send asks to reconnect; stale, changed or exhausted states never stay ready',{timeout:180000},async t=>{
  const f=fixture(t);
  assert.equal(f.setup.prepare().ok,true);
  assert.throws(()=>f.setup.confirmSpend({confirmed:true,statement:spendDigest}),/passing connection check/);
  assert.equal((await f.setup.check()).ok,true);f.setup.confirmSpend({confirmed:true,statement:spendDigest});
  const env=f.setup.environment;
  assert.deepEqual(env.status({role:'consultation'}),{reason:null});
  assert.equal(env.lease.isolated,true);assert.equal(env.lease.noAdditionalSpend,true);assert.equal(env.lease.useExistingAuth,true);
  assert.equal(env.lease.home,fs.realpathSync(f.home));
  env.transportFailed('consultation',Error('subscription authentication required'));
  assert.deepEqual(env.status({role:'consultation'}),{reason:'sign-in-expired'});
  f.set({account:null});
  assert.equal((await f.setup.check()).reason,'sign-in-expired');
  f.set({account:owner});assert.equal((await f.setup.check()).ok,true);
  // B1: the old spend confirmation does not survive the expiry.
  assert.deepEqual(env.status({role:'consultation'}),{reason:'spend-unconfirmed'});assert.equal(env.lease.noAdditionalSpend,false);
  f.setup.confirmSpend({confirmed:true,statement:spendDigest});
  assert.deepEqual(env.status({role:'consultation'}),{reason:null});
  f.advance(25*3600*1000);
  assert.deepEqual(env.status({role:'consultation'}),{reason:'not-confirmed'},'a day-old check must be repeated');
  assert.equal(f.setup.detail('consultation').reason,'check-stale');
  for(const [scenario,reason] of [[{account:owner,used:100},'quota-exhausted'],[{account:owner,credits:{hasCredits:true,unlimited:false,balance:'5'}},'credits-present'],
    [{account:{type:'apiKey'}},'account-not-subscription'],[{account:owner,network:true},'unsafe-config'],[{account:owner,skills:[{name:'x',enabled:true}]},'personal-skills'],
    [{accountError:true},'sign-in-required'],[{account:owner,limitsError:true},'quota-unknown']]){
    f.set(scenario);const r=await f.setup.check();
    assert.equal(r.ok,false,reason);assert.equal(r.reason,reason);
    assert.notEqual(env.status({role:'consultation'}).reason,null);
  }
});

test('owner MCP servers are disabled for LORD by override (settings untouched); personal instructions and other Codex versions are refused',{timeout:120000},async t=>{
  const f=fixture(t,{account:owner,mcp:{github:{enabled:true,command:'x'},off:{enabled:false}}});
  f.setup.prepare();
  const r=await f.setup.check();assert.equal(r.ok,true);f.setup.confirmSpend({confirmed:true,statement:spendDigest});
  assert.deepEqual(f.setup.environment.lease.disableMcpNames.sort(),['github','off']);
  fs.writeFileSync(path.join(f.home,'AGENTS.md'),'personal');
  assert.equal((await f.setup.check()).reason,'personal-instructions');
  fs.rmSync(path.join(f.home,'AGENTS.md'));
  const other=fixture(t,{account:owner},{pin:'0'.repeat(64)});
  assert.deepEqual(other.setup.prepare(),{ok:false,reason:'codex-version-mismatch'});
  assert.equal(other.setup.detail('consultation').step,'prepare');
  const missing=fixture(t,{account:owner},{exe:path.join(os.tmpdir(),'no-such-codex.exe')});
  assert.deepEqual(missing.setup.prepare(),{ok:false,reason:'codex-not-installed'});
  assert.deepEqual(missing.setup.environment.status({role:'consultation'}),{reason:'environment-incomplete'});
});

test('B1: a new sign-in, an expiry found by the check, or a plan change invalidates the owner spend confirmation',{timeout:180000},async t=>{
  const f=fixture(t,{account:{...owner,planType:'plus'}}),env=f.setup.environment;
  f.setup.prepare();assert.equal((await f.setup.check()).ok,true);f.setup.confirmSpend({confirmed:true,statement:spendDigest});
  assert.deepEqual(env.status({role:'consultation'}),{reason:null});
  // Plan changed (e.g. another account or a changed contract) – same sign-in session.
  f.set({account:{...owner,planType:'pro'}});assert.equal((await f.setup.check()).ok,true);
  assert.deepEqual([env.status({role:'consultation'}).reason,env.lease.noAdditionalSpend,env.qualified({role:'consultation'})],['spend-unconfirmed',false,false]);
  f.setup.confirmSpend({confirmed:true,statement:spendDigest});assert.equal(env.qualified({role:'consultation'}),true);
  // Opening the official sign-in again.
  await f.setup.openLogin();assert.equal((await f.setup.check()).ok,true);
  assert.equal(env.status({role:'consultation'}).reason,'spend-unconfirmed');
  f.setup.confirmSpend({confirmed:true,statement:spendDigest});assert.equal(env.qualified({role:'consultation'}),true);
  // Expiry discovered by the check itself (signed out outside LORD), then signed in again.
  f.set({account:null});assert.equal((await f.setup.check()).reason,'sign-in-expired');
  assert.throws(()=>f.setup.confirmSpend({confirmed:true,statement:spendDigest}));
  f.set({account:{...owner,planType:'pro'}});assert.equal((await f.setup.check()).ok,true);
  assert.deepEqual([env.status({role:'consultation'}).reason,env.lease.noAdditionalSpend],['spend-unconfirmed',false]);
  assert.equal(f.setup.view().spendConfirmedAt,null);
  // An unchanged re-check keeps a current confirmation.
  f.setup.confirmSpend({confirmed:true,statement:spendDigest});assert.equal((await f.setup.check()).ok,true);
  assert.deepEqual(env.status({role:'consultation'}),{reason:null});
});

test('dedicated home: prepared under the root even when the usual home has AGENTS.md; login, check and send lease all use it; usual home untouched',{timeout:120000},async t=>{
  const f=fixture(t),snapshot=d=>Object.fromEntries(fs.readdirSync(d).map(n=>[n,fs.readFileSync(path.join(d,n),'utf8')]));
  const before=[snapshot(f.usual),snapshot(f.other)];
  assert.deepEqual(f.setup.prepare(),{ok:true});
  const env=f.setup.environment,home=fs.realpathSync(f.home);
  assert.equal(env.lease.home,home);assert.notEqual(home.toLowerCase(),f.other.toLowerCase());
  await f.setup.openLogin();assert.equal(f.logins.at(-1).env.CODEX_HOME,home);
  const r=await f.setup.check();assert.equal(r.ok,true,'the usual home AGENTS.md is not consulted: '+r.reason);
  f.setup.confirmSpend({confirmed:true,statement:spendDigest});
  assert.deepEqual(env.status({role:'consultation'}),{reason:null});
  // The fake app-server reads CODEX_HOME: its call log lives only in the dedicated home.
  assert.ok(fs.existsSync(path.join(home,'calls.log')));
  assert.deepEqual([snapshot(f.usual),snapshot(f.other)],before,'usual homes neither changed nor written');
  assert.doesNotMatch(fs.readFileSync(path.join(f.root,'connection-setup.json'),'utf8'),/owner-private|usual-codex-home|\.codex/);
});

test('dedicated home: an earlier connection prepared on the usual home is not reused (prepare, checks, spend all reset)',{timeout:120000},async t=>{
  const f=fixture(t),env=f.setup.environment,file=path.join(f.root,'connection-setup.json');
  // State as left by the previous build: prepared/checked/confirmed on the usual home.
  const at=Date.now(),check={ok:true,at,home:f.other,account:{type:'chatgpt',plan:'pro'},exeStat:null,disabledMcp:[]};
  fs.writeFileSync(file,JSON.stringify({v:1,prepared:{at,ok:true,exe:node,exeStat:null,home:f.other,proofRoot:f.root,powershell:node},login:{openedAt:at},checks:{consultation:check,workspace:check},signInEpoch:0,spend:{at,statement:spendDigest,epoch:0,plan:'pro'}}));
  assert.deepEqual(f.setup.detail('consultation'),{reason:'not-prepared',step:'prepare'});
  assert.deepEqual([env.lease.isolated,env.lease.home,env.lease.noAdditionalSpend,env.qualified({role:'consultation'})],[false,undefined,false,false]);
  assert.equal(f.setup.view().prepared,false);
  assert.deepEqual(f.setup.prepare(),{ok:true});
  const s=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual([s.checks,s.spend,s.login,s.signInEpoch],[undefined,undefined,undefined,1]);
  assert.deepEqual(f.setup.detail('consultation'),{reason:'sign-in-required',step:'login'});
  assert.throws(()=>f.setup.confirmSpend({confirmed:true,statement:spendDigest}));
});

test('dedicated home: unsafe locations are refused',async t=>{
  const f=fixture(t),outside=path.join(path.dirname(f.root),'elsewhere');
  for(const home of [outside,f.root,path.join(f.root,'job-proof','h'),path.join(f.root,'ws-x')]){
    const s=connectionSetup({root:f.root,exe:node,pin,home,env:f.env});
    assert.deepEqual(s.prepare(),{ok:false,reason:'home-conflict'},home);
  }
  // A usual home placed inside the root is not taken over.
  const inner=path.join(f.root,'usual');fs.mkdirSync(inner);
  assert.deepEqual(connectionSetup({root:f.root,exe:node,pin,home:inner,env:{...f.env,CODEX_HOME:inner}}).prepare(),{ok:false,reason:'home-conflict'});
  // A junction instead of a real folder is refused.
  const link=path.join(f.root,'linked-home');fs.symlinkSync(outside+'-target',link,'junction');fs.mkdirSync(outside+'-target');
  assert.deepEqual(connectionSetup({root:f.root,exe:node,pin,home:link,env:f.env}).prepare(),{ok:false,reason:'home-conflict'});
});
