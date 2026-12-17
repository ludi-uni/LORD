import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Core} from '../g2/core.mjs';
import {checkCodexFunding,fundingMetadata,readFundingMetadata,modelRows,parseCliModels} from './cli-models.mjs';
import {buildConnections} from './orchestration-connections.mjs';
import {migrateOrchestration,projectOrchestration} from './project-orchestration.mjs';
import {appFor} from './server.mjs';

function fixture(t,discover,configured={}){
  const root=fs.mkdtempSync(path.join(tmpdir(),'lord-model-discovery-'));
  const core=new Core(root);
  t.after(()=>{core.db.close();fs.rmSync(root,{recursive:true,force:true});});
  const connections=buildConnections([],configured,{root,discover});
  for(const c of connections.values()){
    c.available=()=>true;
    c.invoke=()=>assert.fail('must not invoke a model');
  }
  migrateOrchestration(core);
  const service=projectOrchestration(core,connections);
  return {root,core,connections,service};
}

test('Codex included-only accepts a single reported window and rejects unknown spend or identity',()=>{
  const subscription={account:{type:'chatgpt',email:'not retained'}};
  const limits={primary:{usedPercent:30,windowDurationMins:10080},secondary:null,credits:{hasCredits:false,unlimited:false}};
  const check=x=>fundingMetadata(subscription,{rateLimits:{...limits,...x}});
  assert.deepEqual(check({}),{state:'available',eligible:true,credits:false,additionalSpend:false});
  assert.equal(check({secondary:{usedPercent:100,windowDurationMins:60}}).state,'exhausted');
  for(const bad of [{primary:null},{secondary:{}},{primary:{usedPercent:101,windowDurationMins:10}},
    {credits:null},{credits:{unlimited:false,hasCredits:true}},{credits:{hasCredits:false,unlimited:true}}]){
    assert.notEqual(check(bad).additionalSpend,false);
  }
  assert.equal(fundingMetadata({account:{type:'apiKey'}},{rateLimits:limits}).eligible,null);
});

test('Codex funding probe only reads the account and quota, and omits all account identifiers',async t=>{
  const cwd=fs.mkdtempSync(path.join(tmpdir(),'lord-funding-rpc-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const script=fileURLToPath(new URL('./fixtures/fake-codex-app-server.mjs',import.meta.url));
  const probe=async(scenario={})=>{
    fs.writeFileSync(path.join(cwd,'fake-scenario.json'),JSON.stringify({
      account:{type:'chatgpt',email:'do-not-record@example.invalid'},credits:{unlimited:false,hasCredits:false},...scenario
    }));
    return readFundingMetadata(process.execPath,[script],{cwd,env:{CODEX_HOME:cwd},signal:AbortSignal.timeout(5000)});
  };
  assert.deepEqual(await probe(),{state:'available',credits:false,eligible:true,additionalSpend:false});
  assert.equal((await probe({used:100})).state,'exhausted');
  assert.notEqual((await probe({credits:{hasCredits:true,unlimited:false}})).additionalSpend,false);
  assert.equal((await probe({account:{type:'apiKey'}})).eligible,null);
  await assert.rejects(probe({limitsError:true}));
  const calls=fs.readFileSync(path.join(cwd,'calls.log'),'utf8').trim().split(/\r?\n/);
  assert.deepEqual(calls,Array(5).fill(['initialize','account/read','account/rateLimits/read']).flat());
});

test('Devin includes variant IDs and aliases, not family slugs or billing metadata',()=>{
  const data=parseCliModels('devin',JSON.stringify({families:[{family_label:'SWE',slug:'not-an-id',aliases:['swe'],
    variants:Array.from({length:1280},(_,i)=>({model_uid:'swe-'+i,label:'SWE '+i,cost_summary:'private'}))}]}));
  assert.equal(data.ids.length,1281);
  assert.equal(data.labels['swe-1200'],'SWE 1200');
  assert.equal(data.labels.swe,'SWE');
  assert.doesNotMatch(JSON.stringify(data),/not-an-id|private/);
});

test('Claude takes model values only from the matching initialization response',()=>{
  const line=JSON.stringify({type:'control_response',response:{subtype:'success',request_id:'lord-models',
    response:{models:[{value:'default'},{value:'opus',displayName:'Opus',description:'Opus 5.5 · example'},
      {value:'claude-fable-5-2[1m]',displayName:'Fable'}],account:'private'}}});
  const result=parseCliModels('claude','{"type":"system"}\n'+line);
  assert.deepEqual(result.ids,['opus','claude-fable-5-2[1m]']);
  assert.equal(result.labels.opus,'Opus 5.5');
  assert.throws(()=>parseCliModels('claude',line.replace('lord-models','other')));
});

test('text catalogs reject login messages, malformed identifiers and empty lists',()=>{
  assert.deepEqual(parseCliModels('agy','Available models:\n- gemini-flash\n- gemini-flash').ids,['gemini-flash']);
  assert.deepEqual(parseCliModels('qoder','{"models":[{"modelID":"provider/model"},"auto"]}').ids,['provider/model','auto']);
  for(const raw of ['Login required','--help','', 'Usage: agy models','{"models":[]}','access-token: secret']){
    assert.throws(()=>parseCliModels('agy',raw));
  }
  for(const id of ['-exec','abc\nxyz','x'.repeat(121),'','__proto__','a;echo','model name'])assert.throws(()=>modelRows([{id}]));
});

test('included-only funding probe never launches for an unsupported mode or model',async()=>{
  const controller=new AbortController();controller.abort();
  assert.deepEqual(await checkCodexFunding({signal:controller.signal,model:'gpt-6.2-sol',mode:'existing-credits'}),
    {state:'unknown',eligible:null,additionalSpend:null,credits:null});
  assert.deepEqual(await checkCodexFunding({model:'bad model',mode:'included-only'}),
    {state:'unknown',eligible:null,additionalSpend:null,credits:null});
});

test('only explicit refresh reads the CLI; changes, stale fallback and restart keep the correct IDs',async t=>{
  let calls=0;
  const {service,connections,root}=fixture(t,async id=>{
    assert.equal(id,'claude');
    calls++;
    if(calls===1)return modelRows([{id:'opus',label:'Opus 5'},{id:'old'}]);
    if(calls===2)return modelRows([{id:'opus',label:'Opus 6'},{id:'new'}]);
    throw Error('private details');
  });
  await service.catalog();
  assert.equal(calls,0);
  const a=connections.get('claude');
  assert.equal(a.modelCatalog.source,'bundled');
  await service.refreshModels({id:'claude'});
  await service.refreshModels({id:'claude'});
  assert.deepEqual(a.models,['opus','new']);
  assert.deepEqual(a.modelCatalog.added,['new']);
  assert.deepEqual(a.modelCatalog.removed,['old']);
  assert.deepEqual(a.modelCatalog.updated,['opus']);
  assert.equal(a.modelCatalog.previousLabels.opus,'Opus 5');
  const fetched=a.modelCatalog.fetchedAt;
  const catalog=await service.refreshModels({id:'claude'});
  assert.equal(a.modelCatalog.source,'cache');
  assert.equal(a.modelCatalog.error,'failed');
  assert.equal(a.modelCatalog.fetchedAt,fetched);
  assert.doesNotMatch(JSON.stringify(catalog),/private details/);
  assert.deepEqual(a.models,['opus','new']);
  const restored=buildConnections([],{}, {root}).get('claude');
  assert.deepEqual(restored.models,a.models);
  assert.equal(restored.modelCatalog.source,'cache');
  assert.equal(restored.modelCatalog.labels.opus,'Opus 6');
});

test('operator overrides stay authoritative and concurrent refreshes share one query',async t=>{
  let calls=0;
  const {service,connections}=fixture(t,async()=>{
    calls++;
    await new Promise(resolve=>setImmediate(resolve));
    return modelRows([{id:'discovered'}]);
  },{claude:['pinned']});
  await Promise.all([service.refreshModels({id:'claude'}),service.refreshModels({id:'claude'})]);
  const c=connections.get('claude');
  assert.equal(calls,1);
  assert.deepEqual(c.models,['pinned']);
  assert.equal(c.modelCatalog.source,'configured');
  assert.deepEqual(c.modelCatalog.observed,['discovered']);
});

test('Codex runtime metadata is allowlisted, cached without paths, and retained after a failed refresh',async t=>{
  let calls=0;
  const {service,connections,root}=fixture(t,async id=>{
    assert.equal(id,'codex');
    calls++;
    if(calls===1)return {...modelRows([{id:'gpt-6.3-astra'}]),runtime:{source:'desktop',version:'0.177.1',path:'C:\\private\\codex.exe',extra:'discard'}};
    throw Error('failed');
  });
  const codex=connections.get('codex');
  await service.refreshModels({id:'codex'});
  assert.deepEqual(codex.modelCatalog.runtime,{source:'desktop',version:'0.177.1'});
  const cache=fs.readdirSync(root).find(name=>name.startsWith('cli-models-codex-'));
  const saved=JSON.parse(fs.readFileSync(path.join(root,cache),'utf8'));
  assert.deepEqual(saved.runtime,{source:'desktop',version:'0.177.1'});
  assert.doesNotMatch(JSON.stringify(saved),/private|extra/);
  await service.refreshModels({id:'codex'});
  assert.equal(codex.modelCatalog.error,'failed');
  assert.deepEqual(codex.modelCatalog.runtime,{source:'desktop',version:'0.177.1'});
  assert.deepEqual(buildConnections([],{}, {root}).get('codex').modelCatalog.runtime,{source:'desktop',version:'0.177.1'});
});

test('missing or invalid Codex runtime metadata is omitted without retaining stale runtime data',async t=>{
  let calls=0;
  const {service,connections}=fixture(t,async id=>{
    assert.equal(id,'codex');
    calls++;
    return calls===1?
      {...modelRows([{id:'gpt-6.3-astra'}]),runtime:{source:'path',version:'0.177.1'}}:
      {...modelRows([{id:'gpt-6.3-astra'}]),runtime:{source:'path',version:'v0.177.2',path:'C:\\private\\codex.exe'}};
  });
  await service.refreshModels({id:'codex'});
  assert.deepEqual(connections.get('codex').modelCatalog.runtime,{source:'path',version:'0.177.1'});
  await service.refreshModels({id:'codex'});
  assert.equal(connections.get('codex').modelCatalog.runtime,undefined);
});

test('removal does not rewrite assigned models or allow approval of a stale draft',async t=>{
  const {service,core}=fixture(t,async()=>modelRows([{id:'different'}]));
  service.registerConnection({id:'claude',previous:[],classifications:['oss']});
  const project=service.registerProject({name:'offline',classification:'oss',allowed:['claude'],
    roles:{planner:'claude',worker:'claude',reviewer:'claude'},roleModels:{planner:'opus',worker:'sonnet',reviewer:'haiku'}});
  const run=service.prepare(project.id,{task:'offline'}),before=service.view(run.id);
  await service.refreshModels({id:'claude'});
  assert.deepEqual((await service.catalog()).projects[0].roleModels,project.roleModels);
  await assert.rejects(service.approve(run.id,{digest:before.digest}),/モデル/);
  assert.equal(core.q('SELECT count(*) n FROM attempts').n,0);
  assert.throws(()=>service.prepare(project.id,{task:'still offline'}),/モデル/);
});

test('only configured CLI ids can be refreshed, through authenticated same-origin POST',async t=>{
  const calls=[];
  const {service,core}=fixture(t,async id=>{calls.push(id);throw Error('unavailable');});
  const origin='http://127.0.0.1:5100',headers={host:'127.0.0.1:5100',origin,'content-type':'application/json'};
  const app=appFor(origin,'test-code',{projectOrchestration:service},{requestUiRoot:core.root});
  const post=(body,extra={})=>app.request(origin+'/api/orchestration/models/refresh',{method:'POST',headers:{...headers,...extra},body:JSON.stringify(body)});
  assert.equal((await post({})).status,401);
  const r=await app.request(origin+'/api/pair',{method:'POST',headers,body:'{"code":"test-code"}'});
  headers.cookie=r.headers.get('set-cookie').split(';')[0];
  for(const body of [{id:'invalid'}, {id:'codex',args:['exec']}, {path:'x'},null,[]])assert.equal((await post(body)).status,400);
  assert.equal((await post({},{origin:'http://other.invalid'})).status,403);
  core.u("insert into slot values (1,'busy')");
  assert.equal((await post({})).status,409);
  assert.deepEqual(calls,[]);
  core.u('delete from slot');
  assert.equal((await post({id:'codex'})).status,200);
  assert.deepEqual(calls,['codex']);
});
