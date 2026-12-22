import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,mkdtemp,rm,writeFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {childEnvironment,cliRequest} from './orchestration-cli.mjs';
import {checkDevinSkills,isolateDevin} from './devin-isolation.mjs';

test('Devin rejects shared, unknown and malformed skill inventories before inference',()=>{
  for(const value of ['','{}','null','[null]','not json',
    '[{"provider":"Devin","name":"orchestration"}]',
    '[{"provider":"Builtin","name":"other"}]',
    '[{"provider":"Devin","name":"upload-secrets"}]'])
    assert.throws(()=>checkDevinSkills(value),/隔離/);
  assert.equal(checkDevinSkills('[]'),0);
  assert.equal(checkDevinSkills('[{"provider":"Builtin","name":"upload-secrets"}]'),1);
});

test('Devin disables internal lookups and keeps model prompts out of command arguments',async t=>{
  const r=await cliRequest('devin','private fixture',tmpdir(),tmpdir(),'swe-2-1');
  t.after(r.cleanup);
  const cfg=JSON.parse(await readFile(r.args[r.args.indexOf('--config')+1]));
  for(const name of ['skill','exec','read','find_file_by_name']){
    assert(cfg.disabled_tools.includes(name));assert(cfg.permissions.deny.includes(name));
  }
  assert(!r.args.join(' ').includes('private fixture'));
  assert.equal(r.args[r.args.indexOf('--process-model')+1],'in-process');
});

// Explicit local diagnostic only. No authentication, prompt submission or real session.
test('Windows Devin isolated catalog and negative control',{skip:!process.env.LORD_DEVIN_OFFLINE_TEST_EXE||process.platform!=='win32'},async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'lord-devin-offline-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const home=path.join(root,'profile'),cwd=path.join(root,'work'),env=childEnvironment('devin',home);
  for(const dir of [cwd,env.APPDATA,env.LOCALAPPDATA,env.XDG_CONFIG_HOME])await mkdir(dir,{recursive:true});
  const request=await cliRequest('devin','offline',cwd,home,'swe-2-1');
  t.after(request.cleanup);
  const options={home,cwd,env,binary:process.env.LORD_DEVIN_OFFLINE_TEST_EXE,config:request.args[3]};
  const isolated=await isolateDevin(options);
  try{assert(isolated.builtinCount<=2);assert(!isolated.env.PATH.includes(home));}
  finally{await isolated.cleanup();}
  await assert.rejects(access(isolated.broker),{code:'ENOENT'});
  const second=await cliRequest('devin','offline',cwd,home,'swe-2-1');
  t.after(second.cleanup);
  const next=await isolateDevin({...options,config:second.args[3]});
  try{
    assert.notEqual(next.prefix[0],isolated.prefix[0]);
    assert.notEqual(next.broker,isolated.broker);
    assert.notEqual(next.env.TEMP,isolated.env.TEMP);
    assert.equal(next.builtinCount,isolated.builtinCount);
  }finally{await next.cleanup();}
  await assert.rejects(access(next.broker),{code:'ENOENT'});
  const bad=path.join(env.APPDATA,'devin','skills','unapproved');
  await mkdir(bad,{recursive:true});
  await writeFile(path.join(bad,'SKILL.md'),'---\nname: unapproved\ndescription: offline marker\n---\nmarker');
  const negative=await cliRequest('devin','offline',cwd,home,'swe-2-1');
  t.after(negative.cleanup);
  await assert.rejects(async()=>{
    const unexpected=await isolateDevin({...options,config:negative.args[3]});
    await unexpected.cleanup();
  },/隔離/);
});
