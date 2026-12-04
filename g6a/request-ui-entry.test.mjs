import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {appFor} from './server.mjs';

const origin='http://127.0.0.1:4989';
const headers={Host:new URL(origin).host};
const get=(app,route)=>app.request(origin+route,{headers});
const childEnv=Object.fromEntries(['SystemRoot','WINDIR','PATH','TEMP','TMP','HOME','USERPROFILE','LOCALAPPDATA','APPDATA']
  .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));

test('4796 requires explicit complete Access settings before loading the production core',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-prod-auth-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  // Observe only startup selection. Never open a listener or import a real production core.
  const guard=path.join(root,'guard.mjs');
  fs.writeFileSync(guard,`import {registerHooks} from 'node:module';import net from 'node:net';
    net.Server.prototype.listen=()=>{throw Error('unexpected listen')};
    registerHooks({resolve(s,c,next){if(s==='./pure-live.mjs')throw Error('fixture reached production core');return next(s,c);}});`);
  const settings={LORD_ACCESS_ORIGIN:'https://lord.example.test',LORD_ACCESS_TEAM:'fixture.cloudflareaccess.com',
    LORD_ACCESS_AUD:'a'.repeat(64),LORD_ACCESS_OWNER_SUB:'fixture-owner'};
  const run=env=>spawnSync(process.execPath,['--import',pathToFileURL(guard).href,fileURLToPath(new URL('./server.mjs',import.meta.url))],{
    cwd:root,env:{...childEnv,LORD_MODE:'LIMITED_LIVE',LORD_G7B2:'1',...env},encoding:'utf8',windowsHide:true,timeout:5000
  });
  for(const env of [{},settings,{...settings,LORD_AUTH_MODE:'pair'},{...settings,LORD_AUTH_MODE:'invalid'}]){
    const r=run(env);assert.equal(r.status,1);assert.match(r.stderr,/4796.*LORD_AUTH_MODE=access/);
    assert.doesNotMatch(r.stderr,/fixture reached production core|unexpected listen/);
  }
  for(const key of Object.keys(settings)){
    const env={...settings,LORD_AUTH_MODE:'access'};delete env[key];
    const r=run(env);assert.equal(r.status,1);assert.match(r.stderr,/Cloudflare Access/);
    assert.doesNotMatch(r.stderr,/fixture reached production core|unexpected listen/);
  }
  assert.match(run({...settings,LORD_AUTH_MODE:'access'}).stderr,/fixture reached production core/);
  const data=path.join(root,'local-db');
  for(const authMode of ['access','pair']){
    const local=run({...settings,LORD_MODE:'LOCAL',LORD_FIXTURE_PORT:'4796',LORD_DATA_DIR:data,LORD_AUTH_MODE:authMode});
    assert.equal(local.status,1);assert.match(local.stderr,/4796.*本番/);assert.equal(fs.existsSync(data),false);
  }
});

test('invalid authentication settings are rejected before opening a data directory',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-startup-auth-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  for(const mode of ['invalid','access']){
    const data=path.join(root,mode);
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('./server.mjs',import.meta.url))],{
      env:{...childEnv,LORD_MODE:'LOCAL',LORD_DATA_DIR:data,LORD_AUTH_MODE:mode,LORD_ACCESS_ORIGIN:'invalid-fixture-origin'},
      windowsHide:true,timeout:5000,encoding:'utf8',
    });
    assert.equal(result.status,1);
    assert.equal(fs.existsSync(data),false,'rejected configuration initialized the database');
    assert.doesNotMatch(result.stderr,/invalid-fixture-origin/);
  }
});

test('bookmarks lead to the request desk, without opening its protected API',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-entry-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const html='<script type="module" src="/request-ui/assets/desk.js"></script><link rel="stylesheet" href="/request-ui/assets/desk.css">';
  fs.mkdirSync(path.join(root,'assets'));
  fs.writeFileSync(path.join(root,'assets','desk.js'),'// fixture');
  fs.writeFileSync(path.join(root,'assets','desk.css'),'body{}');
  fs.writeFileSync(path.join(root,'index.html'),html);
  const app=appFor(origin,'fixture-code',{readModel:{read:()=>({ok:true})}},{requestUiRoot:root});
  for(const route of ['/','/index.html','/request-ui']){
    const res=await get(app,route+'?view=record');
    assert.equal(res.status,302);assert.equal(res.headers.get('location'),'/request-ui/?view=record');
  }
  const res=await get(app,'/request-ui/');
  assert.equal(res.status,200);assert.equal(await res.text(),html);
  assert.equal(await (await get(app,'/request-ui/assets/desk.js')).text(),'// fixture');
  fs.writeFileSync(path.join(root,'previous-entry.html'),'archived entry');
  assert.equal((await get(app,'/request-ui/previous-entry.html')).status,404);
  assert.equal((await get(app,'/assets/old.js')).status,404);
  const challenge=await get(app,'/api/system');
  assert.equal(challenge.status,401);
  assert.equal(challenge.headers.get('X-LORD-Auth'),'pairing-required');
  const pair=await app.request(origin+'/api/pair',{method:'POST',headers:{...headers,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({code:'fixture-code'})});
  assert.equal(pair.status,200);
  const cookie=pair.headers.get('set-cookie').split(';')[0];
  assert.equal((await app.request(origin+'/api/system',{headers:{...headers,Cookie:cookie}})).status,200);
  for(const name of ['desk.js','desk.css']){
    const file=path.join(root,'assets',name),bytes=fs.readFileSync(file);
    fs.unlinkSync(file);
    for(const route of ['/request-ui/','/request-ui/index.html']){
      const broken=await get(app,route);
      assert.equal(broken.status,503);
      assert.ok((await broken.text()).includes(name));
    }
    fs.writeFileSync(file,bytes);
    assert.equal((await get(app,'/request-ui/')).status,200);
  }
  fs.unlinkSync(path.join(root,'index.html'));
  assert.equal((await get(app,'/request-ui/')).status,503);
});

test('modes without a read model explain the API-only entry; legacy bundles and API credentials stay private',async()=>{
  const app=appFor(origin,'fixture-code',{state:()=>({ok:true})});
  for(const route of ['/','/index.html','/request-ui/']){
    const res=await get(app,route);
    assert.equal(res.status,410);assert.match(await res.text(),/API 専用/);
  }
  assert.equal((await get(app,'/assets/old.js')).status,404);
  assert.equal((await get(app,'/api/state')).status,401);
});

test('only an Access authentication denial carries Access recovery guidance',async()=>{
  const trusted='https://lord.example.test',headers={Host:'lord.example.test'};
  const access={origin:trusted,authenticate:async()=>false};
  const app=appFor(trusted,null,{state:()=>({})},{access});
  for(const path of ['/','/api/system']){
    const res=await app.request(trusted+path,{headers});
    assert.equal(res.status,403);
    assert.equal(res.headers.get('X-LORD-Auth'),'access-required');
    assert.match(await res.text(),/公開URL/);
    assert.equal(res.headers.get('Cache-Control'),'no-store');
    assert.equal(res.headers.get('Set-Cookie'),null);
  }
  const forbidden=await app.request(trusted+'/api/system',{headers:{Host:'localhost'}});
  assert.equal(forbidden.status,403);
  assert.equal(forbidden.headers.get('X-LORD-Auth'),null);
});
