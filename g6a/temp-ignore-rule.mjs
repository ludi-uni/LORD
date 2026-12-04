// One narrowly-scoped, owner-authorized .gitignore update. No arbitrary file or
// rule is accepted here: the only possible addition is the literal /temp/.
import {createHash} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {CleanupGitError,runCleanupGit,verifyCleanupGitRoot} from './cleanup-git.mjs';
import {appendLiteralTempIgnore} from './windows-temp-ignore.mjs';

export class TempIgnoreRuleError extends Error { constructor(message,{mutationUncertain=false}={}){super(message);this.mutationUncertain=mutationUncertain;} }
const fail=(message,options)=>{throw new TempIgnoreRuleError(message,options);};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const rule='/temp/';

function gitPathEvidence(project) {
  for(const args of [['ls-files','--','temp/'],['ls-tree','-r','--name-only','HEAD','--','temp/']]) {
    const result=runCleanupGit(project,args);
    if(result.stdout.trim())return false;
  }
  return true;
}
function ignored(project) {
  const result=runCleanupGit(project,['check-ignore','--no-index','-q','--','temp/'],{allowFailure:true});
  return result.status===0;
}
function source(project) {
  const file=path.join(project,'.gitignore');
  if(!existsSync(file))return {file,beforeDigest:null,bytes:Buffer.alloc(0)};
  let stat,bytes;try{stat=lstatSync(file,{bigint:true});if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1n||stat.size>262144||realpathSync(file)!==file)fail('.gitignore を安全に確認できません。');bytes=readFileSync(file);}catch(error){if(error instanceof TempIgnoreRuleError)throw error;fail('.gitignore を確認してください。');}
  if(bytes.includes(0))fail('.gitignore を安全に確認できません。');
  return {file,beforeDigest:digest(bytes),bytes};
}
export function inspectTempIgnoreRule(root) {
  let project;try{project=verifyCleanupGitRoot(root);}catch(error){if(error instanceof CleanupGitError)fail(error.message);throw error;}
  const current=source(project),alreadyIgnored=ignored(project),eligible=gitPathEvidence(project);
  return {path:'.gitignore',rule,eligible,alreadyIgnored,beforeDigest:current.beforeDigest};
}

// The helper source is static. Caller data arrives as JSON on stdin, never in a
// shell string. It opens the one root .gitignore with no share access, verifies
// its exact preimage, then appends with its existing newline convention.
function nativeAppend(file,beforeDigest) {
  if(process.platform!=='win32')fail('この設定はWindowsでのみ利用できます。');
  const parent=path.dirname(file);let rootId;
  try{const stat=lstatSync(parent,{bigint:true});if(stat.isSymbolicLink()||!stat.isDirectory())fail('プロジェクトの場所を確認してください。');rootId=String(stat.ino);}catch(error){if(error instanceof TempIgnoreRuleError)throw error;fail('プロジェクトの場所を確認してください。');}
  try{return appendLiteralTempIgnore({root:parent,rootId,file,beforeDigest,absent:beforeDigest===null});}
  catch{fail('.gitignore の追記結果を確認できません。',{mutationUncertain:true});}
}
export function appendTempIgnoreRule(root,{beforeDigest,authorize}={}) {
  if(authorize!==true)fail('この依頼で /temp/ の無視設定を許可してください。');
  const evidence=inspectTempIgnoreRule(root);
  if(!evidence.eligible)fail('追跡中の temp を含むため、無視設定は追加できません。');
  if(evidence.alreadyIgnored)return {path:'.gitignore',rule,ignored:true,created:false,unchanged:true};
  if(beforeDigest!==evidence.beforeDigest)fail('.gitignore が確認後に変わりました。再取得してください。');
  const project=verifyCleanupGitRoot(root),current=source(project);if(current.beforeDigest!==beforeDigest)fail('.gitignore が確認後に変わりました。再取得してください。');
  const result=nativeAppend(current.file,beforeDigest);
  if(!ignored(project))fail('/temp/ の追記は完了しましたが、Git の無視設定を確認できません。',{mutationUncertain:true});
  return {path:'.gitignore',rule,ignored:true,created:result.created===true};
}
