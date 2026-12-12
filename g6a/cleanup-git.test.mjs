import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {captureCleanupManifest,compareCleanupManifests,inspectCleanupPaths,inspectCleanupGit} from './cleanup-git.mjs';
import {trustedRelativeParts} from './trusted-project-files.mjs';

const windows={skip:process.platform!=='win32'};
function repo(t){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'lord-cache-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',root,...args],{windowsHide:true,stdio:'ignore'});
  const write=(file,text='generated')=>{
    const target=path.join(root,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,text);
    return target;
  };
  write('README.md','before');
  git('init');git('add','README.md');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-m','fixture');
  return {root,git,write};
}

test('untracked generated caches never become editable or contribute file contents to cleanup reports',windows,t=>{
  const {root,write}=repo(t);
  const files=['scripts/__pycache__/capability_search.cpython-312.pyc','__pycache__/catalog.cpython-313.opt-1.pyc',
    'tests/__pycache__/test_cli.cpython-312-pytest-8.4.1.pyc','.pytest_cache/v/cache/nodeids','.ruff_cache/0.12.2/123456'];
  for(const file of files){
    write(file,'private cache bytes');
    assert.throws(()=>trustedRelativeParts(file));
  }
  const before=captureCleanupManifest(root);
  assert.equal(before.complete,true);assert.deepEqual(before.entries,[]);
  assert.equal(before.coverage.excludedCaches,files.length);
  assert.equal(inspectCleanupPaths(root).excludedCount,files.length);
  assert.equal(inspectCleanupGit(root).status.untracked,0);
  write(files[0],'updated cache');write('more/__pycache__/another.cpython-312.pyc');
  const after=captureCleanupManifest(root);
  assert.deepEqual(compareCleanupManifests(before,after).changed,[]);
  assert.doesNotMatch(JSON.stringify([before,after]),/capability_search|private cache bytes/);
  write('README.md','real change');
  assert.deepEqual(compareCleanupManifests(before,captureCleanupManifest(root)).unexpected.map(x=>x.path),['README.md']);
});

test('unexpected, hidden, tracked and linked entries cannot use the generated cache exemption',windows,t=>{
  const {root,write,git}=repo(t);
  const baseline=captureCleanupManifest(root);
  const tracked=write('scripts/__pycache__/source.cpython-312.pyc');
  git('add','-f','scripts/__pycache__/source.cpython-312.pyc');
  write('scripts/__pycache__/notes.txt','sensitive data');
  write('scripts/__pycache__/subdir/test.cpython-312.pyc');
  write('scripts/__pycache__/secret.cpython-312.pyc');
  write('node_modules/__pycache__/module.cpython-312.pyc');
  write('app/.private/__pycache__/x.cpython-312.pyc');
  write('.pytest_cache/v/cache/notes.txt');
  fs.linkSync(tracked,path.join(root,'scripts','__pycache__','hard.cpython-312.pyc'));
  const after=captureCleanupManifest(root);
  assert.equal(after.complete,false);assert.equal(after.reason,'protected-path');
  assert.equal(after.pathCheck.protectedCount,8);
  assert.equal(after.pathCheck.excludedCount,0);
  assert.ok(after.pathCheck.paths.length>0&&after.pathCheck.paths.length<=5);
  assert.doesNotMatch(JSON.stringify(after),/sensitive data|lord-cache-/);
  const comparison=compareCleanupManifests(baseline,after);
  assert.equal(comparison.complete,false);assert.equal(comparison.reason,'protected-path');
  assert.doesNotMatch(JSON.stringify(comparison),/notes\.txt|__pycache__|private/);
});

test('a staged generated file is protected even with no other paths or hardlinks',windows,t=>{
  const {root,write,git}=repo(t);
  write('__pycache__/abc.cpython-312.pyc');
  git('add','-f','__pycache__/abc.cpython-312.pyc');
  assert.equal(captureCleanupManifest(root).reason,'protected-path');
});

test('owner diagnostics have bounded relative display names and never open protected contents',windows,t=>{
  const {root,write}=repo(t);
  write('src/.env','TOP SECRET');
  write('src/.private-notes','not for a model');
  write('other/.hidden/my-file.json');
  const result=inspectCleanupPaths(root);
  assert.equal(result.status,'blocked');
  assert.equal(result.protectedCount,3);
  assert.ok(result.paths.includes('src/.env'));
  assert.ok(result.paths.includes('src/.private-notes'));
  assert.ok(result.paths.every(file=>!path.isAbsolute(file)&&file.length<=200));
  assert.doesNotMatch(JSON.stringify(result),/my-file\.json|TOP SECRET|not for a model/);
});
