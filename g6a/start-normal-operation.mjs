import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {serve} from '@hono/node-server';
import {Core} from '../g2/core.mjs';
import {appFor} from './server.mjs';
import {normalOperation} from './normal-operation.mjs';
import {connectionSetup} from './connection-setup.mjs';
import {instanceLock} from './interrupted-work.mjs';
import {requestUiIssue} from './request-ui-files.mjs';
import {createDesktopSettings} from './desktop-settings.mjs';

// LORD_PHASE1_ROOT / LORD_PHASE1_PORT exist for isolated tests only; the defaults are the owner's
// non-production location. LORD_NO_OPEN=1 keeps the browser closed (tests, headless use).
const host='127.0.0.1',port=Number(process.env.LORD_PHASE1_PORT??4798),origin=`http://${host}:${port}`;
assert.ok(Number.isSafeInteger(port)&&port>1024&&port!==4796,'invalid non-production port');
const local=fs.realpathSync(process.env.LOCALAPPDATA),root=process.env.LORD_PHASE1_ROOT?fs.realpathSync(process.env.LORD_PHASE1_ROOT):path.join(local,'LORD-Phase1');
assert.equal(process.platform,'win32');
const standard=port===4798&&root===path.join(local,'LORD-Phase1');
const autoStart=process.argv[2]==='--startup-minimized'||process.argv[2]==='--startup-browser';
if(autoStart&&!standard)throw Error('Windows の自動起動には通常の保存先とポート 4798 を使用してください。');
const showBrowser=process.env.LORD_NO_OPEN!=='1'&&process.argv[2]!=='--startup-minimized';
const requestUiRoot=path.join(root,'ui'),url=`${origin}/request-ui/`;
const openBrowser=target=>{if(showBrowser)spawn('cmd.exe',['/d','/c','start','""',target],{detached:true,stdio:'ignore',windowsHide:true}).unref();};

// This is deliberately a Windows system utility rather than a shell command.  A TCP connection
// only proves that *something* accepted it; netstat supplies the owning PID before we make an
// HTTP request. Its path is resolved below from the installed Windows directory, so installations
// outside C:\\Windows are supported too.
const runFile=promisify(execFile);
async function loopbackListenerPid(){
  try{
    const windows=fs.realpathSync(process.env.SystemRoot??'C:\\Windows'),netstat=fs.realpathSync(path.join(windows,'System32','netstat.exe'));
    if(!path.isAbsolute(windows)||path.relative(windows,netstat).toLowerCase()!=='system32\\netstat.exe')return null;
    const {stdout:text}=await runFile(netstat,['-ano','-p','tcp'],{windowsHide:true,timeout:3000,maxBuffer:1048576,encoding:'utf8'});
    const pids=new Set();
    for(const line of text.split(/\r?\n/)){
      const fields=line.trim().split(/\s+/);
      if(fields.length===5&&fields[0].toUpperCase()==='TCP'&&fields[1]===`${host}:${port}`&&fields[3].toUpperCase()==='LISTENING'&&/^[1-9]\d*$/.test(fields[4]))pids.add(Number(fields[4]));
    }
    return pids.size===1?[...pids][0]:null;
  }catch{return null;}
}
function lockPid(){
  try{
    const file=path.join(root,'lord-instance.lock'),st=fs.lstatSync(file);
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>512||fs.realpathSync(file)!==file)return null;
    const value=JSON.parse(fs.readFileSync(file,'utf8'));
    return Number.isSafeInteger(value?.pid)&&value.pid>0?value.pid:null;
  }catch{return null;}
}

// Already running (e.g. second double-click): only reopen the page, never start a second server.
const busy=await new Promise(done=>{const s=net.connect({host,port},()=>{s.destroy();done(true);});s.on('error',()=>done(false));});
if(busy){
  // Never query an unknown listener.  Reopen only the process that both owns this loopback
  // listener and holds this exact data root's validated instance lock.
  const pid=await loopbackListenerPid(),locked=lockPid();
  if(pid===null||pid!==locked){
    console.error(`ポート ${port} の使用元を、このデータフォルダーの LORD と確認できません。別のプログラムや別の LORD が使用していないか確認してください。`);
    process.exit(1);
  }
  const healthy=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(3000)})
    .then(r=>r.url===url&&r.ok&&r.headers.get('content-type')?.startsWith('text/html')&&r.headers.get('content-security-policy')?.includes("frame-ancestors 'none'")).catch(()=>false);
  if(!healthy){console.error(requestUiIssue(requestUiRoot)??'起動中の LORD から依頼デスクを読み込めません。起動ウィンドウの表示を確認してください。');process.exit(1);}
  console.log(`LORDは既に起動しています： ${url}`);openBrowser(url);process.exit(0);
}

const issue=requestUiIssue(requestUiRoot);
if(issue){console.error(issue);process.exit(1);}
assert.equal(fs.realpathSync(root),root);
assert.equal(fs.realpathSync(requestUiRoot),requestUiRoot);
for(const file of ['state.sqlite','state.sqlite-wal','state.sqlite-shm','state.sqlite-journal','registration.mjs','paired-devices.json','connection-setup.json','lord-instance.lock','lord-instance.lock.sqlite','lord-instance.lock.sqlite-wal','lord-instance.lock.sqlite-shm','lord-instance.lock.sqlite-journal']){
  const target=path.join(root,file),st=fs.lstatSync(target,{throwIfNoEntry:false});
  if(st)assert.ok(st.isFile()&&st.nlink===1&&fs.realpathSync(target)===target,'unexpected non-production file binding');
}
// One LORD per data folder (e.g. another port). A live holder keeps its work; nothing is recovered.
const lock=instanceLock(root);
if(!lock.ok){console.error(`別のLORD${Number.isSafeInteger(lock.pid)?`（プロセス ${lock.pid}）`:''}がこのデータを使用中です。そのウィンドウを使ってください。作業中の依頼は保留にしていません。`);process.exit(1);}
process.on('exit',lock.release);for(const sig of ['SIGINT','SIGTERM','SIGBREAK'])process.on(sig,()=>process.exit(0));
// registration.mjs is optional: the screen's "AIに接続" prepares the Codex environment. An owner file
// may still register work targets (repositories, tests, acceptance) or its own environment.
const file=path.join(root,'registration.mjs'),registration=fs.existsSync(file)?(await import(pathToFileURL(file).href)).default:{};
const freshDatabase=!fs.existsSync(path.join(root,'state.sqlite'));
const dbCore=new Core(root);
const core=normalOperation(dbCore,{registration,setup:connectionSetup({root})});
const {loadOrchestrationFactory}=await import('./orchestration-connections.mjs');
const {migrateOrchestration}=await import('./project-orchestration.mjs');
migrateOrchestration(dbCore);
const {installNormalProjectPolicy}=await import('./normal-project-policy.mjs');
try{installNormalProjectPolicy(dbCore);}
catch{
  // Preserve the desk and recovery controls if there is unfinished work or an
  // unknown guard. The catalog keeps normal execution disabled in that case.
  console.warn('通常実行の承認設定を準備できません。実行中の依頼とデータベースの状態を確認してください。');
}
core.projectOrchestration=(await loadOrchestrationFactory(root))(dbCore);

// Existing data folders retain their original schema. Only initialize an empty installation.
if(freshDatabase||dbCore.q("SELECT 1 FROM sqlite_schema WHERE name='project_workspace_schema' AND type='table'")){
  const {projectWorkspace,migrateProjectWorkspace}=await import('./project-workspace.mjs');
  if(freshDatabase){
    const {migrateGoalSchema}=await import('./goal-migrations.mjs');
    migrateGoalSchema(dbCore.db);
    migrateProjectWorkspace(dbCore.db);
  }
  core.projectWorkspace=projectWorkspace(dbCore,core.projectConsultation,{orchestration:core.projectOrchestration});
  assert.ok(core.projectWorkspace,'プロジェクトの保存形式を確認できません。データフォルダーを確認してください。');
}

core.desktop=createDesktopSettings({db:dbCore.db,root,port,standard});
const app=appFor(origin,null,core,{requestUiRoot,localWithoutPairing:true});
serve({hostname:host,port,fetch:app.fetch},()=>{
  core.desktop.start();
  // Only recover interrupted work once this instance owns both the data folder and listener.
  core.projectOrchestration.recoverInterrupted();
  const recovered=core.interruptedWork.recover({holdActive:true});
  if(recovered.length)console.log(`前回終了時の作業記録を確認しました（${recovered.length}件）。自動で再送はしません。`);
  console.log(`LORDを起動しました： ${url}`);
  console.log((showBrowser?'ブラウザーを自動で開きます。':'ブラウザーは自動で開きません。')+'このウィンドウを閉じるとLORDは終了します（作業中の依頼も止まります）。');
  openBrowser(url);
}).on('error',err=>{
  if(err.syscall!=='listen')throw err;
  console.error(`ポート ${port} で LORD を起動できません（${err.code}）。設定担当者にこの番号とエラーを伝えてください。`);
  process.exit(1);
});
