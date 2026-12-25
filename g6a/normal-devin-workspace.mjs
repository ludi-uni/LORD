import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fail=message=>{throw Error(message);};
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const identityOf=stat=>({dev:String(stat.dev),ino:String(stat.ino)});
const sameIdentity=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino;
function winPath(value){
  let normalized=path.win32.normalize(value);
  if(/^\\\\\?\\UNC\\/i.test(normalized))normalized='\\\\'+normalized.slice(8);
  else normalized=normalized.replace(/^\\\\\?\\/,'');
  return normalized.replace(/\\+$/,'').toLowerCase();
}
const nativePath=value=>process.platform==='win32'?path.toNamespacedPath(value):value;
function canonicalExistingPath(value){
  try{return winPath(fs.realpathSync(value));}catch{return winPath(path.resolve(value));}
}

function paths(projectId,env){
  if(typeof projectId!=='string'||!idPattern.test(projectId))fail('プロジェクトIDを確認してください。');
  const local=env.LOCALAPPDATA;
  if(typeof local!=='string'||!path.isAbsolute(local))fail('Devinの専用作業フォルダを確認してください。');
  const profile=env.LORD_CLI_DEVIN_CONFIG_DIR??path.join(local,'LORD','orchestration','profiles','devin');
  if(!path.isAbsolute(profile))fail('Devinの専用設定を確認してください。');
  const userHomes=[env.USERPROFILE,env.HOME,env.APPDATA,env.LOCALAPPDATA,
    env.USERPROFILE&&path.join(env.USERPROFILE,'.devin'),
    env.USERPROFILE&&path.join(env.USERPROFILE,'.config','devin'),
    env.APPDATA&&path.join(env.APPDATA,'devin'),
    env.APPDATA&&path.join(env.APPDATA,'devin','cli')].filter(v=>typeof v==='string'&&path.isAbsolute(v));
  if(userHomes.some(home=>canonicalExistingPath(home)===canonicalExistingPath(profile)))fail('Devinの既定ユーザープロファイルへの信頼登録はできません。');
  const parent=path.join(local,'LORD','orchestration','workspaces','projects');
  const workspace=path.join(parent,projectId.toLowerCase());
  const trustFile=path.join(profile,'AppData','Roaming','devin','cli','trusted_workspaces.json');
  return {local:path.resolve(local),parent,workspace,trustFile,lock:path.join(parent,'.'+projectId.toLowerCase()+'.lock')};
}

function checkDirectory(file){
  const stat=fs.lstatSync(file,{bigint:true});
  if(stat.isSymbolicLink()||!stat.isDirectory())fail('Devinの作業フォルダにリンクまたは不正な項目があります。');
  return stat;
}
function checkChain(file){
  const chain=[];
  for(let current=path.resolve(file);;current=path.dirname(current)){
    chain.push(current);if(path.dirname(current)===current)break;
  }
  for(const current of chain.reverse())checkDirectory(current);
}
function ensureDirectory(file){
  const parent=path.dirname(file);
  if(!fs.existsSync(parent))ensureDirectory(parent);else checkDirectory(parent);
  try{fs.mkdirSync(file,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}
  return checkDirectory(file);
}
function emptyDirectory(file){
  checkChain(file);
  return fs.readdirSync(file).length===0;
}
function identityFor(workspace,trustOwned){
  const stat=checkDirectory(workspace);
  return {path:workspace,...identityOf(stat),trustOwned};
}
function sameDescriptor(actual,expected){
  return expected&&typeof expected==='object'&&expected.path===actual.path&&sameIdentity(actual,expected)&&typeof expected.trustOwned==='boolean'&&expected.trustOwned===actual.trustOwned;
}
function readTrust(file){
  checkChain(path.dirname(file));
  const before=fs.lstatSync(file,{bigint:true});
  if(before.isSymbolicLink()||!before.isFile()||before.nlink!==1n||before.size>65536n)fail('Devinの信頼設定を確認してください。');
  const text=fs.readFileSync(file,'utf8'),after=fs.lstatSync(file,{bigint:true});
  if(after.isSymbolicLink()||!after.isFile()||after.nlink!==1n||after.size!==before.size||!sameIdentity(identityOf(before),identityOf(after)))fail('Devinの信頼設定が読み取り中に変更されました。');
  let data;
  try{data=JSON.parse(text);}catch{fail('Devinの信頼設定を確認してください。');}
  if(!data||Array.isArray(data)||Object.keys(data).length!==1||!Array.isArray(data.trusted_paths)||data.trusted_paths.length>512||data.trusted_paths.some(p=>typeof p!=='string'||!path.win32.isAbsolute(p)))fail('Devinの信頼設定を確認してください。');
  const normalized=data.trusted_paths.map(winPath);
  if(new Set(normalized).size!==normalized.length)fail('Devinの信頼設定に重複があります。');
  return {data,stat:identityOf(before),text,normalized};
}
function exactTrust(trust,workspace){
  const target=winPath(workspace);
  const ancestors=trust.data.trusted_paths.filter(p=>{
    const relative=path.win32.relative(winPath(p),target);
    return relative===''||relative!== '..'&&!relative.startsWith('..\\')&&!path.win32.isAbsolute(relative);
  });
  if(ancestors.length>1||ancestors.length===1&&winPath(ancestors[0])!==target)fail('Devinの作業領域より広い信頼設定があります。');
  return ancestors.length===1;
}
function acquireLock(file){
  const token=randomUUID();let fd;
  try{fd=fs.openSync(file,'wx',0o600);}catch{fail('Devin作業領域が別の実行で使用中です。');}
  try{fs.writeFileSync(fd,token);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  const identity=identityOf(fs.lstatSync(file,{bigint:true}));
  return ()=>{
    const stat=fs.lstatSync(file,{bigint:true});
    if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1n||!sameIdentity(identityOf(stat),identity)||fs.readFileSync(file,'utf8')!==token)fail('Devin作業領域の実行ロックが変わりました。');
    fs.unlinkSync(file);
  };
}
function writeTrust(file,trust,paths){
  const lock=path.join(path.dirname(file),'.lord-trusted-workspaces.lock');
  try{fs.mkdirSync(lock,{mode:0o700});}catch{fail('Devinの信頼設定が別の処理で更新中です。');}
  const temp=path.join(path.dirname(file),'.trusted_workspaces-'+randomUUID()+'.tmp');
  try{
    const current=readTrust(file);
    if(current.text!==trust.text||!sameIdentity(current.stat,trust.stat))fail('Devinの信頼設定が更新されました。もう一度確認してください。');
    const bytes=Buffer.from(JSON.stringify({trusted_paths:paths}));
    const fd=fs.openSync(temp,'wx',0o600);
    try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const before=readTrust(file);
    if(before.text!==trust.text||!sameIdentity(before.stat,trust.stat))fail('Devinの信頼設定が更新されました。もう一度確認してください。');
    fs.renameSync(temp,file);
  }finally{
    try{fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}
    fs.rmdirSync(lock);
  }
}
function verifiedState(projectId,{env=process.env,expectedIdentity}={}){
  const p=paths(projectId,env);
  if(!fs.existsSync(p.workspace)){
    if(expectedIdentity)fail('登録済みのDevin作業フォルダがありません。');
    return {enabled:false,workspace:p.workspace,identity:null,empty:false,availableForStart:false};
  }
  checkChain(p.workspace);
  const empty=fs.readdirSync(p.workspace).length===0;
  const trust=readTrust(p.trustFile),tracked=exactTrust(trust,p.workspace);
  if(!tracked){if(expectedIdentity)fail('Devin作業フォルダの信頼が解除されています。');return {enabled:false,workspace:p.workspace,identity:null,empty,availableForStart:false};}
  const identity=identityFor(p.workspace,expectedIdentity?.trustOwned??false);
  if(expectedIdentity&&!sameDescriptor(identity,expectedIdentity))fail('Devin作業フォルダの登録情報が変わりました。');
  return {enabled:true,workspace:p.workspace,identity,empty,availableForStart:empty&&!fs.existsSync(p.lock)};
}

export function normalDevinWorkspaceStatus(projectId,{env=process.env,expectedIdentity}={}){
  return verifiedState(projectId,{env,expectedIdentity});
}

export function enableNormalDevinWorkspace(projectId,{env=process.env}={}){
  // Test runs once filled this machine's real trust list and stopped Devin.
  if(process.env.NODE_TEST_CONTEXT&&typeof env.LOCALAPPDATA==='string'&&winPath(env.LOCALAPPDATA)===winPath(path.join(os.homedir(),'AppData','Local')))
    fail('試験から実際のDevin設定は変更できません。');
  const p=paths(projectId,env);
  if(fs.existsSync(p.workspace))fail('同じIDのDevin作業フォルダが既にあります。');
  const trust=readTrust(p.trustFile),alreadyTracked=exactTrust(trust,p.workspace);
  const parent=ensureDirectory(p.parent);
  checkChain(p.parent);
  if(!sameIdentity(identityOf(parent),identityOf(checkDirectory(p.parent))))fail('Devin作業領域が変更されました。');
  let dir;
  try{fs.mkdirSync(p.workspace,{mode:0o700});dir=checkDirectory(p.workspace);}catch{fail('新しいDevin作業フォルダを作成できません。');}
  if(fs.readdirSync(p.workspace).length)fail('新しいDevin作業フォルダが空ではありません。');
  const identity=identityFor(p.workspace,!alreadyTracked);
  try{
    if(!alreadyTracked)writeTrust(p.trustFile,trust,[...trust.data.trusted_paths,nativePath(p.workspace)]);
    return {enabled:true,workspace:p.workspace,identity};
  }catch(error){
    if(fs.existsSync(p.workspace)&&sameIdentity(identity,identityFor(p.workspace,!alreadyTracked))&&fs.readdirSync(p.workspace).length===0)fs.rmdirSync(p.workspace);
    throw error;
  }
}

export async function withNormalDevinWorkspace(projectId,expectedIdentity,callback,{env=process.env}={}){
  assert.equal(typeof callback,'function');
  const state=verifiedState(projectId,{env,expectedIdentity}),p=paths(projectId,env);
  if(!state.enabled)fail('このプロジェクトのDevin作業領域は有効ではありません。');
  const release=acquireLock(p.lock);
  let result,error;
  try{
    const fresh=verifiedState(projectId,{env,expectedIdentity});
    if(!fresh.enabled||!fresh.empty)fail('Devin作業領域の実行前状態を確認できません。');
    result=await callback({cwd:fresh.workspace});
  }catch(cause){error=cause;}
  try{
    const after=verifiedState(projectId,{env,expectedIdentity});
    if(!after.enabled||!after.empty)error??=Error('Devin作業領域に実行後のファイルが残っています。確認が必要です。');
  }catch(cause){error??=cause;}
  try{release();}catch(cause){error??=cause;}
  if(error)throw error;
  return result;
}

export function disableNormalDevinWorkspace(projectId,expectedIdentity,{env=process.env}={}){
  const state=verifiedState(projectId,{env,expectedIdentity}),p=paths(projectId,env);
  if(!state.enabled) return {disabled:true,trustRetained:false};
  const release=acquireLock(p.lock);let result,error;
  try{
    const fresh=verifiedState(projectId,{env,expectedIdentity});
    if(!fresh.enabled||!emptyDirectory(p.workspace))fail('Devin作業領域に未完了の処理またはファイルがあります。');
    const trust=readTrust(p.trustFile),tracked=exactTrust(trust,p.workspace);
    if(!tracked)fail('Devin作業領域の信頼が解除されています。');
    if(expectedIdentity.trustOwned)writeTrust(p.trustFile,trust,trust.data.trusted_paths.filter(x=>winPath(x)!==winPath(p.workspace)));
    fs.rmdirSync(p.workspace);
    result={disabled:true,trustRetained:!expectedIdentity.trustOwned};
  }catch(cause){error=cause;}
  try{release();}catch(cause){error??=cause;}
  if(error)throw error;
  return result;
}
