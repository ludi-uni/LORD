import path from 'node:path';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {applyWindowsEntryChanges} from './windows-project-entry.mjs';
import {closeSync,fsyncSync,fstatSync,lstatSync,mkdirSync,openSync,readdirSync,readSync,realpathSync,renameSync,linkSync,unlinkSync,writeSync,readFileSync,writeFileSync,rmdirSync} from 'node:fs';

const maxBytes=262144;
const protectedNames=new Set(['node_modules','request-ui-dist','__pycache__','coverage','codex-home','auth.json']);
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export class TrustedProjectFileError extends Error {
  constructor(message,{mutationUncertain=false,code='refused'}={}){super(message);this.mutationUncertain=mutationUncertain;this.code=code;}
}
function fail(message,options){throw new TrustedProjectFileError(message,options);}
export function trustedRelativeParts(value,empty=false,{allowRootGitIgnore=false}={}){
  if(value===''&&empty)return [];
  if(allowRootGitIgnore&&value==='.gitignore')return ['.gitignore'];
  if(typeof value!=='string'||!value||value.length>2048||path.isAbsolute(value)||/^[a-z]:/i.test(value))fail('使用できないパスです。');
  const parts=value.replaceAll('\\','/').split('/');
  for(const name of parts){
    if(!name||name.startsWith('.')||/[<>:"|?*\x00-\x1f\x7f]/.test(name)||/[. ]$/.test(name)||
       /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)||protectedNames.has(name.toLowerCase())||
       /(?:credentials?|passwords?|secrets?|private[_-]?key|(?:^|[._-])tokens?(?:[._-]|$))/i.test(name)||
       /\.(?:pem|key|pfx|p12|sqlite3?(?:-wal|-shm|-journal)?|db(?:-wal|-shm)?)$/i.test(name))fail('保護されたパスは操作できません。',{code:'protected-path'});
  }
  return parts;
}
function partsFor(value,empty=false){return trustedRelativeParts(value,empty);}
function info(file){return lstatSync(file,{bigint:true});}
const identity=s=>({dev:String(s.dev),ino:String(s.ino)});
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
function directory(file){
  const s=info(file);
  if(s.isSymbolicLink()||!s.isDirectory())fail('リンクやフォルダ以外は使用できません。');
  return s;
}
function checkChain(file){
  const parents=[];
  for(let dir=file;;dir=path.dirname(dir)){
    parents.push(dir);
    if(path.dirname(dir)===dir)break;
  }
  for(const dir of parents.reverse())directory(dir);
}
// Another program may hold a file for a moment, and Windows answers EBUSY. Only
// this open is repeated: every check on the opened file still follows it.
// After one file outlasted the waits, others fail at once for a second, so a scan
// over many held files cannot stop the server for long.
const openDelays=[5,10,20],openWait=new Int32Array(new SharedArrayBuffer(4));
function openForRead(file,waits){
  for(let i=0;;i++){
    try{return openSync(file,'r');}
    catch(error){
      if(error?.code!=='EBUSY'||performance.now()-waits.gaveUp<1000)throw error;
      if(i>=openDelays.length){waits.gaveUp=performance.now();throw error;}
      Atomics.wait(openWait,0,0,openDelays[i]);
    }
  }
}
function readBytes(fd,size){
  const bytes=Buffer.alloc(Number(size));
  for(let pos=0;pos<bytes.length;){
    const n=readSync(fd,bytes,pos,bytes.length-pos,pos);if(!n)fail('ファイルが変更されました。');pos+=n;
  }
  return bytes;
}
function writeAll(fd,bytes){
  for(let pos=0;pos<bytes.length;){
    const n=writeSync(fd,bytes,pos,bytes.length-pos,pos);if(!n)fail('ファイルを保存できません。');pos+=n;
  }
}
function absent(file){
  try{info(file);return false;}catch(error){if(error?.code==='ENOENT')return true;throw error;}
}
export function trustedProjectFiles(rootAbsolute,relativeProject){
  if(typeof rootAbsolute!=='string'||!path.isAbsolute(rootAbsolute))fail('許可ルートを確認してください。');
  const original=path.resolve(rootAbsolute);
  checkChain(original);
  const root=realpathSync(original),project=path.join(root,...partsFor(relativeProject));
  if(root!==original)fail('許可ルートの別名は使用できません。');
  checkChain(project);
  if(realpathSync(project)!==project)fail('登録したフォルダの別名は使用できません。');
  const captured={root:{path:root,...identity(directory(root))},project:{path:project,...identity(directory(project))}};
  // Windows may offer a second, short name for the same entry. The path rule only
  // sees what was typed, so the name on disk must be the one that was checked.
  // One answer for every alias-shaped name: it must not reveal what is behind it.
  const openWaits={gaveUp:-Infinity};
  function requireOwnNames(parts){
    const refuse=()=>fail('短縮名などの別名は使用できません。一覧にある名前を指定してください。',{code:'alias'});
    let parent=project;
    for(const name of parts){
      const target=path.join(parent,name);
      let actual;
      try{actual=realpathSync.native(target);}
      catch(error){
        if(!['ENOENT','ENOTDIR'].includes(error?.code))throw error;
        if(/~\d/.test(name))refuse();
        return; // Nothing below a missing entry can be an alias.
      }
      if(path.basename(actual).toLowerCase()!==name.toLowerCase())refuse();
      parent=target;
    }
  }
  function resolve(relative,asDirectory=false){
    const parts=partsFor(relative,asDirectory),file=path.join(project,...parts);
    requireOwnNames(parts);
    checkChain(original);checkChain(asDirectory?file:path.dirname(file));
    if(path.relative(root,realpathSync(original))!==''||!same(identity(directory(root)),captured.root)||!same(identity(directory(project)),captured.project))fail('登録したフォルダが変更されています。');
    return file;
  }
  function canonicalExisting(file){
    let resolved;try{resolved=realpathSync(file);}catch{fail('対象を確認できません。');}
    if(resolved!==file)fail('パスの別名は使用できません。');
    return file;
  }
  function list(relative='',{cursor=0,limit=50,withInventory=false}={}){
    if(!Number.isInteger(cursor)||cursor<0||!Number.isInteger(limit)||limit<1||limit>100)fail('一覧の範囲を確認してください。');
    const folder=resolve(relative,true),entries=[];
    for(const entry of readdirSync(folder,{withFileTypes:true})){
      try{
        const parts=partsFor([relative,entry.name].filter(Boolean).join('/')),s=info(path.join(folder,entry.name));
        if(s.isSymbolicLink()||!(s.isDirectory()||s.isFile())||s.isFile()&&(s.nlink!==1n||s.size>maxBytes))continue;
        entries.push({name:entry.name,path:parts.join('/'),kind:s.isDirectory()?'folder':'file'});
      }catch{/* Concurrently removed and excluded entries are skipped. */}
    }
    entries.sort((a,b)=>a.name.localeCompare(b.name,'ja'));
    const page=entries.slice(cursor,cursor+limit);
    return {path:relative,entries:page,next:cursor+page.length<entries.length?cursor+page.length:null,...(withInventory?{inventoryDigest:hash(JSON.stringify(entries))}:{})};
  }
  function read(relative){
    const file=resolve(relative),before=info(file);
    if(before.isSymbolicLink()||!before.isFile()||before.nlink!==1n||before.size>maxBytes)fail('このファイルは読み取れません。');
    const fd=openForRead(file,openWaits);
    try{
      const s=fstatSync(fd,{bigint:true});
      if(!same(s,before)||s.size>maxBytes||s.nlink!==1n)fail('ファイルが変更されました。');
      const bytes=readBytes(fd,s.size),after=fstatSync(fd,{bigint:true});
      if(after.mtimeNs!==s.mtimeNs||after.size!==s.size||after.nlink!==1n||!same(info(resolve(relative)),s))fail('読み取り中に変更されました。');
      if(bytes.includes(0))fail('テキストファイルを指定してください。');
      let content;
      try{content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{fail('UTF-8テキストを指定してください。');}
      return {path:partsFor(relative).join('/'),content,digest:hash(bytes)};
    }finally{closeSync(fd);}
  }
  function applyChange({path:relative,content,before}){
    if(typeof content!=='string'||!(before===null||typeof before==='string'&&/^[a-f0-9]{64}$/.test(before)))fail('変更内容を確認してください。');
    const bytes=Buffer.from(content,'utf8');
    if(bytes.length>maxBytes||bytes.includes(0))fail('保存できない内容です。');
    const file=resolve(relative),parent=path.dirname(file),parentIdentity=identity(directory(parent));
    if(before!==null&&read(relative).digest!==before)fail('ファイルを読み直してください。');
    const temp=path.join(parent,'.lord-'+randomUUID()+'.tmp'),fd=openSync(temp,'wx',before===null?0o600:Number(info(file).mode&0o777n));
    const tempIdentity=identity(fstatSync(fd,{bigint:true}));
    try{
      try{writeAll(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
      resolve(relative);
      if(!same(parentIdentity,identity(directory(parent)))||!same(tempIdentity,identity(info(temp))))fail('保存先が変わりました。');
      if(before===null)linkSync(temp,file); // Atomic publication that cannot replace an existing entry.
      else{
        if(read(relative).digest!==before)fail('保存前にファイルが変更されました。');
        try{renameSync(temp,file);}
        catch(error){
          // Replacement is atomic. Report a refusal only when the old version is still there.
          if(['EPERM','EACCES','EBUSY'].includes(error?.code)&&read(relative).digest===before)
            fail((Number(info(file).mode)&0o200)===0?'対象のファイルは読み取り専用のため、更新できませんでした。変更はされていません。属性の変更は所有者に依頼してください。':
              '対象のファイルを別のプログラムが使用しているため、更新できませんでした。変更はされていません。',{code:'in-use'});
          throw error;
        }
      }
    }finally{
      try{if(same(tempIdentity,identity(info(temp))))unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}
    }
    return {path:partsFor(relative).join('/'),digest:hash(bytes),created:before===null};
  }
  function createDirectory(relative){
    const file=resolve(relative);
    mkdirSync(file,{mode:0o700});
    return {path:partsFor(relative).join('/'),created:true};
  }
  const moveKey=randomUUID();
  function treeFingerprint(file){
    const initial=info(file),tree={kind:initial.isDirectory()?'folder':'file',identity:identity(initial)},rows=[];
    if(initial.dev.toString()!==captured.project.dev)fail('別の記憶域は操作できません。');
    const pending=[{file,relative:''}];
    while(pending.length){
      const current=pending.pop(),currentInfo=info(current.file);
      checkChain(path.dirname(current.file));
      if(currentInfo.isSymbolicLink()||currentInfo.dev!==initial.dev||(!currentInfo.isDirectory()&&(!currentInfo.isFile()||currentInfo.nlink!==1n||currentInfo.size>maxBytes)))fail('保護対象または確認できない項目が含まれています。');
      const kind=currentInfo.isDirectory()?'folder':'file';
      let contentDigest=null;
      if(kind==='file'){
        const fd=openSync(current.file,'r');
        try{
          const opened=fstatSync(fd,{bigint:true});
          if(!same(opened,currentInfo)||opened.size!==currentInfo.size||opened.mtimeNs!==currentInfo.mtimeNs||opened.nlink!==1n)fail('移動元が変更されています。');
          contentDigest=hash(readBytes(fd,opened.size));
          const after=fstatSync(fd,{bigint:true});
          if(!same(after,opened)||after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||!same(info(current.file),opened))fail('移動元が変更されています。');
        }finally{closeSync(fd);}
      }
      rows.push({relative:current.relative,kind,dev:String(currentInfo.dev),ino:String(currentInfo.ino),size:kind==='file'?String(currentInfo.size):null,contentDigest});
      if(currentInfo.isDirectory()){
        for(const entry of readdirSync(current.file,{withFileTypes:true})){
          partsFor(entry.name);
          const child=path.join(current.file,entry.name),childInfo=info(child);
          if(childInfo.isSymbolicLink()||childInfo.isDirectory()!==entry.isDirectory()||childInfo.isFile()!==entry.isFile()||String(childInfo.dev)!==String(tree.identity.dev))fail('移動元が変更されています。');
          pending.push({file:child,relative:current.relative?[current.relative,entry.name].join('/'):entry.name});
        }
      }
    }
    rows.sort((a,b)=>a.relative.localeCompare(b.relative,'en'));
    const contentRows=rows.map(({relative,kind,size,contentDigest})=>({relative,kind,size,contentDigest}));
    return {tree,digest:hash(JSON.stringify(rows)),contentDigest:hash(JSON.stringify(contentRows)),rows};
  }
  function snapshot(relative){
    const file=canonicalExisting(resolve(relative)),parts=partsFor(relative),fingerprint=treeFingerprint(file);
    const token=createHmac('sha256',moveKey).update(JSON.stringify({path:parts.join('/'),entry:fingerprint.tree.kind,digest:fingerprint.digest})).digest('hex');
    return {path:parts.join('/'),entry:fingerprint.tree.kind,token};
  }
  function verifySnapshot(relative,before){
    if(!before||typeof before!=='string'||!/^[a-f0-9]{64}$/.test(before))fail('移動前の確認記録を指定してください。');
    const file=canonicalExisting(resolve(relative)),parts=partsFor(relative),fingerprint=treeFingerprint(file);
    const token=createHmac('sha256',moveKey).update(JSON.stringify({path:parts.join('/'),entry:fingerprint.tree.kind,digest:fingerprint.digest})).digest('hex');
    if(before!==token)fail('移動元が変更されています。読み直してください。');
    return {entry:fingerprint.tree.kind,identity:fingerprint.tree.identity,digest:fingerprint.digest,contentDigest:fingerprint.contentDigest,rows:fingerprint.rows};
  }
  function inventoryFor(from,to,snapshotInfo,captureInventory){
    if(!captureInventory||snapshotInfo.entry!=='folder')return undefined;
    // The root path is carried separately. Every suffix came from the verified
    // pre-operation tree snapshot, so callers must map it exactly and never by
    // a path-prefix rule.
    return {version:1,kind:'folder',from,...(to?{to}:{}),suffixes:snapshotInfo.rows.map(row=>row.relative)};
  }
  function moveEntry(source,target,kind,snapshotInfo,captureInventory=false){
    const sourceParent=path.dirname(source),targetParent=path.dirname(target),sourceParentIdentity=identity(directory(sourceParent)),targetParentIdentity=identity(directory(targetParent));
    if(!absent(target))fail('移動先が既にあります。');
    if(snapshotInfo.entry==='folder'&&path.relative(source,target).split(path.sep).at(0)!=='..')fail('移動先を移動元の中には指定できません。');
    checkChain(original);checkChain(sourceParent);checkChain(targetParent);canonicalExisting(sourceParent);canonicalExisting(targetParent);
    if(!same(identity(directory(sourceParent)),sourceParentIdentity)||!same(identity(directory(targetParent)),targetParentIdentity))fail('移動中にフォルダが変更されました。');
    const observed=treeFingerprint(source);
    if(observed.digest!==snapshotInfo.digest)fail('操作直前に対象が変更されました。');
    try{
      applyWindowsEntryChanges([{source,destination:target,id:snapshotInfo.identity.ino,directory:snapshotInfo.entry==='folder',hash:observed.rows.find(row=>row.relative==='').contentDigest}]);
    }catch{fail('対象が変更されたか、移動先への操作を確認できません。',{mutationUncertain:true});}
    let after;try{after=treeFingerprint(target);}catch{fail('移動結果を確認できません。',{mutationUncertain:true});}
    if(!absent(source)||after.digest!==snapshotInfo.digest||after.contentDigest!==snapshotInfo.contentDigest||!same(identity(directory(targetParent)),targetParentIdentity))fail('移動結果を確認できません。',{mutationUncertain:true});
    return inventoryFor(null,null,snapshotInfo,captureInventory);
  }
  function rename({path:relative,to,before,captureInventory=false}){
    const parts=partsFor(relative),source=resolve(relative),snapshotInfo=verifySnapshot(relative,before),target=resolve(to),targetParts=partsFor(to);
    if(path.dirname(source)!==path.dirname(target))fail('改名先は同じフォルダにしてください。');
    if(parts.join('/')===targetParts.join('/'))fail('移動元と移動先が同じです。');
    moveEntry(source,target,'rename',snapshotInfo,captureInventory);
    const inventory=inventoryFor(parts.join('/'),targetParts.join('/'),snapshotInfo,captureInventory);
    return {kind:'rename',from:parts.join('/'),path:targetParts.join('/'),entry:snapshotInfo.entry,...(inventory?{inventory}:{})};
  }
  function move({path:relative,to,before,captureInventory=false}){
    const parts=partsFor(relative),source=resolve(relative),snapshotInfo=verifySnapshot(relative,before),destination=resolve(to,true),destinationInfo=directory(destination);
    if(String(destinationInfo.dev)!==String(info(source).dev))fail('別の記憶域への移動は利用できません。');
    const target=path.join(destination,parts.at(-1)),targetParts=[...partsFor(to,true),parts.at(-1)];
    moveEntry(source,target,'move',snapshotInfo,captureInventory);
    const inventory=inventoryFor(parts.join('/'),targetParts.join('/'),snapshotInfo,captureInventory);
    return {kind:'move',from:parts.join('/'),path:targetParts.join('/'),entry:snapshotInfo.entry,...(inventory?{inventory}:{})};
  }
  function trashRoot(create=true){
    const trash=path.join(project,'.lord-trash');
    if(create&&absent(trash)){
      mkdirSync(trash,{mode:0o700});
      const ignore=path.join(trash,'.gitignore');
      writeFileSync(ignore,'*\n',{flag:'wx',mode:0o600});
      const fd=openSync(ignore,'r+');try{fsyncSync(fd);}finally{closeSync(fd);}
    }
    directory(trash);return trash;
  }
  function trash({path:relative,before,captureInventory=false}){
    const parts=partsFor(relative),source=resolve(relative),snapshotInfo=verifySnapshot(relative,before),id=randomUUID(),container=path.join(trashRoot(),id),entry=path.join(container,'entry');
    mkdirSync(container,{mode:0o700});
    const manifest={version:1,id,path:parts.join('/'),entry:snapshotInfo.entry,createdAt:Date.now(),digest:snapshotInfo.contentDigest,identityDigest:snapshotInfo.digest};
    const manifestFile=path.join(container,'manifest.json');
    writeFileSync(manifestFile,JSON.stringify(manifest),{flag:'wx',mode:0o600});
    const manifestFd=openSync(manifestFile,'r+');try{fsyncSync(manifestFd);}finally{closeSync(manifestFd);}
    moveEntry(source,entry,'trash',snapshotInfo,captureInventory);
    const inventory=inventoryFor(parts.join('/'),null,snapshotInfo,captureInventory);
    return {kind:'trash',path:parts.join('/'),entry:snapshotInfo.entry,restoreRef:id,restoreDigest:snapshotInfo.digest,...(inventory?{inventory}:{})};
  }
  function deleteStaged(entry,expected){
    const current=treeFingerprint(entry);
    if(current.tree.kind!==expected.entry||current.digest!==expected.digest)fail('退避内容が変更されています。');
    const entries=current.rows.sort((a,b)=>b.relative.length-a.relative.length).map(item=>({
      source:item.relative?path.join(entry,...item.relative.split('/')):entry,destination:'',id:item.ino,
      directory:item.kind==='folder',hash:item.contentDigest
    }));
    applyWindowsEntryChanges(entries);
  }
  function remove({path:relative,before,captureInventory=false}){
    const receipt=trash({path:relative,before,captureInventory}),container=path.join(trashRoot(),receipt.restoreRef),entry=path.join(container,'entry');
    try{deleteStaged(entry,{entry:receipt.entry,digest:receipt.restoreDigest});}
    catch{fail('退避済みの削除を確定できません。復元または保守確認が必要です。',{mutationUncertain:true});}
    if(!absent(entry))fail('削除結果を確認できません。',{mutationUncertain:true});
    return {...receipt,kind:'delete',permanent:true};
  }
  // An existing quarantine may be purged only when the caller presents the
  // exact audit-bound receipt. This intentionally has no path-only variant.
  function purgeTrash({id,expectedPath,expectedDigest}){
    if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))fail('退避対象を確認してください。');
    if(typeof expectedPath!=='string'||!expectedPath||typeof expectedDigest!=='string'||!/^[a-f0-9]{64}$/.test(expectedDigest))fail('退避記録を確認してください。');
    const container=path.join(trashRoot(false),id),manifestFile=path.join(container,'manifest.json');
    directory(container);const manifestInfo=info(manifestFile);
    if(manifestInfo.isSymbolicLink()||!manifestInfo.isFile()||manifestInfo.nlink!==1n||manifestInfo.size>maxBytes)fail('退避記録を確認してください。');
    let manifest;try{manifest=JSON.parse(readFileSync(manifestFile,'utf8'));}catch{fail('退避記録を確認してください。');}
    if(!manifest||manifest.version!==1||manifest.id!==id||manifest.path!==expectedPath||manifest.identityDigest!==expectedDigest||!['file','folder'].includes(manifest.entry))fail('退避記録を確認してください。');
    const entry=path.join(container,'entry');
    if(absent(entry))fail('退避対象はすでに復元または削除されています。');
    try{deleteStaged(entry,{entry:manifest.entry,digest:expectedDigest});}
    catch{fail('退避済みの削除を確定できません。保守確認が必要です。',{mutationUncertain:true});}
    if(!absent(entry))fail('削除結果を確認できません。',{mutationUncertain:true});
    return {kind:'delete',id,path:expectedPath,entry:manifest.entry,permanent:true};
  }
  function trashStatus({id,expectedPath,expectedDigest}){
    if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))fail('退避対象を確認してください。');
    if(typeof expectedPath!=='string'||!expectedPath||typeof expectedDigest!=='string'||!/^[a-f0-9]{64}$/.test(expectedDigest))fail('退避記録を確認してください。');
    const container=path.join(trashRoot(false),id),manifestFile=path.join(container,'manifest.json');
    directory(container);const manifestInfo=info(manifestFile);
    if(manifestInfo.isSymbolicLink()||!manifestInfo.isFile()||manifestInfo.nlink!==1n||manifestInfo.size>maxBytes)fail('退避記録を確認してください。');
    let manifest;try{manifest=JSON.parse(readFileSync(manifestFile,'utf8'));}catch{fail('退避記録を確認してください。');}
    if(!manifest||manifest.version!==1||manifest.id!==id||manifest.path!==expectedPath||manifest.identityDigest!==expectedDigest||!['file','folder'].includes(manifest.entry))fail('退避記録を確認してください。');
    const entry=path.join(container,'entry');
    if(absent(entry))return {present:false,path:expectedPath,entry:manifest.entry};
    const tree=treeFingerprint(entry);
    if(tree.tree.kind!==manifest.entry||tree.digest!==expectedDigest||tree.contentDigest!==manifest.digest)fail('退避内容を確認できません。');
    return {present:true,path:expectedPath,entry:manifest.entry};
  }
  function restore({id,expectedPath,expectedDigest}){
    if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))fail('復元対象を確認してください。');
    const container=path.join(trashRoot(false),id),manifestFile=path.join(container,'manifest.json');
    directory(container);const manifestInfo=info(manifestFile);
    if(manifestInfo.isSymbolicLink()||!manifestInfo.isFile()||manifestInfo.nlink!==1n||manifestInfo.size>maxBytes)fail('退避記録を確認してください。');
    let manifest;try{manifest=JSON.parse(readFileSync(manifestFile,'utf8'));}catch{fail('退避記録を確認してください。');}
    if(!manifest||manifest.version!==1||manifest.id!==id||manifest.path!==expectedPath||manifest.identityDigest!==expectedDigest||typeof manifest.path!=='string'||!['file','folder'].includes(manifest.entry)||!/^[a-f0-9]{64}$/.test(manifest.digest??'')||!/^[a-f0-9]{64}$/.test(manifest.identityDigest??''))fail('退避記録を確認してください。');
    const target=resolve(manifest.path),entry=path.join(container,'entry');
    if(absent(entry)){
      if(absent(target))fail('復元結果を確認できません。');
      let restored;try{restored=treeFingerprint(canonicalExisting(target));}catch{fail('復元結果を確認できません。');}
      if(restored.tree.kind!==manifest.entry||restored.digest!==manifest.identityDigest||restored.contentDigest!==manifest.digest)fail('復元結果を確認できません。');
      return {kind:'restore',id,path:manifest.path,entry:manifest.entry};
    }
    let tree;try{tree=treeFingerprint(entry);}catch(error){if(error instanceof TrustedProjectFileError)throw error;fail('退避内容を確認できません。');}
    if(tree.tree.kind!==manifest.entry||tree.digest!==expectedDigest||tree.contentDigest!==manifest.digest||!absent(target))fail('復元先または退避内容が変更されています。');
    moveEntry(entry,target,'restore',{entry:manifest.entry,identity:tree.tree.identity,digest:tree.digest,contentDigest:tree.contentDigest});
    return {kind:'restore',id,path:manifest.path,entry:manifest.entry};
  }
  return {identity:captured,list,read,applyChange,createDirectory,inspect:snapshot,rename,move,trash,remove,purgeTrash,trashStatus,restore};
}
