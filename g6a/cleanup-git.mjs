// Read-only, bounded Git evidence for a trusted project cleanup decision.
// Model-facing reports use counts. Only the project owner receives bounded
// relative hints about protected names outside the comparison.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {closeSync,existsSync,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {trustedRelativeParts} from './trusted-project-files.mjs';

const gitExe='C:\\Program Files\\Git\\cmd\\git.exe';
const supportedCommands=new Set(['rev-parse','status','worktree','check-ignore','ls-files','ls-tree']);
const manifestEntryLimit=2000,manifestByteLimit=8*1024*1024,manifestFileLimit=1024*1024,chunkSize=64*1024;
export class CleanupGitError extends Error {}
const fail=message=>{throw new CleanupGitError(message);};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function assertSafeConfig(file) {
  if(!existsSync(file))return;
  const stat=lstatSync(file);if(stat.isSymbolicLink()||!stat.isFile()||stat.size>262144)fail('Git の設定を確認してください。');
  const parsed=spawnSync(gitExe,['config','--no-includes','--file',file,'--null','--name-only','--list'],{
    encoding:'utf8',windowsHide:true,timeout:5000,maxBuffer:262144,
    env:{SystemRoot:process.env.SystemRoot,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_ALLOW_PROTOCOL:''}
  });
  if(parsed.error||parsed.status!==0)fail('Git の設定形式を確認してください。');
  for(const key of parsed.stdout.toLowerCase().split('\0')){
    if(/^(include\.|includeif\.|filter\.|alias\.|core\.(fsmonitor|hookspath|worktree)$|diff\..*(external|command|textconv)$)/.test(key))
      fail('外部処理を含む Git 設定では状態を確認できません。');
  }
}
export function runCleanupGit(project,args,{allowFailure=false,maxBuffer=1048576}={}) {
  if(!Array.isArray(args)||!supportedCommands.has(args[0])||args.some(value=>typeof value!=='string'||value.includes('\0')))fail('Git の照会を確認してください。');
  if(!existsSync(gitExe))fail('信頼済みの Git を確認してください。');
  const normalized=path.resolve(project);
  const result=spawnSync(gitExe,['--no-optional-locks','-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c','core.useBuiltinFSMonitor=false','-c','core.hooksPath=NUL','-c','core.attributesfile=NUL','--no-replace-objects','-C',normalized,...args],{
    encoding:'utf8',windowsHide:true,maxBuffer,timeout:10000,
    env:{SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0'}
  });
  if(result.error||(!allowFailure&&result.status!==0))fail('Git の状態を確認できません。');
  if(allowFailure&&result.status!==0&&result.status!==1)fail('Git の状態を確認できません。');
  return result;
}
export function verifyCleanupGitRoot(root) {
  if(typeof root!=='string'||!path.isAbsolute(root))fail('プロジェクトの場所を確認してください。');
  const project=path.resolve(root);let canonical;try{canonical=realpathSync(project);}catch{fail('プロジェクトの場所を確認してください。');}
  const gitRoot=path.resolve(runCleanupGit(project,['rev-parse','--show-toplevel']).stdout.trim());
  if(canonical!==project||gitRoot!==project)fail('Git の作業ツリーを確認してください。');
  const gitDir=runCleanupGit(project,['rev-parse','--git-dir']).stdout.trim();
  const commonDir=runCleanupGit(project,['rev-parse','--git-common-dir']).stdout.trim();
  try{for(const dir of new Set([path.resolve(project,gitDir),path.resolve(project,commonDir)])){assertSafeConfig(path.join(dir,'config'));assertSafeConfig(path.join(dir,'config.worktree'));}}catch(error){if(error instanceof CleanupGitError)throw error;fail('Git の設定を確認してください。');}
  return project;
}
function ignored(project,relative) {
  const result=runCleanupGit(project,['check-ignore','--no-index','-q','--',relative.endsWith('/')?relative:relative+'/'],{allowFailure:true});
  return result.status===0;
}
export function inspectCleanupGit(root) {
  const project=verifyCleanupGitRoot(root);
  const {counts:status}=manifestStatus(project);
  const worktrees=runCleanupGit(project,['worktree','list','--porcelain']).stdout.split(/\r?\n/).filter(line=>line.startsWith('worktree ')).length;
  const target='ui-bakeoff/target',temp='temp';
  const result={status:{...status,clean:status.staged===0&&status.unstaged===0&&status.untracked===0&&status.excludedCaches===0},ignore:{target:{exists:existsSync(path.join(project,...target.split('/'))),ignored:ignored(project,target)},temp:{exists:existsSync(path.join(project,temp)),ignored:ignored(project,temp)}},worktrees};
  return {...result,digest:digest(result)};
}

function safeRelative(relative) {
  try{
    const parts=trustedRelativeParts(relative,false,{allowRootGitIgnore:relative==='.gitignore'});
    return parts.join('/');
  }catch{throw Error('protected-path');}
}
function gitRelative(relative) {
  if(typeof relative!=='string'||!relative||relative.includes('\\')||relative.includes('\0')||
    relative.split('/').some(part=>!part||part==='.'||part==='..'))fail('Git の状態を確認してください。');
  return relative;
}
// Match generated leaves, not entire directories. Never read cache contents
// or give file operations permission to enter a cache. Other path components
// must still pass the normal checks for private and reserved names.
function generatedCache(project,relative){
  const parts=relative.split('/');
  const index=parts.findIndex(name=>['__pycache__','.pytest_cache','.ruff_cache'].includes(name));
  if(index<0)return false;
  const leaf=parts.slice(index+1).join('/');
  const known=parts[index]==='__pycache__'
    ?/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*\.(?:cpython-\d{2,4}t?|pypy\d{2,4}(?:-pp\d{2,4})?)(?:\.opt-\d+|-pytest-\d+(?:\.\d+){1,3})?\.pyc$/u.test(leaf)
    :parts[index]==='.pytest_cache'
      ?/^(?:CACHEDIR\.TAG|v\/cache\/(?:nodeids|lastfailed|stepwise))$/.test(leaf)
      :/^(?:CACHEDIR\.TAG|\d+\.\d+\.\d+\/\d+)$/.test(leaf);
  if(!known)return false;
  try{
    trustedRelativeParts(parts.filter((_,i)=>i!==index).join('/'));
    let current=project;
    for(const [i,part] of parts.entries()){
      current=path.join(current,part);
      const info=lstatSync(current);
      if(info.isSymbolicLink()||(i===parts.length-1?(!info.isFile()||info.nlink!==1):!info.isDirectory()))return false;
    }
    return realpathSync(current)===current;
  }catch{return false;}
}
function ownerPathHint(relative){
  // Identify the first protected component without disclosing descendants.
  const parts=relative.split('/'),visible=[];
  for(const name of parts){
    visible.push(name);
    try{trustedRelativeParts(name);}catch{break;}
  }
  const hint=visible.join('/').replace(/[\p{Cc}\p{Cf}]/gu,'�').replace(/[A-Za-z0-9_-]{32,}/g,'…');
  const suffix=visible.length<parts.length?'/…':'';
  return hint.length>196?hint.slice(0,195)+'…':hint+suffix;
}
function manifestStatus(project) {
  const text=runCleanupGit(project,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=all','--no-renames'],{maxBuffer:4*1024*1024}).stdout;
  const states=[],paths=new Set();
  const counts={staged:0,unstaged:0,untracked:0,excludedCaches:0};
  let protectedCount=0;
  for(const row of text.split('\0')){
    if(!row)continue;
    if(row.length<4||row[2]!==' ')fail('Git の状態を確認してください。');
    const code=row.slice(0,2),raw=gitRelative(row.slice(3));
    // LORD recovery files are accounted for by their own restore/purge records.
    if(raw.startsWith('.lord-trash/'))continue;
    if(code==='??'&&generatedCache(project,raw)){counts.excludedCaches++;continue;}
    if(code==='??')counts.untracked++;
    else{if(code[0]!==' ')counts.staged++;if(code[1]!==' ')counts.unstaged++;}
    try{states.push({path:safeRelative(raw),state:code==='??'?'untracked':code});}
    catch(error){
      if(error.message!=='protected-path')throw error;
      protectedCount++;
      if(paths.size<5)paths.add(ownerPathHint(raw));
    }
  }
  const pathCheck={status:protectedCount?'blocked':'ok',excludedCount:counts.excludedCaches,protectedCount,paths:[...paths]};
  return {states:states.sort((a,b)=>a.path.localeCompare(b.path)),counts,pathCheck};
}
export function inspectCleanupPaths(root){
  return manifestStatus(verifyCleanupGitRoot(root)).pathCheck;
}
function blockedManifest(pathCheck){
  const value={complete:false,reason:'protected-path',entries:[],coverage:{entries:0,bytes:0}};
  return {...value,digest:digest(value),pathCheck};
}
function indexEntries(project) {
  const result=new Map();
  const text=runCleanupGit(project,['ls-files','-s','-z'],{maxBuffer:4*1024*1024}).stdout;
  for(const row of text.split('\0')){
    if(!row)continue;
    const match=/^(\d+) ([0-9a-f]{40,64}) (\d)\t(.+)$/.exec(row);
    if(!match)fail('Git の状態を確認してください。');
    const relative=gitRelative(match[4]);
    if(match[3]!=='0'||result.has(relative))fail('競合中の Git 状態では整理前の記録を作成できません。');
    result.set(relative,{mode:match[1],blob:match[2]});
  }
  return result;
}
function indexFlags(project) {
  const output=runCleanupGit(project,['ls-files','-v','-z'],{maxBuffer:4*1024*1024}).stdout;
  for(const row of output.split('\0')){
    if(!row)continue;
    if(row.length<3||row[1]!==' ')fail('Git の状態を確認してください。');
    const flag=row[0];
    if(flag==='S'||flag!==flag.toUpperCase())fail('特別な Git 索引状態では整理前の記録を作成できません。');
  }
  return digest(output);
}
function equalFileStat(left,right) {
  return left.dev===right.dev&&left.ino===right.ino&&left.size===right.size&&left.mtimeMs===right.mtimeMs&&left.nlink===right.nlink;
}
function identity(project,relative,budget) {
  const absolute=path.resolve(project,...safeRelative(relative).split('/'));
  if(!absolute.startsWith(project+path.sep))fail('Git の状態を確認してください。');
  let stat;try{stat=lstatSync(absolute);}catch(error){if(error?.code==='ENOENT')return {kind:'absent'};fail('Git の状態を確認してください。');}
  if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)fail('リンクされたファイルでは整理前の記録を作成できません。');
  let canonical;try{canonical=realpathSync(absolute);}catch{fail('Git の状態を確認してください。');}
  if(canonical!==absolute||stat.size>manifestFileLimit||budget.used+stat.size>manifestByteLimit)throw Error('manifest-limit');
  let descriptor;try{descriptor=openSync(absolute,'r');}catch{fail('Git の状態を確認してください。');}
  try{
    const opened=fstatSync(descriptor),pathAfter=lstatSync(absolute);if(!equalFileStat(stat,opened)||!equalFileStat(stat,pathAfter)||opened.nlink!==1)fail('ファイルの状態が変わりました。');
    const hasher=createHash('sha256'),buffer=Buffer.allocUnsafe(chunkSize);let offset=0;
    while(offset<opened.size){const read=readSync(descriptor,buffer,0,Math.min(buffer.length,opened.size-offset),offset);if(read<=0)fail('ファイルの状態を確認できません。');hasher.update(buffer.subarray(0,read));offset+=read;}
    const after=fstatSync(descriptor),pathFinal=lstatSync(absolute);if(!equalFileStat(opened,after)||!equalFileStat(opened,pathFinal)||after.nlink!==1||realpathSync(absolute)!==absolute)fail('ファイルの状態が変わりました。');
    budget.used+=opened.size;return {kind:'file',size:opened.size,digest:hasher.digest('hex')};
  }finally{closeSync(descriptor);}
}
// This stays inside LORD's audit record. Callers decide which comparison summary,
// if any, is safe to show a reviewer. File contents never leave this module.
export function captureCleanupManifest(root) {
  try{
    const project=verifyCleanupGitRoot(root),head=runCleanupGit(project,['rev-parse','--verify','HEAD']).stdout.trim();
    const {states,pathCheck}=manifestStatus(project);
    if(pathCheck.protectedCount)return blockedManifest(pathCheck);
    const index=indexEntries(project),flags=indexFlags(project);
    if(states.length>manifestEntryLimit){
      const value={complete:false,reason:'entry-limit',entries:[],coverage:{entries:0,bytes:0}};return {...value,digest:digest(value)};
    }
    const budget={used:0};
    const entries=states.map(({path:relative,state})=>({path:relative,state,...(index.has(relative)?{index:index.get(relative)}:{}),identity:identity(project,relative,budget)}));
    const recheck=manifestStatus(project);
    if(recheck.pathCheck.protectedCount)return blockedManifest(recheck.pathCheck);
    const unchanged=head===runCleanupGit(project,['rev-parse','--verify','HEAD']).stdout.trim()&&flags===indexFlags(project)&&JSON.stringify(states)===JSON.stringify(recheck.states)&&JSON.stringify([...index])===JSON.stringify([...indexEntries(project)]);
    if(!unchanged){const value={complete:false,reason:'state-changed',entries:[],coverage:{entries:0,bytes:0}};return {...value,digest:digest(value)};}
    const value={complete:true,head,entries,coverage:{entries:entries.length,bytes:budget.used,excludedCaches:pathCheck.excludedCount}};return {...value,digest:digest(value)};
  }catch(error){
    if(['manifest-limit','protected-path'].includes(error?.message)){
      const value={complete:false,reason:error.message==='protected-path'?'protected-path':'byte-limit',entries:[],coverage:{entries:0,bytes:0}};return {...value,digest:digest(value)};
    }
    throw error;
  }
}
function selected(targets) {
  if(!Array.isArray(targets)||targets.some(value=>typeof value!=='string'))fail('整理対象を確認してください。');
  try{return new Set(targets.map(safeRelative));}catch{fail('整理対象を確認してください。');}
}
export function compareCleanupManifests(before,after,targets=[]) {
  if(before?.reason==='protected-path'||after?.reason==='protected-path')return {complete:false,reason:'protected-path'};
  if(!before?.complete||!after?.complete||!Array.isArray(before?.entries)||!Array.isArray(after?.entries))return {complete:false,reason:'incomplete-manifest'};
  if(before.head!==after.head)return {complete:false,reason:'head-changed'};
  const allowed=selected(targets),old=new Map(before.entries.map(entry=>[entry.path,entry])),next=new Map(after.entries.map(entry=>[entry.path,entry]));
  const preserved=[],targetsChanged=[],unexpected=[];
  for(const relative of [...new Set([...old.keys(),...next.keys()])].sort()){
    const previous=old.get(relative),current=next.get(relative);
    if(JSON.stringify(previous)===JSON.stringify(current)){preserved.push(relative);continue;}
    const item={path:relative,before:previous?.state??'clean',after:current?.state??(previous?.state==='untracked'?'no-longer-listed':'clean')};
    (allowed.has(relative)?targetsChanged:unexpected).push(item);
  }
  const value={complete:true,preserved,targets:targetsChanged,unexpected,changed:[...targetsChanged,...unexpected]};return {...value,digest:digest(value)};
}
