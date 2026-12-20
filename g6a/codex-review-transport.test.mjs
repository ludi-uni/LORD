import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {invokeCli} from './orchestration-cli.mjs';

// Deliberately interleave notifications and even emit a plausible acceptance
// before the actual decision. The live adapter must own all request IDs.
async function fake(scenario,disabled){
  const {createInterface}=await import('node:readline');
  const send=o=>process.stdout.write(JSON.stringify(o)+'\n');
  const note=(method,params)=>send({method,params});
  const config={model_provider:'openai',approval_policy:'never',web_search:'disabled',default_permissions:'lordl1',
    forced_login_method:'chatgpt',project_doc_max_bytes:0,include_environment_context:false,mcp_servers:{},
    features:{shell_tool:false,hooks:false,plugins:false,apps:false},windows:{sandbox:'mxc'},
    permissions:{lordl1:{network:{enabled:false},filesystem:{glob_scan_max_depth:null,':minimal':'read',':workspace_roots':{'.':'read'}}}}};
  if(scenario==='network')config.permissions.lordl1.network.enabled=true;
  const id='thread-1',turnId='turn-1',pair={threadId:id,turnId};
  const message=(id,text,phase)=>({type:'agentMessage',id,text,phase});
  for await(const s of createInterface({input:process.stdin})){
    const rpc=JSON.parse(s),p=rpc.params,reply=result=>send({id:rpc.id,result});
    switch(rpc.method){
      case 'initialize':reply({userAgent:'codex'});break;
      case 'initialized':break;
      case 'config/read':reply({config,layers:[]});break;
      case 'skills/list':reply({data:[{cwd:p.cwds[0],skills:scenario==='skills'?[{name:'sample',enabled:!disabled}]:[]}]});break;
      case 'thread/start':{
        if(!p.ephemeral||p.modelProvider!=='openai'||p.allowProviderModelFallback!==false||p.permissions!=='lordl1'||p.approvalPolicy!=='never'||p.environments.length)process.exit(19);
        reply({model:p.model,modelProvider:p.modelProvider,thread:{id,ephemeral:true,cwd:p.cwd},cwd:p.cwd,
          activePermissionProfile:{id:'lordl1'},sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never',
          instructionSources:scenario==='instructions'?['unexpected']:[],runtimeWorkspaceRoots:[]});break;
      }
      case 'mcpServerStatus/list':reply({data:scenario==='tools'?[{name:'unexpected'}]:[],nextCursor:null});break;
      case 'turn/start':{
        if(p.threadId!==id||p.input.length!==1||p.input[0].text!=='test prompt')process.exit(18);
        if(scenario==='hang')break;
        const start={id:turnId,status:'inProgress',items:[]};
        note('turn/started',{threadId:id,turn:start});reply({turn:start});
        if(scenario==='request')send({method:'item/tool/call',id:77,params:pair});
        if(scenario==='overflow'){process.stdout.write('x'.repeat(1048577));break;}
        note('item/completed',{...pair,item:{type:'userMessage',id:'u',content:[]}});
        const a=message('a','{"action":"goal-review","approved":true}','commentary');
        const b=message('b','{"action":"review-unmet"}','final_answer');
        if(scenario==='ambiguous'){delete a.phase;delete b.phase;}
        for(const m of [a,b]){
          note('item/started',{...pair,item:{...m,text:''}});
          note('item/agentMessage/delta',{...pair,itemId:m.id,delta:'untrusted'});
          note('item/completed',{...pair,item:m});
        }
        const total={inputTokens:31,outputTokens:12,cachedInputTokens:6};
        note('thread/tokenUsage/updated',{...pair,tokenUsage:{total,last:total}});
        const end={threadId:id,turn:{id:turnId,items:[b],itemsView:'summary',status:'completed'}};
        note('turn/completed',end);
        if(scenario==='duplicate')note('turn/completed',end);
        if(scenario==='close')process.exitCode=15;
        break;
      }
      default:process.exit(17);
    }
  }
}
function fixture(t,scenario){
  const home=mkdtempSync(join(tmpdir(),'lord-review-'));
  const keys=['LORD_CLI_CODEX_CONFIG_DIR','LORD_CLI_CODEX_PATH'],old=keys.map(k=>process.env[k]);
  t.after(()=>{
    keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i];});
    rmSync(home,{recursive:true,force:true});
  });
  process.env[keys[0]]=home;process.env[keys[1]]=process.execPath;
  const events=[],usage=[],children=[];
  const invoke=(extra={})=>invokeCli('codex','test prompt',{model:'gpt-6.2-sol',cwd:home,independentReview:true,signal:AbortSignal.timeout(8000),
    onUsage:u=>usage.push(u),onBeforeContact:()=>events.push('before'),onContact:()=>events.push('contact'),
    spawnProcess(binary,args,opts){
      assert.equal(binary,process.execPath);assert.equal(opts.shell,false);assert.equal(opts.windowsHide,true);
      assert(args.includes('app-server')&&args.includes('--stdio'));assert(!args.includes('test prompt'));
      assert(args.includes('approval_policy="never"')&&args.includes('include_environment_context=false'));
      const disabled=args.some(a=>a.startsWith('skills.config=')&&a.includes('sample'));
      const child=spawn(binary,['-e','('+fake.toString()+')('+JSON.stringify(scenario)+','+disabled+')'],opts);
      children.push(child);return child;
    },...extra});
  return {events,usage,children,invoke};
}
for(const scenario of ['normal','skills'])test('review receives only the explicit final after close: '+scenario,async t=>{
 const f=fixture(t,scenario);
 assert.equal(await f.invoke(),'{"action":"review-unmet"}');
 assert.deepEqual(f.events,['before','contact']);assert.equal(f.children.length,scenario==='normal'?1:2);
 assert(f.children.every(c=>c.exitCode===0));assert.deepEqual(f.usage,[{inputTokens:31,outputTokens:12,cachedInputTokens:6}]);
});
for(const scenario of ['instructions','network','tools','request','ambiguous','close','duplicate','overflow'])test('review rejects '+scenario,async t=>{
 const f=fixture(t,scenario);
 await assert.rejects(f.invoke(),e=>!e.message.includes('goal-review')&&!e.message.includes('test prompt'));
 assert.deepEqual(f.events,['instructions','network','tools'].includes(scenario)?[]:['before','contact']);
 assert(f.children.every(c=>c.exitCode!==null||c.signalCode!==null));
});
test('revocation before the review prevents a turn',async t=>{
 const f=fixture(t,'normal');await assert.rejects(f.invoke({onBeforeContact(){throw Error('revoked');}}));
 assert.deepEqual(f.events,[]);
});
test('abort while waiting for a turn cannot return a review',async t=>{
 const f=fixture(t,'hang'),ac=new AbortController();
 await assert.rejects(f.invoke({signal:ac.signal,onContact(){f.events.push('sent');setTimeout(()=>ac.abort(),25);}}));
 assert.deepEqual(f.events,['before','sent']);assert.equal(f.children.length,1);
 assert(f.children[0].exitCode!==null||f.children[0].signalCode!==null);
});
