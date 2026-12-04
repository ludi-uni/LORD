// Official app-server stdio, one local environment and one turn. No command execution RPCs.
import {executionBoundary} from '../g6a/execution-boundary.mjs';
import {observeStage} from '../g6a/m2-records.mjs';
import {openWorkspaceProcess,requireWorkspaceClosure} from './workspace-process.mjs';
import {workspaceRoleStdio} from './workspace-role-stdio.mjs';
import {bindWindowsWorkspaceJob} from './windows-workspace-job.mjs';
import {codexWorkspaceConfig} from './codex-edit-profile.mjs';
import {creditBlock,hasUsableCredits,includedOnly} from './codex-funding.mjs';
import {restrictions} from '../g3b/l1-config.mjs';
import {requireLocalCodexWorkspace,requireCodexInstructionSources,requireDisabledMcp,requireNoUsableMcp} from './workspace-codex-boundary.mjs';

export function normalWorkspaceFlags(edit,{localInstructions=false}={}){
  // Both roles see the host-discovered user Skills; use the same deny overrides.
  const editFlags=codexWorkspaceConfig().flags;
  const flags=edit?[...editFlags]:[...restrictions,...editFlags.slice(restrictions.length)];
  const shell=flags.indexOf('shell_tool');assert.equal(flags[shell-1],'--disable');flags[shell-1]='--enable';
  if(localInstructions){
    for(let i=flags.length-2;i>=0;i-=2){
      if(/^(project_doc_max_bytes=|skills\.|skip_host_skill_discovery$)/.test(flags[i+1]))flags.splice(i,2);
    }
  }
  return flags;
}

// Normal workflow transport. Deployment must supply a separately authorized
// isolation binding; the app-server's direct child close cannot satisfy it.
export function normalCodexTransport({isolation}){
  assert.ok(typeof isolation==='function','workspace isolation authority required');
  return async request=>{
    assert.ok(['planner','writer','review','repair','consultation'].includes(request.role));
    const edit=request.role==='writer'||request.role==='repair',cfg=codexWorkspaceConfig();
    assert.equal(request.model,cfg.model);
    const lease=await isolation(request);
    assert.ok(lease?.isolated===true&&lease?.noAdditionalSpend===true&&lease.workspace===request.workspace&&typeof lease.settle==='function','workspace is not authorized');
    const {exe,home}=lease;assert.ok(typeof exe==='string'&&typeof home==='string'&&fs.realpathSync(exe)===exe&&fs.realpathSync(home)===home&&home!==policy.home&&home!==request.workspace);
    assert.equal(digest(fs.readFileSync(exe)),cfg.cliSHA256,'Codex executable differs from approved version');
    assert.ok(cost.maxAdditionalSpendJPY===0&&!cost.purchase&&!cost.apiFallback&&!cost.paidCreditConsumption&&!cost.automaticReload);
    const files=scan(request.workspace,{contractArtifacts:true});
    // Scanner paths are labels for stdin, not files opened by the scanner.
    const inputs=Object.fromEntries(Object.values(files).map((value,i)=>[`workspace-${i}.txt`,value]));
    assert.equal(leaks({...inputs,'worker-packet.txt':JSON.stringify(request.packet)}).length,0,'PUBLIC secret scan rejected');
    const profile=edit?'lord_public_edit':'lordl1',access=edit?'write':'read',cwd=request.workspace;
    assert.equal(lease.localInstructions===true,request.localInstructions===true,'local instructions outside approved contract');
    const flags=normalWorkspaceFlags(edit,{localInstructions:request.localInstructions===true});
    // The owner may authorize the installed CLI's existing credential store
    // instead of forcing keyring. The ChatGPT account check below is unchanged.
    if(lease.useExistingAuth===true){
      const n=flags.indexOf('cli_auth_credentials_store="keyring"');assert.ok(n>0&&flags[n-1]==='-c');flags.splice(n-1,2);
      const names=lease.disableMcpNames??[];
      assert.ok(Array.isArray(names)&&names.length<=128&&names.every(name=>typeof name==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(name)));
      for(const name of new Set(names))flags.push('-c',`mcp_servers.${name}.enabled=false`);
      assert.ok(lease.disableSkillNames===undefined,'use a qualified configuration for local instructions');
    }
    const env={...Object.fromEntries(['WINDIR','SystemRoot','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA'].flatMap(k=>typeof lease.env?.[k]==='string'?[[k,lease.env[k]]]:[])),CODEX_HOME:home};
    let settledFailure=false;
    try{
      const job=bindWindowsWorkspaceJob({exe,args:[...flags,'app-server','--stdio'],options:{cwd,env}},{proofRoot:lease.proofRoot,powershell:lease.powershell,deadline:request.deadline});
      // Recorded before launch so a restarted LORD can find the Job's own end-of-area evidence.
      await request.boundary.jobBound?.(job.binding);
      const boundary={...request.boundary,failedArea:async(area,process)=>{
        settledFailure=true;
        if(await lease.settle({request,process,area,failed:true})===true)await request.boundary.failedArea?.(area,process);
      }};
      const result=await workspaceRoleStdio({request,boundary,deadline:request.deadline,launch:job.launch,stopArea:job.requestStop,readStoppedArea:process=>job.settle({process}),prepare:async(rpc,notify)=>{
        await rpc('initialize',{clientInfo:{name:'lord-workspace',version:'1'},capabilities:{experimentalApi:true}});notify('{"method":"initialized"}');
        const {config}=await rpc('config/read',{cwd,includeLayers:false});
        assert.deepEqual(config.permissions[profile].filesystem,{glob_scan_max_depth:null,':minimal':'read',':workspace_roots':{'.':access}});
        assert.ok(config.windows?.sandbox==='mxc'&&config.default_permissions===profile&&config.permissions[profile].network.enabled===false&&config.features.shell_tool===true&&config.approval_policy==='never');
        const disabledMcp=requireDisabledMcp(config.mcp_servers??{});
        const account=await rpc('account/read',{refreshToken:false});assert.equal(account.account?.type,'chatgpt','subscription authentication required');
        const q=await rpc('account/rateLimits/read',{}),limits=q.rateLimitsByLimitId?.codex??q.rateLimits,w=[limits?.primary,limits?.secondary].filter(Boolean);
        assert.ok(w.length&&w.every(x=>Number.isFinite(x.usedPercent)&&x.usedPercent>=0),'quota-unknown');
        const fundingMode=lease.fundingMode??includedOnly;
        assert.ok(!request.contract||(request.contract.fundingMode??includedOnly)===fundingMode,'approved funding mode changed');
        const blocked=creditBlock(limits,fundingMode);assert.ok(!blocked,blocked);
        assert.ok(w.every(x=>x.usedPercent<100)||hasUsableCredits(limits,fundingMode),'quota-exhausted');
        const environments=[{environmentId:'local',cwd,runtimeWorkspaceRoots:[cwd]}],options={model:request.model,approvalPolicy:'never',permissions:profile,environments};
        const r=await rpc('thread/start',{...options,cwd,modelProvider:'openai',allowProviderModelFallback:false,dynamicTools:[],selectedCapabilityRoots:[],runtimeWorkspaceRoots:[cwd],ephemeral:true});
        assert.ok(r.model===request.model&&r.modelProvider==='openai'&&r.activePermissionProfile.id===profile&&r.approvalPolicy==='never'&&r.sandbox.type===(edit?'workspaceWrite':'readOnly'));
        requireLocalCodexWorkspace(r.thread,cwd);
        requireNoUsableMcp(await rpc('mcpServerStatus/list',{threadId:r.thread.id,detail:'toolsAndAuthOnly'}),disabledMcp);
        const skills=await rpc('skills/list',{cwds:[cwd]});
        assert.ok(Array.isArray(r.instructionSources)&&Array.isArray(skills.data)&&skills.data.length===1&&Array.isArray(skills.data[0].skills));
        if(lease.localInstructions===true){
          assert.ok(typeof lease.confirmLocalInstructions==='function'&&await lease.confirmLocalInstructions({request,config,instructionSources:r.instructionSources,skills:skills.data[0].skills})===true,'local instructions not approved');
        }else{
          requireCodexInstructionSources(r.instructionSources,home,lease.approvedAgentsSha256);
          assert.ok(skills.data[0].skills.every(k=>k.enabled===false),'Codex skills not confirmed disabled');
        }
        return {thread:r.thread.id,options};
      }});
      const area=job.settle({process:result.process});
      const accepted=await lease.settle({request,process:result.process,area});
      return {...result,area,areaSettled:!!area&&area.exitCode===0&&!area.stopRequested&&accepted===true};
    }catch(e){if(!settledFailure)await lease.settle({request,failed:true});throw e;}
  };
}
import {leaks} from '../tools/workspace-analysis/quality.mjs';import fs from 'node:fs';import path from 'node:path';import readline from 'node:readline';import assert from 'node:assert/strict';import {fileURLToPath} from 'node:url';import {policy,cost} from '../g3b/live-adapter.mjs';import {digest,sum,scan} from './workspace-tree.mjs';import {startObservation,processObservation,threadObservation,closeObservation} from './workspace-receipt.mjs';import {publishCollectedWorkspace} from '../g6a/workspace-store.mjs';
export async function codexWorkspaceTurn(c,id,a){
  const {binding,base,prepared,close,candidate}=await collectCodexWorkspaceTurn(c,id,a);
  assert.ok(candidate.changes.filter(x=>x.op==='add'&&x.path.endsWith('.mjs')).length>=2&&candidate.changes.some(x=>x.path.startsWith('test/')));
  // Publication stays outside the transport. An ambiguous publication is not a
  // justification for freeing the slot or repeating the provider request.
  publishCollectedWorkspace(c,binding,base,prepared,close);
}
export async function collectCodexWorkspaceTurn(c,id,a){assert.equal(fs.realpathSync(c.root),fileURLToPath(new URL('../g2/.local',import.meta.url)));const j=c.q('select * from jobs where id=?',id),s=JSON.parse(j.body);assert.ok(s.destination==='workspace-qualification'&&s.budget===1&&j.n===1&&c.q('select a from slot')?.a===a);const ctx=startObservation(c,id,a),{grant:g,packet}=ctx.binding,{cfg}=ctx.prep,exe=path.join(process.env.LOCALAPPDATA,'Programs/OpenAI/Codex/bin/codex.exe');assert.ok(g.provider==='openai'&&sum(cfg)===g.configDigest&&digest(fs.readFileSync(exe))===cfg.cliSHA256&&digest(fs.readFileSync(ctx.prep.config))===g.configDigest);assert.ok(cost.maxAdditionalSpendJPY===0&&!cost.purchase&&!cost.apiFallback&&!cost.paidCreditConsumption&&!cost.automaticReload);const base=scan(g.workspace);assert.equal(sum(base),g.baseline);assert.equal(leaks(base).length+leaks({'worker-packet.txt':JSON.stringify(packet)}).length,0,'PUBLIC secret scan rejected');const env={...Object.fromEntries(['WINDIR','SystemRoot','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA'].map(k=>[k,process.env[k]])),CODEX_HOME:policy.home};const boundary=executionBoundary(c,id,a);boundary.preparing();boundary.contact();const deadline=Math.min(g.expires,Date.now()+300000),run=openWorkspaceProcess(exe,ctx.prep.args,{cwd:g.workspace,env},{deadline}),{child:p,started,closed}=run,pid=p.pid,lines=readline.createInterface({input:p.stdout}),it=lines[Symbol.asyncIterator]();void closed.then(()=>lines.close());let n=0,normal=false,phase='process',observe=()=>{};async function next(){const v=await it.next();assert.ok(!v.done&&Buffer.byteLength(v.value)<1048576);const x=JSON.parse(v.value);assert.ok(!(x.method&&x.id!=null),'unapproved host request');observe(x);return x}async function rpc(method,params){phase=method;const id=++n;p.stdin.write(JSON.stringify({id,method,params})+'\n');for(;;){const x=await next();if(x.id===id){assert.ok(!x.error,method+' rejected');return x.result}}}const log=(kind,data)=>c.u('insert into events(project,kind,data) values(?,?,?)',id,kind,JSON.stringify({a,...data}));try{processObservation(c,ctx,pid,started);await rpc('initialize',{clientInfo:{name:'lord-workspace',version:'1'},capabilities:{experimentalApi:true}});p.stdin.write('{"method":"initialized"}\n');const cwd=g.workspace,profile='lord_public_edit',environments=[{environmentId:'local',cwd,runtimeWorkspaceRoots:[cwd]}],options={model:g.model,approvalPolicy:'never',permissions:profile,environments};const {config}=await rpc('config/read',{cwd,includeLayers:false});assert.deepEqual(config.permissions[profile].filesystem,{glob_scan_max_depth:null,':minimal':'read',':workspace_roots':{'.':'write'}});assert.ok(config.default_permissions===profile&&config.permissions[profile].network.enabled===false&&config.features.shell_tool===false&&config.approval_policy==='never');const r=await rpc('thread/start',{...options,cwd,modelProvider:'openai',allowProviderModelFallback:false,dynamicTools:[],selectedCapabilityRoots:[],runtimeWorkspaceRoots:[cwd],ephemeral:true});assert.ok(r.model===g.model&&r.modelProvider==='openai'&&r.activePermissionProfile.id===profile&&r.approvalPolicy==='never'&&r.sandbox.type==='workspaceWrite');assert.deepEqual(r.instructionSources,[]);const threadId=r.thread.id;assert.deepEqual(r.thread.environments,environments);threadObservation(c,ctx,pid,started,threadId);const m=await rpc('mcpServerStatus/list',{}),skills=await rpc('skills/list',{cwds:[cwd]});assert.ok(!m.data.length&&!m.nextCursor&&skills.data.every(x=>x.skills.every(k=>!k.enabled)));const q=await rpc('account/rateLimits/read',{}),limits=q.rateLimitsByLimitId?.codex??q.rateLimits,w=[limits?.primary,limits?.secondary].filter(Boolean);assert.ok(w.length&&w.every(x=>Number.isFinite(x.usedPercent)&&x.usedPercent>=0&&x.usedPercent<100));let terminal,ref,usage=null,changes=0,reported=false;const seenStarts=new Map();const reportStart=()=>{if(!reported&&ref?.turn?.id&&seenStarts.has(ref.turn.id)){reported=true;observeStage(c,id,'implementation:started',a,seenStarts.get(ref.turn.id))}};observe=x=>{const b=x.params;if(b?.threadId!==threadId)return;if(x.method==='turn/started'&&typeof b.turn?.id==='string'&&b.turn.status==='inProgress'&&seenStarts.size<8){seenStarts.set(b.turn.id,Date.now());reportStart()}if(x.method==='item/completed'){assert.ok(['userMessage','agentMessage','reasoning','fileChange','plan'].includes(b.item.type),'unexpected tool');if(b.item.type==='fileChange')changes++}if(x.method==='thread/tokenUsage/updated')usage=b.tokenUsage?.last??null;if(x.method==='turn/completed')terminal=b.turn};assert.ok(Date.now()+30000<g.expires&&c.q('select a from slot')?.a===a);log('workspace-turn-request',{threadId,packet:g.packet});boundary.beforeRequest();ref=await rpc('turn/start',{...options,threadId,input:[{type:'text',text:'Implement the approved PUBLIC module in your workspace. Use native file edits only. Do not run commands, access other files, install, or use external services. Add implementation and supplementary tests as separate modules. In ALL modules including tests, import only relative .mjs files in the submitted tree. No node:test, node:assert, bare or dynamic imports. Use plain assertions without libraries. Report briefly, not source JSON.\n'+JSON.stringify(packet),text_elements:[]}]});if(typeof ref?.turn?.id==='string'&&ref.turn.id){boundary.accepted();observeStage(c,id,'implementation:accepted',a);}reportStart();while(!terminal)await next();assert.ok(ref.turn.id===terminal.id&&terminal.status==='completed');boundary.terminal();assert.ok(changes>0);log('workspace-turn-end',{threadId,turn:terminal.id,usage,changes});p.stdin.end();const end=await closed;requireWorkspaceClosure(end,ref.turn.id,terminal,deadline);const code=end.code;normal=true;phase='collect';const close={a,job:id,contract:g.contract,packet:g.packet,workspace:cwd,stage:g.stage,configDigest:g.configDigest,pid,started,ended:Date.now(),exitCode:code,signal:null,error:null,providerRef:threadId};const candidate=closeObservation(c,ctx,base,close);return {binding:ctx.binding,base,prepared:ctx.prep,close,candidate};}catch(error){run.stop('adapter-error');const end=await closed;try{boundary.stopped()}finally{log('workspace-stop-observation',{phase,pid,submitted:boundary.requestPossible,normal,closeObserved:end.observed,stopRequested:end.stopRequested,code:end.code,signal:end.signal});}if(normal&&c.q('select a from slot')?.a===a)c.tx(()=>{c.u("update attempts set state='rejected' where a=? and state in ('sending','collected')",a);assert.equal(c.u('delete from slot where a=?',a).changes,1)});throw error}finally{lines.close();run.stop('cleanup');await closed}}
