// First-run connection setup for the normal (non-production) operation, driven from the UI.
// Replaces the hand-written registration.mjs environment for the Codex connection only.
//
// What this module does automatically (local, no provider contact):
//   - locate the installed Codex CLI and require the approved (pinned) version; never install/update it
//   - locate the Windows Job Object supervisor and PowerShell; create the protected proof folder
// What the owner does in person:
//   - the official Codex sign-in (LORD opens the official `codex login` window; LORD never sees,
//     stores, copies or reads credentials – Codex keeps them in its own standard store)
//   - confirm in the contract screen that no additional spending is possible (LORD cannot verify it)
//   - press "接続を確認": starts the app-server under a Job Object, reads the effective config,
//     account kind and usage windows only. No thread, no turn, no model request.
// A passed check only opens the possibility to send. Each consultation send and each execution
// approval stays a separate, explicit owner action.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {bindWindowsWorkspaceJob} from '../g4b/windows-workspace-job.mjs';
import {openWorkspaceProcess} from '../g4b/workspace-process.mjs';
import {normalWorkspaceFlags} from '../g4b/codex-workspace-turn.mjs';
import {codexWorkspaceConfig} from '../g4b/codex-edit-profile.mjs';
import {creditBlock,fundingLabels,hasUsableCredits,includedOnly} from '../g4b/codex-funding.mjs';
import {policy,cost} from '../g3b/live-adapter.mjs';

export const setupRoles=Object.freeze(['consultation','workspace']);
const stateVersion=1,maxAgeMs=24*3600*1000;
export const spendStatement='契約画面で、既存のプラン枠だけを使い、追加購入・自動補充・従量課金（API）への切り替え・超過請求が起こらない設定であることを、私自身が確認しました。';
const creditStatement='Codex の利用枠に加えて既存クレジットの消費を許可します。ChatGPT の利用設定で自動補充・超過請求が無効であり、追加購入や API 課金への切り替えは許可しません。';
const modeOf=s=>Object.hasOwn(fundingLabels,s.fundingMode)?s.fundingMode:includedOnly;
const statementFor=s=>modeOf(s)==='existing-credits'?creditStatement:spendStatement;
const digestFor=s=>createHash('sha256').update(statementFor(s)).digest('hex');
const sha256File=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const statOf=file=>{const s=fs.statSync(file);return {size:s.size,mtimeMs:Math.trunc(s.mtimeMs)};};
const sameStat=(a,b)=>!!a&&!!b&&a.size===b.size&&a.mtimeMs===b.mtimeMs;
const jobEnded=area=>area?.kind==='windows-job-v1'&&Number.isSafeInteger(area.pid)&&area.pid>0&&Number.isSafeInteger(area.total)&&area.total>0&&area.active===0&&Number.isSafeInteger(area.exitCode)&&typeof area.stopRequested==='boolean';
const baseEnvKeys=['WINDIR','SystemRoot','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA'];
const mcpName=/^[A-Za-z0-9_-]{1,100}$/;

// Reasons are user-facing keys (see request-ui connectionReason). Each says why it cannot be
// automated, not only that something failed.
export const setupReasons=Object.freeze({
  'not-prepared':'environment-incomplete',
  'unsupported-platform':'environment-incomplete',
  'codex-not-installed':'environment-incomplete',
  'codex-version-mismatch':'configuration-changed',
  'job-supervisor-missing':'environment-incomplete',
  'home-conflict':'environment-incomplete',
  'sign-in-required':'sign-in-required',
  'sign-in-expired':'sign-in-expired',
  'account-not-subscription':'account-not-eligible',
  'quota-exhausted':'quota-unavailable',
  'quota-unknown':'quota-unavailable',
  'credits-present':'spend-unconfirmed',
  'credits-unconfirmed':'spend-unconfirmed',
  'paid-limit-unavailable':'spend-unconfirmed',
  'funding-changed':'spend-unconfirmed',
  'spend-unconfirmed':'spend-unconfirmed',
  'personal-instructions':'unsafe-settings',
  'personal-skills':'unsafe-settings',
  'unsafe-config':'unsafe-settings',
  'check-not-settled':'not-confirmed',
  'check-failed':'not-confirmed',
  'check-stale':'not-confirmed',
  'configuration-changed':'configuration-changed',
  'not-checked':'not-confirmed'
});

export function connectionSetup({root,exe,home,powershell,pin=codexWorkspaceConfig().cliSHA256,
  argsPrefix=[],spawnLogin=null,now=Date.now,env=process.env,jobScripts=fileURLToPath(new URL('../scripts/',import.meta.url))}={}){
  assert.ok(typeof root==='string'&&path.isAbsolute(root),'setup root required');
  const file=path.join(root,'connection-setup.json');
  const defaults={
    exe:exe??path.join(env.LOCALAPPDATA??'',  'Programs/OpenAI/Codex/bin/codex.exe'),
    // A LORD-only Codex home under the non-production root. The owner's usual home (CODEX_HOME or
    // %USERPROFILE%\.codex) is never used, read or copied; the owner signs in here once.
    home:path.resolve(home??path.join(root,'codex-home')),
    powershell:powershell??path.join(env.SystemRoot??'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  };
  let busy=false;
  const load=()=>{try{const v=JSON.parse(fs.readFileSync(file,'utf8'));return v?.v===stateVersion&&typeof v==='object'?v:{v:stateVersion};}catch{return {v:stateVersion};}};
  const save=s=>{const tmp=path.join(root,`.connection-setup.${process.pid}.tmp`);fs.writeFileSync(tmp,JSON.stringify(s),{flush:true});fs.renameSync(tmp,file);};
  const update=fn=>{const s=load();fn(s);save(s);return s;};
  const canonical=p=>{try{return fs.realpathSync(p);}catch{return null;}};
  const same=(a,b)=>path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
  const inside=(parent,child)=>{const r=path.relative(path.resolve(parent).toLowerCase(),path.resolve(child).toLowerCase());return r!==''&&!r.startsWith('..')&&!path.isAbsolute(r);};
  // Homes LORD must not use: the owner's usual Codex home(s) and the older qualified-route home.
  const foreignHomes=()=>[env.CODEX_HOME,env.USERPROFILE&&path.join(env.USERPROFILE,'.codex'),policy.home].filter(x=>typeof x==='string'&&x);
  // The dedicated home: a real directory (no link/junction) strictly inside the setup root, not a
  // foreign home and not overlapping one, not the proof folder or a work area. Creates it if missing.
  function dedicatedHome(){
    const h=defaults.home;
    if(!inside(root,h)||same(h,path.join(root,'job-proof'))||inside(path.join(root,'job-proof'),h)||/^ws-/i.test(path.relative(root,h)))return null;
    if(foreignHomes().some(f=>same(f,h)||inside(f,h)||inside(h,f)))return null;
    fs.mkdirSync(h,{recursive:true});
    const st=fs.lstatSync(h);
    if(!st.isDirectory()||st.isSymbolicLink()||canonical(h)!==h)return null;
    return h;
  }
  // Prepared state is only current for the dedicated home of this build.
  const currentPrepared=s=>s.prepared?.ok===true&&same(s.prepared.home,defaults.home)?s.prepared:null;

  function prepare(){
    const fail=reason=>{update(s=>{s.prepared={at:now(),ok:false,reason};});return {ok:false,reason};};
    if(process.platform!=='win32')return fail('unsupported-platform');
    const exePath=canonical(defaults.exe);
    if(!exePath||!fs.statSync(exePath).isFile())return fail('codex-not-installed');
    // The approved version is pinned. LORD never installs, updates or replaces Codex itself.
    if(sha256File(exePath)!==pin)return fail('codex-version-mismatch');
    const ps=canonical(defaults.powershell);
    if(!ps||!['workspace-job.ps1','workspace-job.cs'].every(f=>fs.existsSync(path.join(jobScripts,f))))return fail('job-supervisor-missing');
    const homePath=dedicatedHome();
    if(!homePath)return fail('home-conflict');
    assert.ok(cost.maxAdditionalSpendJPY===0&&!cost.purchase&&!cost.apiFallback&&!cost.paidCreditConsumption&&!cost.automaticReload);
    const proofRoot=path.join(root,'job-proof');fs.mkdirSync(proofRoot,{recursive:true});
    const prepared={at:now(),ok:true,exe:exePath,exeStat:statOf(exePath),home:homePath,proofRoot:fs.realpathSync(proofRoot),powershell:ps};
    update(s=>{
      // Switching to (another) home: nothing from the earlier connection carries over —
      // not the sign-in, the checks, the expiry state nor the owner's spend confirmation.
      if(!s.prepared?.home||!same(s.prepared.home,homePath)){delete s.login;delete s.checks;delete s.expired;s.signInEpoch=(s.signInEpoch??0)+1;delete s.spend;}
      s.prepared=prepared;
    });
    return {ok:true};
  }

  // Opens the official Codex sign-in in its own window. LORD does not read its output.
  async function openLogin(){
    assert.ok(!busy,'connection operation already running');busy=true;
    try{
      const s=load(),p=currentPrepared(s);assert.ok(p&&canonical(p.home)===p.home,'prepare first');
      assert.equal(sha256File(p.exe),pin,'Codex version changed');
      const args=['-c','forced_login_method=chatgpt','login'];
      const loginEnv={...Object.fromEntries(baseEnvKeys.flatMap(k=>typeof env[k]==='string'?[[k,env[k]]]:[])),CODEX_HOME:p.home};
      // Block sending until the new login is checked, including when window creation fails.
      update(x=>{delete x.login;delete x.checks;x.expired={at:now(),reason:'sign-in-required'};invalidateSpend(x);});
      if(spawnLogin)await spawnLogin({exe:p.exe,args,env:loginEnv});
      else{
        // Start-Process gives the official CLI a visible console of its own. Only the
        // launcher is waited on; Codex's output is not sent through LORD.
        const script=`$ErrorActionPreference='Stop'; Start-Process -FilePath $env:LORD_CODEX_LOGIN_EXE -WorkingDirectory $env:CODEX_HOME -ArgumentList '${args.join(' ')}'`;
        await promisify(execFile)(p.powershell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
          {env:{...loginEnv,LORD_CODEX_LOGIN_EXE:p.exe},windowsHide:true,timeout:10000});
      }
      update(x=>{x.login={openedAt:now()};});
      return {opened:true};
    }finally{busy=false;}
  }

  // The owner's confirmation is bound to the current sign-in (epoch) and the plan seen by the
  // passing check. A sign-in, expiry or plan change requires confirming again.
  function invalidateSpend(s){s.signInEpoch=(s.signInEpoch??0)+1;delete s.spend;}
  function selectFunding(body){
    assert.ok(!busy&&body&&Object.keys(body).every(key=>['mode','previous'].includes(key))&&Object.hasOwn(fundingLabels,body.mode),'invalid funding mode');
    update(s=>{
      assert.ok(!Object.hasOwn(body,'previous')||body.previous===modeOf(s),'funding mode changed');
      if(modeOf(s)!==body.mode){s.fundingMode=body.mode;invalidateSpend(s);}
    });
    return {mode:body.mode};
  }
  function spendValid(s,role='consultation'){
    const c=s.checks?.[role];
    return !!currentPrepared(s)&&modeOf(s)!=='paid'&&(s.spend?.mode??includedOnly)===modeOf(s)&&(c?.fundingMode??includedOnly)===modeOf(s)&&s.spend?.statement===digestFor(s)&&s.spend.home===s.prepared.home&&s.spend.epoch===(s.signInEpoch??0)&&c?.ok===true&&s.spend.plan===(c.account?.plan??null)&&!s.expired;
  }
  function confirmSpend(body){
    assert.ok(body&&body.confirmed===true&&typeof body.statement==='string'&&Object.keys(body).length===2,'owner confirmation required');
    update(s=>{
      const c=s.checks?.consultation;
      assert.ok(modeOf(s)!=='paid'&&body.statement===digestFor(s)&&c?.ok===true&&(c.fundingMode??includedOnly)===modeOf(s)&&!s.expired,'confirm after a passing connection check');
      assert.ok(currentPrepared(s)&&c.home===s.prepared.home,'confirm after a passing connection check');
      s.spend={at:now(),statement:digestFor(s),mode:modeOf(s),epoch:s.signInEpoch??0,plan:c.account?.plan??null,home:s.prepared.home};
    });
    return {confirmed:true};
  }

  function launchFlags(role,disabledMcp){
    const flags=normalWorkspaceFlags(role==='workspace');
    // Same change as the transport's useExistingAuth: keep the CLI's own credential store.
    const n=flags.indexOf('cli_auth_credentials_store="keyring"');assert.ok(n>0&&flags[n-1]==='-c');flags.splice(n-1,2);
    for(const name of disabledMcp)flags.push('-c',`mcp_servers.${name}.enabled=false`);
    return flags;
  }

  async function probe(role,prepared,disabledMcp,mode){
    const edit=role==='workspace',profile=edit?'lord_public_edit':'lordl1',access=edit?'write':'read';
    const cwd=fs.mkdtempSync(path.join(root,'ws-check-'));
    const deadline=now()+60000;
    const childEnv={...Object.fromEntries(baseEnvKeys.flatMap(k=>typeof env[k]==='string'?[[k,env[k]]]:[])),CODEX_HOME:prepared.home};
    const job=bindWindowsWorkspaceJob({exe:prepared.exe,args:[...argsPrefix,...launchFlags(role,disabledMcp),'app-server','--stdio'],options:{cwd:fs.realpathSync(cwd),env:childEnv}},
      {proofRoot:prepared.proofRoot,powershell:prepared.powershell,deadline});
    const proc=openWorkspaceProcess(job.launch.exe,job.launch.args,job.launch.options,{deadline:Math.min(deadline,Date.now()+60000)});
    const rl=readline.createInterface({input:proc.child.stdout}),lines=rl[Symbol.asyncIterator]();void proc.closed.then(()=>rl.close());
    let seq=0,phase='start';const result={role};
    const fail=reason=>{const e=Error(reason);e.setupReason=reason;throw e;};
    async function rpc(method,params){
      phase=method;const id=++seq;proc.child.stdin.write(JSON.stringify({id,method,params})+'\n');
      for(;;){const v=await lines.next();if(v.done)fail('check-failed');assert.ok(Buffer.byteLength(v.value)<=262144);
        const x=JSON.parse(v.value);assert.ok(!(x.method&&x.id!=null),'unexpected host request');
        if(x.id===id){if(x.error){const e=Error(method+' rejected');e.rpc=method;throw e;}return x.result;}}
    }
    try{
      await rpc('initialize',{clientInfo:{name:'lord-connection-check',version:'1'},capabilities:{experimentalApi:true}});
      proc.child.stdin.write('{"method":"initialized"}\n');
      const {config}=await rpc('config/read',{cwd,includeLayers:false});
      // Effective settings that the send path will require (same assertions as the transport).
      const p=config?.permissions?.[profile];
      const ok=JSON.stringify(p?.filesystem)===JSON.stringify({glob_scan_max_depth:null,':minimal':'read',':workspace_roots':{'.':access}})&&
        config.windows?.sandbox==='mxc'&&config.default_permissions===profile&&p.network?.enabled===false&&config.features?.shell_tool===true&&config.approval_policy==='never';
      if(!ok)fail('unsafe-config');
      const mcp=config.mcp_servers??{};
      if(typeof mcp!=='object'||Array.isArray(mcp)||!Object.keys(mcp).every(n=>mcpName.test(n)))fail('unsafe-config');
      // Owner MCP servers are disabled for LORD runs by command-line override; their settings are not changed.
      const enabled=Object.entries(mcp).filter(([,v])=>v?.enabled!==false).map(([n])=>n);
      if(enabled.length){result.rerunWithMcpDisabled=enabled;return result;}
      result.disabledMcp=Object.keys(mcp).sort();
      const skills=await rpc('skills/list',{cwds:[cwd]});
      if(!Array.isArray(skills?.data)||skills.data.length!==1||!Array.isArray(skills.data[0].skills)||skills.data[0].skills.some(k=>k.enabled!==false))fail('personal-skills');
      let account;
      try{account=await rpc('account/read',{refreshToken:false});}catch{fail('sign-in-required');}
      if(!account?.account)fail('sign-in-required');
      // Only the account kind is kept. Email and identifiers are never stored.
      if(account.account.type!=='chatgpt')fail('account-not-subscription');
      result.account={type:'chatgpt',plan:typeof account.account.planType==='string'&&/^[a-z_-]{1,32}$/.test(account.account.planType)?account.account.planType:null};
      let q;
      try{q=await rpc('account/rateLimits/read',{});}catch{fail('quota-unknown');}
      const limits=q?.rateLimitsByLimitId?.codex??q?.rateLimits,w=[limits?.primary,limits?.secondary].filter(Boolean);
      if(!w.length||!w.every(x=>Number.isFinite(x.usedPercent)&&x.usedPercent>=0))fail('quota-unknown');
      const blocked=creditBlock(limits,mode);if(blocked)fail(blocked);
      if(w.some(x=>x.usedPercent>=100)&&!hasUsableCredits(limits,mode))fail('quota-exhausted');
      result.limits=w.map(x=>({usedPercent:x.usedPercent,windowMinutes:Number.isSafeInteger(x.windowDurationMins)?x.windowDurationMins:null}));
      result.ok=true;return result;
    }catch(e){
      result.ok=false;result.reason=e.setupReason??'check-failed';result.phase=phase;return result;
    }finally{
      try{proc.child.stdin.end();}catch{/* closed */}
      // On failure ask the supervisor to end the whole area so it still records its accounting.
      if(!result.ok&&!result.rerunWithMcpDisabled)job.requestStop();
      const end=await proc.closed;
      const area=job.settle({process:end});
      result.areaSettled=jobEnded(area)&&area.active===0;
      if(result.ok&&!result.areaSettled){result.ok=false;result.reason='check-not-settled';}
      fs.rmSync(cwd,{recursive:true,force:true});
    }
  }

  // Owner-triggered. Reads settings, account kind and usage windows; never sends a model request.
  async function check(){
    assert.ok(!busy,'check already running');busy=true;
    try{
      let s=load();
      if(!currentPrepared(s)||!sameStat(statOf(s.prepared.exe),s.prepared.exeStat)){const r=prepare();if(!r.ok)return {ok:false,reason:r.reason};s=load();}
      if(sha256File(s.prepared.exe)!==pin)return {ok:false,reason:'codex-version-mismatch'};
      const mode=modeOf(s);if(mode==='paid')return {ok:false,reason:'paid-limit-unavailable'};
      const previous=s.checks??{},results={};
      for(const role of setupRoles){
        // Personal instructions in the standard home would reach the model; LORD does not edit them.
        if(['AGENTS.md','AGENTS.override.md'].some(f=>fs.existsSync(path.join(s.prepared.home,f)))){results[role]={role,ok:false,reason:'personal-instructions'};continue;}
        if(!fs.existsSync(s.prepared.home)){results[role]={role,ok:false,reason:previous[role]?.ok?'sign-in-expired':'sign-in-required'};continue;}
        let disabled=[];let r=await probe(role,s.prepared,disabled,mode);
        if(r.rerunWithMcpDisabled){disabled=r.rerunWithMcpDisabled.sort();r=await probe(role,s.prepared,disabled,mode);if(r.rerunWithMcpDisabled)r={role,ok:false,reason:'unsafe-config'};}
        if(!r.ok&&r.reason==='sign-in-required'&&(previous[role]?.ok||s.expired?.reason==='sign-in-expired'))r.reason='sign-in-expired';
        results[role]={...r,fundingMode:mode,at:now(),exeStat:s.prepared.exeStat,home:s.prepared.home,disabledMcp:r.disabledMcp??disabled};
      }
      update(x=>{
        // Signed out / expired, or the plan differs from the confirmed one: confirm spending again.
        const signedOut=Object.values(results).some(r=>['sign-in-required','sign-in-expired','account-not-subscription'].includes(r.reason))||
          Object.values(previous).some(r=>['sign-in-required','sign-in-expired'].includes(r?.reason))||!!x.expired;
        const plan=results.consultation?.ok?results.consultation.account?.plan??null:undefined;
        if(signedOut)invalidateSpend(x);
        else if(x.spend&&plan!==undefined&&x.spend.plan!==plan)delete x.spend;
        x.checks=results;
        // The fresh probe may confirm sign-in but reject funding or quota. Show
        // that new blocker instead of leaving the old login prompt in place.
        if(results.consultation?.account?.type==='chatgpt')delete x.expired;
      });
      const c=results.consultation;
      return {ok:!!c?.ok,reason:c?.ok?null:c?.reason??'check-failed',roles:Object.fromEntries(Object.entries(results).map(([k,v])=>[k,{ok:!!v.ok,reason:v.ok?null:v.reason}]))};
    }finally{busy=false;}
  }

  // Detailed, synchronous state; reads only LORD's own setup file and file metadata.
  function detail(role){
    const s=load(),p=s.prepared;
    if(!p)return {reason:'not-prepared',step:'prepare'};
    if(p.ok!==true)return {reason:p.reason,step:'prepare'};
    if(!currentPrepared(s))return {reason:'not-prepared',step:'prepare'};
    let st=null;try{st=statOf(p.exe);}catch{/* removed */}
    if(!sameStat(st,p.exeStat))return {reason:'configuration-changed',step:'check'};
    if(modeOf(s)==='paid')return {reason:'paid-limit-unavailable',step:'funding'};
    if(s.expired)return {reason:s.expired.reason,step:'login'};
    const c=s.checks?.[role];
    if(!c)return {reason:s.login?'not-checked':'sign-in-required',step:s.login?'check':'login'};
    if(c.fundingMode!==undefined&&c.fundingMode!==modeOf(s))return {reason:'funding-changed',step:'check'};
    if(!c.ok)return {reason:c.reason,step:['sign-in-required','sign-in-expired','account-not-subscription'].includes(c.reason)?'login':'check'};
    if(c.home!==p.home||!sameStat(c.exeStat,p.exeStat))return {reason:'configuration-changed',step:'check'};
    if(!(now()-c.at<maxAgeMs))return {reason:'check-stale',step:'check'};
    if(!spendValid(s,role))return {reason:'spend-unconfirmed',step:'spend'};
    return {reason:null,step:'done'};
  }

  // A send failed while preparing the provider session (e.g. signed out meanwhile).
  function transportFailed(role,error){
    const m=String(error?.message??'');
    if(/subscription authentication required|account\/read rejected/.test(m))update(s=>{s.expired={at:now(),reason:'sign-in-expired',role};invalidateSpend(s);});
    else if(/account\/rateLimits\/read rejected/.test(m))update(s=>{s.expired={at:now(),reason:'quota-unknown',role};});
  }

  const environment={
    providers:{consultation:'openai-codex',workspace:'openai-codex'},
    status({role}){const d=detail(role);return {reason:d.reason===null?null:(setupReasons[d.reason]??'not-confirmed')};},
    qualified({role}){return detail(role==='consultation'?'consultation':'workspace').reason===null;},
    transportFailed,
    lease:{
      get fundingMode(){return modeOf(load());},
      get isolated(){return !!currentPrepared(load());},
      get noAdditionalSpend(){const s=load();return spendValid(s)&&s.checks.consultation.account?.type==='chatgpt';},
      get exe(){return currentPrepared(load())?.exe;},
      get home(){const p=currentPrepared(load());return p?canonical(p.home)??undefined:undefined;},
      get proofRoot(){return currentPrepared(load())?.proofRoot;},
      get powershell(){return currentPrepared(load())?.powershell;},
      get env(){return Object.fromEntries(baseEnvKeys.flatMap(k=>typeof env[k]==='string'?[[k,env[k]]]:[]));},
      useExistingAuth:true,
      get disableMcpNames(){const s=load();return [...new Set(Object.values(s.checks??{}).flatMap(c=>c.disabledMcp??[]))];},
      localInstructions:false,
      // Accept only the Job Object's own accounting (every process in the area ended).
      settle({area}={}){return jobEnded(area);}
    }
  };

  function view(){
    const s=load(),roles=Object.fromEntries(setupRoles.map(r=>[r,detail(r)]));
    return {prepared:!!currentPrepared(s),preparedReason:s.prepared?.ok===false?s.prepared.reason:null,loginOpenedAt:s.login?.openedAt??null,
      spendConfirmedAt:spendValid(s)?s.spend.at:null,spendStatement:statementFor(s),spendDigest:digestFor(s),fundingMode:modeOf(s),busy,
      checkedAt:s.checks?.consultation?.at??null,
      account:s.checks?.consultation?.ok?{type:'chatgpt',plan:s.checks.consultation.account?.plan??null}:null,
      limits:s.checks?.consultation?.ok?s.checks.consultation.limits:null,
      roles:Object.fromEntries(Object.entries(roles).map(([k,v])=>[k,{reason:v.reason,step:v.step}]))};
  }

  return {prepare,openLogin,selectFunding,confirmSpend,check,view,detail,environment,file};
}
