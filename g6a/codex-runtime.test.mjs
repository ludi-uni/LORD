import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createCodexResolver} from './codex-runtime.mjs';
import {resolveCliPath} from './orchestration-cli.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(tmpdir(),'lord-codex-runtime-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const standalone=path.join(root,process.platform==='win32'?'codex.exe':'codex');
  const desktop=path.join(root,'desktop.exe');
  const env={CODEX_HOME:root};
  fs.writeFileSync(standalone,'codex-cli 0.174.0');
  fs.writeFileSync(desktop,'codex-cli 0.177.1\r\n');
  let scans=0;
  const probes=[];
  const resolve=createCodexResolver({platform:'win32',
    find:async()=>{scans++;return [{source:'desktop',binary:desktop},{source:'standalone',binary:standalone}];},
    version:async(file,received)=>{
      assert.equal(received,env);
      probes.push(file);
      return fs.readFileSync(file,'utf8');
    }});
  return {root,standalone,desktop,probes,scans:()=>scans,select:options=>resolve(standalone,env,options)};
}

test('catalog and execution use the newer Codex, and refresh rediscovers updates',async t=>{
  const f=fixture(t);
  const choice=await f.select({refresh:true});
  assert.deepEqual(choice,{binary:f.desktop,runtime:{source:'desktop',version:'0.177.1'}});
  assert.deepEqual(await f.select(),choice);
  assert.equal(f.scans(),1);
  fs.writeFileSync(f.standalone,'codex-cli 0.177.10');
  assert.deepEqual(await f.select({refresh:true}),{binary:f.standalone,runtime:{source:'standalone',version:'0.177.10'}});
  assert.equal(f.scans(),2);
  fs.writeFileSync(f.desktop,'codex-cli 1.0.0');
  assert.equal((await f.select({refresh:true})).binary,f.desktop);
  fs.unlinkSync(f.desktop);
  assert.equal((await f.select()).binary,f.standalone);
});

test('an explicit host path wins and missing fixed paths never fall through to PATH',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.select({fixed:true,refresh:true}),{binary:f.standalone,runtime:{source:'configured',version:'0.174.0'}});
  assert.equal(f.scans(),0);
  assert.deepEqual(f.probes,[f.standalone]);
  const env={PATH:f.root};
  assert.equal(await resolveCliPath('codex',{env}),f.standalone);
  assert.equal(await resolveCliPath('codex',{env:{...env,LORD_CLI_CODEX_PATH:f.desktop}}),f.desktop);
  for(const file of ['relative.exe',path.join(f.root,'absent.exe')]){
    assert.equal(await resolveCliPath('codex',{env:{...env,LORD_CLI_CODEX_PATH:file}}),null);
  }
});

test('equal releases retain the first path, unreleased and malformed versions cannot win',async t=>{
  const f=fixture(t);
  for(const text of ['codex-cli 0.174.0','codex-cli 0.200.1-alpha.1','codex-cli 9.9.9\nextra data','other 0.999.1']){
    fs.writeFileSync(f.desktop,text);
    assert.equal((await f.select({refresh:true})).binary,f.standalone);
  }
});

test('signature discovery errors preserve existing registration without probing other files',async()=>{
  for(const find of [async()=>[],async()=>{throw Error('unavailable');}]){
    let probes=0;
    const resolve=createCodexResolver({platform:'win32',find,version:async()=>{probes++;return 'codex-cli 2.0.0';}});
    assert.deepEqual(await resolve('original',{}, {refresh:true}),{binary:'original',runtime:{source:'path',version:null}});
    assert.equal(probes,0);
  }
});

test('abort prevents probing and using a fallback after discovery',async()=>{
  const control=new AbortController();
  const resolve=createCodexResolver({platform:'win32',find:async()=>{control.abort();throw Error('stopped');}});
  await assert.rejects(resolve('original',{}, {signal:control.signal}),{name:'AbortError'});
});
