import test from 'node:test';
import {syncBuiltinESMExports} from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {trustedProjectFiles} from './trusted-project-files.mjs';

function fixture(t){
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lord-alias-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project=path.join(root,'case');fs.mkdirSync(project);
  return {project,files:()=>trustedProjectFiles(root,'case')};
}
// Windows reports the short name only when the volume keeps one.
function shortName(file){
  const out=execFileSync('cmd.exe',['/d','/c','for %I in ("'+file+'") do @echo %~sI'],{encoding:'utf8',windowsHide:true,windowsVerbatimArguments:true}).trim();
  return path.basename(out);
}
const denied=action=>{
  try{action();}catch(error){return {code:error.code,message:error.message};}
  assert.fail('the alias must be refused');
};

test('8.3 names cannot reach protected or renamed targets',{skip:process.platform!=='win32'},t=>{
  const {project,files}=fixture(t);
  fs.mkdirSync(path.join(project,'.planning'));fs.writeFileSync(path.join(project,'.planning','note.md'),'private');
  fs.writeFileSync(path.join(project,'long-file-name.mjs'),'original');
  const folder=shortName(path.join(project,'.planning')),file=shortName(path.join(project,'long-file-name.mjs'));
  if(!folder.includes('~')||!file.includes('~'))return t.skip('this volume has no short names');
  const api=files(),before=api.read('long-file-name.mjs').digest;
  for(const action of [()=>api.read(folder+'/note.md'),()=>api.list(folder),()=>api.read(file),()=>api.inspect(file),
    ()=>api.applyChange({path:file,before,content:'changed'}),()=>api.applyChange({path:folder+'/new.md',before:null,content:'x'}),()=>api.createDirectory(folder+'/new')])
    assert.equal(denied(action).code,'alias');
  assert.equal(fs.readFileSync(path.join(project,'long-file-name.mjs'),'utf8'),'original');
  assert.deepEqual(fs.readdirSync(path.join(project,'.planning')),['note.md']);
});

test('an alias-shaped name gets one answer whether or not something is behind it',t=>{
  const {project,files}=fixture(t),api=files();
  fs.writeFileSync(path.join(project,'draft~1.txt'),'real name');
  assert.equal(api.read('draft~1.txt').content,'real name','a file really named this way stays usable');
  assert.deepEqual(denied(()=>api.read('PLANNI~1/x.md')),denied(()=>api.read('NOTHER~9/x.md')));
  fs.mkdirSync(path.join(project,'.planning'));
  assert.deepEqual(denied(()=>api.read('PLANNI~1/x.md')),denied(()=>api.read('NOTHER~9/x.md')));
});

test('ordinary paths, new files and letter case keep working',t=>{
  const {project,files}=fixture(t),api=files();
  api.createDirectory('日本語 フォルダ');
  api.applyChange({path:'日本語 フォルダ/メモ~下書き.md',before:null,content:'a'});
  assert.equal(api.read('日本語 フォルダ/メモ~下書き.md').content,'a');
  fs.writeFileSync(path.join(project,'Readme.md'),'b');
  if(process.platform==='win32')assert.equal(api.read('README.md').content,'b');
});

test('a file held open by another program is reported as unchanged and can be retried',{skip:process.platform!=='win32'},async t=>{
  const {project,files}=fixture(t),api=files(),file=path.join(project,'a.txt');fs.writeFileSync(file,'old');
  const holder=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$f=[IO.File]::Open($env:LORD_HELD,'Open','Read','Read');'held';Start-Sleep 30"],{env:{...process.env,LORD_HELD:file},windowsHide:true});
  t.after(()=>holder.kill());
  await new Promise(r=>holder.stdout.once('data',r));
  const {digest}=api.read('a.txt'),result=denied(()=>api.applyChange({path:'a.txt',before:digest,content:'new'}));
  assert.equal(result.code,'in-use');assert.equal(fs.readFileSync(file,'utf8'),'old');assert.deepEqual(fs.readdirSync(project),['a.txt']);
  const closed=new Promise(r=>holder.once('exit',r));holder.kill();await closed;
  api.applyChange({path:'a.txt',before:digest,content:'new'});assert.equal(fs.readFileSync(file,'utf8'),'new');
});

test('a read-only file is refused with its real reason',{skip:process.platform!=='win32'},t=>{
  const {project,files}=fixture(t),api=files(),file=path.join(project,'a.txt');fs.writeFileSync(file,'old');fs.chmodSync(file,0o444);
  const result=denied(()=>api.applyChange({path:'a.txt',before:api.read('a.txt').digest,content:'new'}));
  assert.match(result.message,/読み取り専用/);assert.equal(fs.readFileSync(file,'utf8'),'old');fs.chmodSync(file,0o666);
});

test('a read waits briefly for a held file, but a scan over many held files does not add up',t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lord-held-file-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'case'));
  for(let i=0;i<12;i++)fs.writeFileSync(path.join(root,'case','f'+i+'.txt'),'x');
  const files=trustedProjectFiles(root,'case'),open=fs.openSync;
  let opens=0,refuse=()=>false,code='EBUSY';
  fs.openSync=(...args)=>{opens++;if(refuse())throw Object.assign(Error(code),{code,syscall:'open'});return open(...args);};
  syncBuiltinESMExports();
  try{
    refuse=()=>opens<4;
    assert.equal(files.read('f0.txt').content,'x');assert.equal(opens,4);
    opens=0;refuse=()=>true;code='EPERM';
    assert.throws(()=>files.read('f0.txt'),{code});assert.equal(opens,1,'a refusal is not a short conflict');
    opens=0;code='EBUSY';
    for(let i=0;i<12;i++)assert.throws(()=>files.read('f'+i+'.txt'),{code});
    assert.equal(opens,4+11,'only the first held file is waited for');
  }finally{fs.openSync=open;syncBuiltinESMExports();}
});
