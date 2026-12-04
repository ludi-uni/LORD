// Narrow exception for the Cargo output named on the approval screen.
import {createHash,randomUUID} from 'node:crypto';
import {runCleanupGit,verifyCleanupGitRoot} from './cleanup-git.mjs';
import {lstatSync,readdirSync,realpathSync,readFileSync,mkdirSync,writeFileSync,rmdirSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {setImmediate as yieldLoop} from 'node:timers/promises';
import {applyWindowsEntryChanges,unlinkStagedBuildEntries} from './windows-project-entry.mjs';

const relativeTarget='ui-bakeoff/target';

const maxEntries=100000;
export class GeneratedCargoTargetError extends Error {
  constructor(message,{mutationUncertain=false}={}){super(message);this.mutationUncertain=mutationUncertain;}
}
const fail=message=>{throw new GeneratedCargoTargetError(message);};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stat=name=>lstatSync(name,{bigint:true});

function git(project,args,expected=[0]){
  try{return runCleanupGit(project,args,{allowFailure:expected.includes(1),maxBuffer:262144});}
  catch{fail('Gitで生成先を確認できません。');}
}
function checkedDirectory(dir){
  const s=stat(dir);
  if(!s.isDirectory()||s.isSymbolicLink()||realpathSync(dir)!==dir)fail('生成先のフォルダの実体を確認してください。');
  return s;
}
function checkedWorkspace(root){
  if(process.platform!=='win32'||!path.isAbsolute(root))fail('管理PCの生成先を確認してください。');
  const project=path.resolve(root),workspace=path.join(project,'ui-bakeoff');
  verifyCleanupGitRoot(project);checkedDirectory(project);checkedDirectory(workspace);
  if(path.resolve(git(project,['rev-parse','--show-toplevel']).stdout.trim())!==project)fail('Gitのプロジェクト直下でのみ使えます。');
  const manifest=path.join(workspace,'Cargo.toml'),s=stat(manifest);
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1n||s.size>262144n||realpathSync(manifest)!==manifest)fail('Cargo設定を確認できません。');
  const text=readFileSync(manifest,'utf8');
  if(!/^\[workspace\]\s*$/m.test(text)||!/^members\s*=\s*\[[^\]]*"slint"/m.test(text))fail('対象のCargo workspace設定を確認できません。');
  if(git(project,['ls-files','--others','--exclude-standard','-z','--',relativeTarget]).stdout||git(project,['ls-files','-z','--',relativeTarget]).stdout||git(project,['ls-tree','-r','--name-only','-z','HEAD','--',relativeTarget]).stdout)fail('Gitの追跡ファイルを含むため削除できません。');
  if(git(project,['check-ignore','-q','--',relativeTarget+'/'],[0,1]).status!==0)fail('この生成先はGitの無視対象ではありません。');
  return {project,workspace,target:path.join(workspace,'target')};
}
function generatedName(relative){
  if(!relative)return true;
  const names=relative.split('/'),[profile,second]=names;
  if(names.some(n=>/^(?:credentials?|passwords?|secrets?|private[_-]?key|auth\.json)$/i.test(n)||/\.(?:pem|key|p12|pfx|sqlite3?|kdbx)$/i.test(n)))return false;
  if(names.length===1)return ['debug','release','.rustc_info.json','CACHEDIR.TAG'].includes(profile);
  if(!['debug','release'].includes(profile))return false;
  if(names.length>2&&!['build','deps','incremental','examples','.fingerprint'].includes(second))return false;
  if(names.length===2&&!['build','deps','incremental','examples','.fingerprint','.cargo-lock','.cargo-build-lock','.cargo-artifact-lock'].includes(second)&&!(/\.(exe|pdb|lib|rlib|dll|rmeta|d|exp|a)$/i.test(second)))return false;
  return names.every((n,i)=>!n.startsWith('.')||(i===1&&['.fingerprint','.cargo-lock','.cargo-build-lock','.cargo-artifact-lock'].includes(n)));
}
function inventory(target){
  const base=checkedDirectory(target),pending=[''],rows=[],linkCounts=new Map();
  let bytes=0;
  while(pending.length){
    const relative=pending.pop(),file=relative?path.join(target,...relative.split('/')):target,s=stat(file);
    if(!generatedName(relative)||s.dev!==base.dev||s.isSymbolicLink()||(!s.isDirectory()&&!s.isFile()))
      fail('生成物と特定できない項目またはリンクがあります。');
    const dir=s.isDirectory();
    const row={relative,dir,id:String(s.ino),dev:String(s.dev),size:dir?'0':String(s.size),mtime:dir?'0':String(s.mtimeNs),links:dir?1:Number(s.nlink)};
    rows.push(row);if(rows.length>maxEntries)fail('確認できる生成物の件数を超えています。');
    if(dir){
      checkedDirectory(file);
      for(const name of readdirSync(file))pending.push(relative?relative+'/'+name:name);
    }else{
      bytes+=Number(s.size);linkCounts.set(row.id,(linkCounts.get(row.id)??0)+1);
    }
  }
  if(rows.some(r=>!r.dir&&r.links!==linkCounts.get(r.id)))fail('生成先の外にもリンクされたファイルがあります。');
  rows.sort((a,b)=>a.relative<b.relative?-1:a.relative>b.relative?1:0);
  return {rows,bytes,treeDigest:hash(rows)};
}
function observation(root){
  const paths=checkedWorkspace(root);
  let present;
  try{present=stat(paths.target);}catch(e){if(e.code==='ENOENT')return {...paths,exists:false};throw e;}
  if(!present.isDirectory()||present.isSymbolicLink())fail('生成先の実体を確認してください。');
  const snapshot=inventory(paths.target);
  const token=hash({project:paths.project,path:relativeTarget,treeDigest:snapshot.treeDigest});
  return {...paths,...snapshot,token,exists:true};
}
export function inspectGeneratedCargoTarget(root){
  try{
    const r=observation(root);
    if(!r.exists)return {path:relativeTarget,exists:false,eligible:false,reason:'生成先は存在しません。'};
    return {path:relativeTarget,exists:true,eligible:true,treeDigest:r.treeDigest,entries:r.rows.length-1,bytes:r.bytes,token:r.token};
  }catch(e){if(e instanceof GeneratedCargoTargetError)throw e;fail('生成先を安全に確認できません。');}
}
export async function deleteGeneratedCargoTarget(root,{before,authorize=()=>{}}){
  authorize();const r=observation(root);if(!r.exists||typeof before!=='string'||before!==r.token)fail('追加承認後に生成物が変わりました。依頼を作り直してください。');
  const container=path.join(r.workspace,'.lord-cargo-trash-'+randomUUID());
  checkedDirectory(r.workspace);
  mkdirSync(container,{mode:0o700});checkedDirectory(container);
  const ignore=path.join(container,'.gitignore');writeFileSync(ignore,'*\n',{flag:'wx',flush:true});
  const entry=path.join(container,'entry');
  const receipt=path.join(container,'receipt.json');
  writeFileSync(receipt,JSON.stringify({path:relativeTarget,treeDigest:r.treeDigest,entries:r.rows.length-1}),{flag:'wx',flush:true});
  try{
    authorize();applyWindowsEntryChanges([{source:r.target,destination:entry,directory:true,id:r.rows[0].id}]);
    if(inventory(entry).treeDigest!==r.treeDigest)throw Error('snapshot mismatch');
    const rows=r.rows.sort((a,b)=>b.relative.length-a.relative.length);
    for(let start=0;start<rows.length;start+=512){
      await yieldLoop();authorize();checkedDirectory(container);
      const items=rows.slice(start,start+512).map(row=>({
        source:row.relative?path.join(entry,...row.relative.split('/')):entry,
        destination:'',directory:row.dir,id:row.id,links:row.links,length:row.size,
        writeTime:row.dir?'0':String(BigInt(row.mtime)/100n+116444736000000000n)
      }));
      unlinkStagedBuildEntries(entry,items);
    }
    if(lstatSync(entry,{throwIfNoEntry:false})||lstatSync(r.target,{throwIfNoEntry:false}))throw Error('not absent');
    unlinkSync(receipt);unlinkSync(ignore);rmdirSync(container);
  }catch{
    throw new GeneratedCargoTargetError('生成物の処理が中断しました。再送せず、管理PCで退避記録と残存物を確認してください。',{mutationUncertain:true});
  }
  return {path:relativeTarget,entries:r.rows.length-1,treeDigest:r.treeDigest,permanent:true};
}

