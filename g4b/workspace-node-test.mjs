import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {safeName,sum} from './workspace-tree.mjs';

const pin='sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81';
const profile='node-test-v1';
export function boundNodeTests(config,files){
  assert.ok(config&&Object.keys(config).sort().join(',')==='files,profile'&&config.profile===profile,'fixed test profile required');
  const tests=config.files;
  assert.ok(Array.isArray(tests)&&tests.length>0&&tests.length<=8&&new Set(tests).size===tests.length,'invalid test list');
  assert.ok(files&&Object.getPrototypeOf(files)===Object.prototype,'invalid candidate');
  let bytes=0;assert.ok(Object.keys(files).length<=24,'file cap');
  for(const [file,content] of Object.entries(files)){
    safeName(file);assert.ok(file.endsWith('.mjs')||file.endsWith('.md')||file==='package.json','unsupported file');
    assert.ok(typeof content==='string'&&!content.includes('\0')&&Buffer.byteLength(content)<=16384&&(bytes+=Buffer.byteLength(content))<=65536,'byte cap');
    if(file==='package.json'){const manifest=JSON.parse(content);assert.ok(manifest?.type==='module'&&Object.keys(manifest).every(k=>['name','version','type','private','description'].includes(k)),'dependencies and scripts forbidden');}
  }
  for(const test of tests){safeName(test);assert.ok(/^test\/.+\.test\.mjs$/.test(test)&&Object.hasOwn(files,test),'test outside contract or missing');}
  return [...tests];
}

// Bootstrap is trusted and fixed. Candidate bytes are stdin data, never a command.
// Separate node process runs the approved files with read-only Node permissions.
const bootstrap=`
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>450000)process.exit(70);}
const {files,tests}=JSON.parse(input);
for(const [name,content] of Object.entries(files)){
  if(!name.split('/').every(s=>/^[a-z][a-z0-9_.-]*$/.test(s)))process.exit(70);
  const dest='/work/'+name;fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,content,{flag:'wx',mode:0o444});
}
if(!tests.every(n=>/^test\\/.+\\.test\\.mjs$/.test(n)&&Object.hasOwn(files,n)))process.exit(70);
const run=spawnSync(process.execPath,['--permission','--allow-fs-read=/work','--allow-fs-read=/work/*','--input-type=module','-e','for(const file of process.argv.slice(1))await import(file);',...tests.map(n=>'/work/'+n)],{cwd:'/work',env:{HOME:'/work',LANG:'C'},stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:4000,maxBuffer:16384});
if(run.error||run.signal||!Number.isInteger(run.status))process.exit(73);
const summary={};for(const k of ['tests','pass','fail','cancelled','skipped','todo']){
  const label=String.fromCharCode(8505)+' '+k+' ';
  const rows=run.stdout.split('\\n').filter(line=>line.startsWith(label)).map(line=>line.slice(label.length).trim());
  if(!run.stdout.trim()&&run.status===0){summary[k]=0;continue;}
  if(rows.length!==1||!rows[0]||String(Number(rows[0]))!==rows[0])process.exit(74);
  summary[k]=Number(rows[0]);
}
console.log(JSON.stringify({status:run.status,...summary}));
`;

export function runNodeTests(files,config,{deadline=Date.now()+15000}={}){
  const tests=boundNodeTests(config,files),treeDigest=sum(files),cfg=fs.mkdtempSync(path.join(os.tmpdir(),'lord-node-test-'));
  const name='lord-node-test-'+randomUUID();
  let id,verdict={profile,treeDigest,pass:false,reason:'environment-failure'},clean=false;
  const call=(args,opts={})=>spawnSync('docker.exe',['--config',cfg,'--host','npipe:////./pipe/dockerDesktopLinuxEngine',...args],{encoding:'utf8',windowsHide:true,timeout:3500,maxBuffer:32768,...opts});
  try{
    // Container creation can wake Docker Desktop's idle Linux VM. Reserve time for the test itself.
    const createTimeout=Math.min(15000,deadline-Date.now()-6000);
    assert.ok(createTimeout>0,'test deadline');
    const create=call(['create','-i','--name',name,'--pull=never','--network=none','--read-only','--user=65534:65534','--cap-drop=ALL','--security-opt=no-new-privileges','--ipc=none','--cpus=1','--memory=256m','--memory-swap=256m','--pids-limit=32','--tmpfs=/work:rw,nosuid,nodev,noexec,size=1m,mode=1777','--workdir=/work','--log-driver=none','--entrypoint=/usr/local/bin/node',pin,'--input-type=module','-e',bootstrap],{timeout:createTimeout});
    if(create.error?.code==='ETIMEDOUT')verdict={...verdict,reason:'test-create-timeout'};
    assert.ok(!create.error&&create.status===0&&/^[a-f0-9]{64}$/.test(create.stdout.trim()),'container create');id=create.stdout.trim();
    assert.ok(Date.now()<deadline,'test deadline');
    const exec=call(['start','-ai',id],{input:JSON.stringify({tests,files}),timeout:Math.max(1,Math.min(7000,deadline-Date.now()))});
    const state=call(['inspect','--format','{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}',id]);
    if(exec.status===0&&state.status===0&&state.stdout.trim()==='exited 0 false'&&Date.now()<deadline){
      const v=JSON.parse(exec.stdout);
      const counts=['status','tests','pass','fail','cancelled','skipped','todo'];
      assert.ok(Object.keys(v).length===counts.length&&counts.every(k=>Number.isSafeInteger(v[k])&&v[k]>=0),'test output invalid');
      const pass=v.status===0&&v.tests>0&&v.pass===v.tests&&v.fail===0&&v.cancelled===0&&v.skipped===0&&v.todo===0;
      verdict={profile,treeDigest,pass,reason:pass?'pass':'tests-not-passed',counts:v};
    }else verdict={...verdict,reason:'test-termination-unconfirmed',exit:exec.status,containerState:state.status===0?state.stdout.trim():null};
  }catch{ /* fail closed */ }
  finally{
    // A lost create acknowledgement can still leave our random name allocated.
    call(['rm','-f',id??name]);
    const remaining=call(['ps','-aq','--filter',`name=^/${name}$`]);
    clean=remaining.status===0&&!remaining.stdout.trim();
    fs.rmSync(cfg,{recursive:true,force:true});
  }
  return clean?verdict:{profile,treeDigest,pass:false,reason:'test-cleanup-unconfirmed'};
}
