import path from 'node:path';
import {lstatSync,mkdirSync,readdirSync,realpathSync,rmdirSync} from 'node:fs';

const reserved=/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
const hidden=name=>name.startsWith('.');
export class ProjectFolderError extends Error {}

function partsFor(value){
  if(typeof value!=='string'||!value.trim())throw new ProjectFolderError('プロジェクトフォルダーを指定してください。');
  if(/[\x00-\x1f\x7f]/.test(value)||/[. ](?:[\\/]|$)/.test(value))throw new ProjectFolderError('使用できないフォルダー名です。');
  const normalized=value.replaceAll('\\','/');
  if(path.isAbsolute(normalized)||normalized.startsWith('/')||/^[a-z]:/i.test(normalized))throw new ProjectFolderError('絶対パスは指定できません。');
  const parts=normalized.split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'||hidden(part)||reserved.test(part)||/[<>:"|?*]/.test(part)||/[. ]$/.test(part)))throw new ProjectFolderError('使用できないフォルダー名です。');
  return parts;
}

function directoryWithoutLink(location){
  let info;
  try{info=lstatSync(location);}catch{throw new ProjectFolderError('プロジェクトの許可ルートを確認できません。');}
  if(info.isSymbolicLink())throw new ProjectFolderError('シンボリックリンクまたはジャンクションは使用できません。');
  if(!info.isDirectory())throw new ProjectFolderError('フォルダーではありません。');
  return info;
}

function checkedRoot(rootPath){
  const chain=[];
  for(let current=rootPath;;){
    chain.push(current);
    const parent=path.dirname(current);
    if(parent===current)break;
    current=parent;
  }
  for(const entry of chain)directoryWithoutLink(entry);
  try{return realpathSync(rootPath);}catch{throw new ProjectFolderError('プロジェクトの許可ルートを確認できません。');}
}

export function projectFolders(root=process.env.LORD_PROJECTS_ROOT??'D:/Develop'){
  const rootPath=typeof root==='string'&&path.isAbsolute(root)?path.resolve(root):null;
  const created=new WeakMap();
  const requireRoot=()=>{
    if(!rootPath)throw new ProjectFolderError('プロジェクトの許可ルートを指定してください。');
    return checkedRoot(rootPath);
  };
  function checked(parts,{target=true}={}){
    let current=requireRoot();
    for(let index=0;index<parts.length;index++){
      current=path.join(current,parts[index]);
      if(index===parts.length-1&&!target)break;
      directoryWithoutLink(current);
    }
    return current;
  }
  function list(relative=''){
    const parts=relative===''?[]:partsFor(relative),parent=checked(parts),folders=[];
    for(const entry of readdirSync(parent,{withFileTypes:true})){
      if(!entry.isDirectory()||hidden(entry.name)||reserved.test(entry.name))continue;
      const next=[...parts,entry.name];
      try{checked(next);folders.push({name:entry.name,path:next.join('/')});}catch{/* omit unsafe entries */}
    }
    folders.sort((a,b)=>a.name.localeCompare(b.name,'ja'));
    return {path:parts.join('/'),folders,rootLabel:rootPath};
  }
  function bind({mode,path:relative}){
    if(!['existing','new'].includes(mode))throw new ProjectFolderError('フォルダーの使い方を選択してください。');
    const parts=partsFor(relative);
    if(mode==='existing'){
      checked(parts);
      return {mode,path:parts.join('/'),created:false};
    }
    const parent=checked(parts.slice(0,-1)),target=path.join(parent,parts.at(-1));
    try{lstatSync(target);throw new ProjectFolderError('同じ名前のフォルダーがすでにあります。');}
    catch(error){if(error?.code!=='ENOENT')throw error;}
    try{mkdirSync(target);}catch{throw new ProjectFolderError('新しいフォルダーを作成できません。');}
    const info=directoryWithoutLink(target),binding={mode,path:parts.join('/'),created:true};
    created.set(binding,{target,dev:info.dev,ino:info.ino});
    return binding;
  }
  function rollback(binding){
    const owned=created.get(binding);
    if(!owned||binding?.created!==true)return false;
    let info;
    try{checked(partsFor(binding.path));info=directoryWithoutLink(owned.target);}catch{return false;}
    if(info.dev!==owned.dev||info.ino!==owned.ino)return false;
    try{rmdirSync(owned.target);created.delete(binding);return true;}
    catch(error){if(error?.code==='ENOTEMPTY')return false;throw error;}
  }
  return {list,bind,rollback,get rootLabel(){return rootPath;}};
}
