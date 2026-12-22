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
    if(rpc.method!=='turn/start'&&JSON.stringify(p??{}).includes('test prompt'))process.exit(20);
    switch(rpc.method){
      case 'initialize':reply({userAgent:'codex'});break;
      case 'initialized':break;
      case 'config/read':reply({config,layers:[]});break;
      case 'skills/list':reply({data:[{cwd:p.cwds[0],skills:scenario==='skills'?[{name:'sample',enabled:!disabled}]:[]}]});break;
      case 'thread/start':{
        if(!p.ephemeral||p.modelProvider!=='openai'||p.allowProviderModelFallback!==false||p.permissions!=='lordl1'||p.approvalPolicy!=='never'||p.environments.length)process.exit(19);
        if(['instruction-only','continued','missing-last','inconsistent-last'].includes(scenario)){
          if(typeof p.developerInstructions!=='string'||!p.developerInstructions.includes('提供された資料だけ')||!p.developerInstructions.includes('実装担当と独立レビュー'))process.exit(21);
        }else if(Object.hasOwn(p,'developerInstructions'))process.exit(22);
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
        const items=scenario==='no-final'?[a]:scenario==='double-final'?[a,b,{...b,id:'second-final'}]:[a,b];
        if(scenario.startsWith('inventory-')){
          const start=(id,tool)=>({type:'mcpToolCall',id,server:'codex',tool,status:'inProgress',arguments:{},
            environmentId:null,appContext:null,mcpAppUi:null,pluginId:null,readOnlyHint:null,result:null,error:null,durationMs:null,startedAtMs:450,completedAtMs:null});
          const list=start('l','list_mcp_resources'),templates=start('t','list_mcp_resource_templates');
          const end=(item,text)=>({...item,status:'completed',durationMs:1,completedAtMs:451,result:{content:[{type:'text',text}],structuredContent:null,_meta:null}});
          const seen={inputTokens:21696,outputTokens:81,cachedInputTokens:10743};
          note('thread/tokenUsage/updated',{...pair,tokenUsage:{total:seen}});
          for(const item of [list,templates])note('item/started',{...pair,item});
          if(scenario==='inventory-foreign')list.server='unexpected';
          const text=scenario==='inventory-data'?'{"resources":["private-text"]}':'{"resources":[]}';
          note('item/completed',{...pair,item:end(list,text)});
          note('item/completed',{...pair,item:end(templates,'{"resourceTemplates":[]}')});
          if(scenario==='inventory-no-final')items.pop();
        }
        for(const m of items){
          note('item/started',{...pair,item:{...m,text:''}});
          note('item/agentMessage/delta',{...pair,itemId:m.id,delta:'untrusted'});
          note('item/completed',{...pair,item:m});
        }
        const total=scenario.startsWith('inventory-')?{inputTokens:43596,outputTokens:195,cachedInputTokens:24143}:{inputTokens:31,outputTokens:12,cachedInputTokens:6};
        const last=scenario==='missing-last'?undefined:scenario==='inconsistent-last'?{...total,inputTokens:total.inputTokens+1}:scenario==='continued'?{inputTokens:11,outputTokens:2}:total;
        note('thread/tokenUsage/updated',{...pair,turnId:scenario==='wrong-scope'?'foreign':turnId,tokenUsage:{total,...(last?{last}:{})}});
        if(scenario==='partial-only'){process.stdin.destroy();return;}
        if(scenario==='malformed'){process.stdout.write('{private-text\n');break;}
        if(scenario==='decreasing'||scenario==='invalid-last'){
          note('thread/tokenUsage/updated',{...pair,tokenUsage:{total:{...total,outputTokens:scenario==='decreasing'?3:-1}}});
        }
        const end={threadId:id,turn:{id:turnId,items:[b],itemsView:'summary',status:'completed'}};
        if(scenario==='summary')end.turn.items=[{...b,text:'private-text'}];
        if(scenario==='failed-turn')end.turn.status='failed';
        if(scenario==='wrong-terminal')end.turn.id='other';
        note('turn/completed',end);
        if(scenario==='foreign-late')note('thread/status/changed',{threadId:'unrelated'});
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
  const events=[],usage=[],observations=[],children=[];
  const invoke=(extra={})=>invokeCli('codex','test prompt',{model:'gpt-6.2-sol',cwd:home,signal:AbortSignal.timeout(8000),
    onUsage:u=>usage.push(u),onBeforeContact:()=>events.push('before'),onContact:()=>events.push('contact'),
    onCodexObservation:detail=>observations.push(detail),
    spawnProcess(binary,args,opts){
      assert.equal(binary,process.execPath);assert.equal(opts.shell,false);assert.equal(opts.windowsHide,true);
      assert(args.includes('app-server')&&args.includes('--stdio'));assert(!args.includes('test prompt'));
      assert(args.includes('approval_policy="never"')&&args.includes('include_environment_context=false'));
      const disabled=args.some(a=>a.startsWith('skills.config=')&&a.includes('sample'));
      const child=spawn(binary,['-e','('+fake.toString()+')('+JSON.stringify(scenario)+','+disabled+')'],opts);
      children.push(child);return child;
    },...extra});
  return {events,usage,observations,children,invoke};
}
for(const scenario of ['normal','skills'])test('review receives only the explicit final after close: '+scenario,async t=>{
 const f=fixture(t,scenario);
 assert.equal(await f.invoke({independentReview:true}),'{"action":"review-unmet"}');
 assert.deepEqual(f.events,['before','contact']);assert.equal(f.children.length,scenario==='normal'?1:2);
 assert(f.children.every(c=>c.exitCode===0));assert.deepEqual(f.usage,[{inputTokens:31,outputTokens:12,cachedInputTokens:6}]);
 assert.deepEqual(f.observations,[{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'partial'},
   {usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'}]);
});
test('empty built-in inventories are notifications, not answers or additional dispatches',async t=>{
  const f=fixture(t,'inventory-empty');
  assert.equal(await f.invoke(),'{"action":"review-unmet"}');
  assert.deepEqual(f.events,['before','contact']);
  assert.equal(f.children.length,1);
  assert.deepEqual(f.usage,[{inputTokens:43596,outputTokens:195,cachedInputTokens:24143}]);
  assert.equal(f.observations.at(-1).usageState,'reported');
});

for(const scenario of ['inventory-foreign','inventory-data','inventory-no-final'])test('empty registry still rejects '+scenario,async t=>{
  const f=fixture(t,scenario),missing=scenario==='inventory-no-final';
  await assert.rejects(f.invoke(),e=>e.code===(missing?'final-missing':'inventory-invalid'));
  assert.deepEqual(f.events,['before','contact']);
  const saved=f.observations.at(-1);
  assert.equal(saved.usageState,missing?'reported':'partial');
  assert.equal(saved.usage.inputTokens,missing?43596:21696);
  assert.equal(f.usage.length,missing?1:0);
  assert(!JSON.stringify(f.observations).includes('private-text'));
});

test('ordinary Codex still uses the receipt path without onUsage',async t=>{
 const f=fixture(t,'normal');assert.equal(await f.invoke({onUsage:undefined}),'{"action":"review-unmet"}');
 assert.equal(f.children.length,1);
 assert.deepEqual(f.observations,[{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'partial'},
   {usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'}]);
});
test('instruction-only Codex adds only the fixed thread instruction and observes matching token totals',async t=>{
 const f=fixture(t,'instruction-only');
 assert.equal(await f.invoke({instructionOnly:true}),'{"action":"review-unmet"}');
 assert.deepEqual(f.observations,[{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'partial',lastMatchesTotal:true},
   {usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'}]);
});
test('an instructor continuation is measured without reducing reported totals',async t=>{
 const f=fixture(t,'continued');
 assert.equal(await f.invoke({instructionOnly:true}),'{"action":"review-unmet"}');
 assert.equal(f.observations[0].lastMatchesTotal,false);
 assert.deepEqual(f.events,['before','contact']);
 assert.deepEqual(f.usage,[{inputTokens:31,outputTokens:12,cachedInputTokens:6}]);
});
for(const scenario of ['missing-last','inconsistent-last'])test('instruction-only Codex keeps incomplete last usage passive: '+scenario,async t=>{
 const f=fixture(t,scenario);
 assert.equal(await f.invoke({instructionOnly:true}),'{"action":"review-unmet"}');
 assert.equal(f.observations[0].lastMatchesTotal,null);
 assert.deepEqual(f.observations.at(-1),{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'});
});
for(const scenario of ['instructions','network','tools','request','ambiguous','close','duplicate','overflow'])test('review rejects '+scenario,async t=>{
 const f=fixture(t,scenario);
 await assert.rejects(f.invoke(),e=>!e.message.includes('goal-review')&&!e.message.includes('test prompt'));
 assert.deepEqual(f.events,['instructions','network','tools'].includes(scenario)?[]:['before','contact']);
 assert(f.children.every(c=>c.exitCode!==null||c.signalCode!==null));
});
test('a rejected final preserves its scoped reported usage for the observer',async t=>{
 const f=fixture(t,'ambiguous');await assert.rejects(f.invoke());
 assert.deepEqual(f.usage,[{inputTokens:31,outputTokens:12,cachedInputTokens:6}]);
 assert.deepEqual(f.observations,[{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'partial'},
   {usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'},
   {code:'final-invalid',usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'}]);
});
test('an abnormal close after a successful terminal retains only that turn usage',async t=>{
 const f=fixture(t,'close');await assert.rejects(f.invoke(),error=>error.code==='process-exit');
 assert.deepEqual(f.observations,[{usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'partial'},
   {usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'},
   {code:'process-exit',usage:{inputTokens:31,outputTokens:12,cachedInputTokens:6},usageState:'reported'}]);
});
test('output limit has no unscoped usage observation',async t=>{
 const f=fixture(t,'overflow');await assert.rejects(f.invoke(),error=>error.code==='output-limit');
 assert.deepEqual(f.observations,[{code:'output-limit',usageState:'unavailable'}]);
});
test('revocation before the review prevents a turn',async t=>{
 const f=fixture(t,'normal');await assert.rejects(f.invoke({onBeforeContact(){throw Error('revoked');}}));
 assert.deepEqual(f.events,[]);
});
test('an already aborted normal Codex request reports no borrowed usage',async t=>{
 const f=fixture(t,'normal'),ac=new AbortController();ac.abort();
 await assert.rejects(f.invoke({signal:ac.signal}));
 assert.equal(f.children.length,0);
 assert.deepEqual(f.observations,[{code:'aborted',usageState:'unavailable'}]);
});
test('abort while waiting for a turn cannot return a review',async t=>{
 const f=fixture(t,'hang'),ac=new AbortController();
 await assert.rejects(f.invoke({signal:ac.signal,onContact(){f.events.push('sent');setTimeout(()=>ac.abort(),25);}}));
 assert.deepEqual(f.events,['before','sent']);assert.equal(f.children.length,1);
 assert(f.children[0].exitCode!==null||f.children[0].signalCode!==null);
});

for(const [scenario,code,state] of [
  ['no-final','final-missing','reported'],['double-final','final-ambiguous','reported'],
  ['summary','summary-mismatch','reported'],['wrong-scope','scope-mismatch','unavailable'],
  ['foreign-late','scope-mismatch','partial'],['wrong-terminal','scope-mismatch','partial'],
  ['partial-only','turn-incomplete','partial'],['failed-turn','turn-failed','partial'],
  ['malformed','protocol-error','partial'],['decreasing','usage-invalid','partial'],
  ['invalid-last','usage-invalid','partial'],['duplicate','protocol-error','partial']
])test('ordinary Codex keeps the correct failure and usage status: '+scenario,async t=>{
  const f=fixture(t,scenario);
  await assert.rejects(f.invoke(),e=>e.code===code);
  const last=f.observations.at(-1);
  assert.equal(last.code,code);assert.equal(last.usageState,state);
  assert.deepEqual(last.usage,state==='unavailable'?undefined:{inputTokens:31,outputTokens:12,cachedInputTokens:6});
  assert.equal(f.usage.length,state==='reported'?1:0);
  assert(!JSON.stringify(f.observations).includes('private-text'));
  assert.equal(f.children.length,1);assert.deepEqual(f.events,['before','contact']);
});
test('ordinary Codex ignores an observer failure without affecting the response',async t=>{
  const f=fixture(t,'normal');
  assert.equal(await f.invoke({onCodexObservation(){throw Error('instrumentation');}}),'{"action":"review-unmet"}');
  assert.equal(f.children.length,1);
});

for(const [when,cause] of [['onBeforeContact','precheck-denied'],['onContact','dispatch-failed'],['busy','dispatch-busy']]){
  test('a local handoff failure is not a Codex response error: '+when,async t=>{
    const f=fixture(t,'normal');
    const callback=when==='busy'?'onContact':when;
    await assert.rejects(f.invoke({[callback](){
      const e=Error('private-host-error');
      if(when==='busy'){e.code='ERR_SQLITE_ERROR';e.errcode=5;}
      throw e;
    }}),e=>e.code===cause&&!e.message.includes('private-host-error'));
    assert.equal(f.children.length,1);
    assert.deepEqual(f.observations,[{code:cause,usageState:'unavailable'}]);
    assert.deepEqual(f.usage,[]);
    assert(!f.events.includes('contact'));
  });
}
