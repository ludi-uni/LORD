// Test evidence is advisory context only.  It is deliberately reconstructed
// from the already approved, complete review material and never from a
// repair body or runner result.
import {sha256} from './tree-store-v2.mjs';
import {hasExplicitCaseTable,testAppendLimit} from './review-case-table.mjs';

function candidateFiles(candidate, paths){
  if(!candidate || typeof candidate.digest!=='string' || !Array.isArray(candidate.files) ||
    candidate.files.length!==paths.length)return null;
  const files=new Map();
  for(let index=0;index<paths.length;index++){
    const file=candidate.files[index];
    if(!file || file.path!==paths[index] || typeof file.sha256!=='string' || files.has(file.path))return null;
    files.set(file.path,file);
  }
  return files;
}

function completeBrief(brief, files, paths){
  if(!brief || brief.truncated!==false || !Array.isArray(brief.changes) || brief.changes.length!==paths.length ||
    !Array.isArray(brief.checks) || !Array.isArray(brief.files) || brief.files.length!==paths.length)return null;
  const changes=new Map(),checks=new Map(),coverage=new Set();
  for(const file of brief.files){
    if(!file || !files.has(file.path) || file.complete!==true || coverage.has(file.path))return null;
    coverage.add(file.path);
  }
  for(const change of brief.changes){
    const file=files.get(change?.path);
    if(!file || changes.has(change.path) || change.afterDigest!==file.sha256 || change.unread===true ||
      change.incomplete===true || change.truncated===true)return null;
    // An explicitly current file has either no hunks (an unchanged file) or
    // a current, non-unread value for every presented hunk.
    if(!Array.isArray(change.hunks)||change.hunks.some(h=>!h?.prior?.complete||!h.current||h.current.unread))return null;
    changes.set(change.path,change);
  }
  for(const check of brief.checks){
    if(!check || typeof check.id!=='string' || typeof check.status!=='string' || checks.has(check.id))return null;
    checks.set(check.id,check.status);
  }
  return changes.size===paths.length&&coverage.size===paths.length?checks:null;
}

function registeredGroups(policy, files){
  if(!Array.isArray(policy.qualityGroups))return null;
  const groups=[],ids=new Set();
  for(const group of policy.qualityGroups){
    const target=group?.target;
    if(!group || typeof group.id!=='string' || ids.has(group.id) || !Array.isArray(group.steps) || !group.steps.length ||
      !target || typeof target.testFile!=='string' || typeof target.moduleFile!=='string' ||
      target.testFile===target.moduleFile || !files.has(target.testFile) || !files.has(target.moduleFile))return null;
    const steps=new Set();
    for(const step of group.steps){
      if(!step||typeof step.id!=='string'||!step.id||steps.has(step.id))return null;
      steps.add(step.id);
    }
    ids.add(group.id);groups.push(group);
  }
  return groups;
}

function completePages(pages, candidate, files){
  if(!Array.isArray(pages) || !pages.length || pages.at(-1)?.last!==true)return null;
  const repaired=new Set();
  for(const page of pages){
    if(!page || typeof page.path!=='string' || typeof page.last!=='boolean' ||
      page.candidateDigest!==candidate.digest || !files.has(page.path))return null;
    repaired.add(page.path);
  }
  return repaired;
}

function currentRead(read,path,digest){
  const value=read(path);
  if(!value || value.path!==path || value.digest!==digest || typeof value.content!=='string' || !value.content.isWellFormed())return false;
  const bytes=Buffer.from(value.content,'utf8');
  return bytes.toString('utf8')===value.content&&sha256(bytes)===digest?bytes:null;
}

// The cumulative, approved baseline is distinct from the previous repair.
// Check that its entire content is still the prefix and that the tail is
// exactly the stated range. Never split a test or include its old prefix.
function verifiedAppend(packet,policy,candidate,file,content){
  if(!packet||packet.baselineDigest!==policy.baselineDigest||packet.candidateDigest!==candidate.digest||
    !Array.isArray(packet.files))return null;
  const source=packet.files.find(f=>f.path===file.path);
  if(source?.kind!=='append'||source.truncated!==false||source.afterDigest!==file.sha256)return null;
  let offset;
  if(source.hunks){
    const [h]=source.hunks;
    if(source.hunks.length!==1||h?.before!==''||h.offset+h.length!==content.length)return null;
    offset=h.offset;
  }else{
    if(source.beforeChanged!==''||source.unchangedSuffixBytes!==0||
       source.unchangedPrefixBytes+source.afterBytes!==content.length)return null;
    offset=source.unchangedPrefixBytes;
  }
  const bytes=content.length-offset;
  if(!Number.isSafeInteger(offset)||offset<=0||bytes<=0||bytes>testAppendLimit||
    sha256(content.subarray(0,offset))!==source.beforeDigest)return null;
  const body=content.subarray(offset),text=body.toString('utf8');
  return Buffer.from(text).equals(body)?{offset,bytes,text}:null;
}

// Compute the choice while the host assembles a possible first input. Only
// the packet actually dispatched binds a plan. Inspect public case shape,
// never a future reviewer decision, the expected verdict or private step text.
export function planTestReplay({policy,candidate,packet,viewed}){
  if(policy.repairReview!=='previous-v7'||packet.repair?.status!=='truncated'||
     !Array.isArray(packet.repair.files)||!Array.isArray(policy.paths))return [];
  const files=candidateFiles(candidate,policy.paths);
  const groups=files&&registeredGroups(policy,files);
  if(!groups)return [];
  const plan=[];
  for(const path of policy.paths){
    const related=groups.filter(g=>g.target.testFile===path);
    if(!related.length||!packet.repair.files.some(f=>f.path===path&&f.complete===true&&!f.truncated))continue;
    if(!related.every(g=>packet.checks.some(c=>c.id===g.id&&c.status==='passed')))continue;
    const file=files.get(path),body=viewed.get(file.sha256);
    if(!Buffer.isBuffer(body)||sha256(body)!==file.sha256)continue;
    const append=verifiedAppend(packet,policy,candidate,file,body);
    if(!append)continue;
    if(related.some(g=>Array.isArray(g.target.parameters)&&
      hasExplicitCaseTable(append.text,g.target.parameters.length,g.steps.length)))
      plan.push({path,digest:file.sha256,offset:append.offset,bytes:append.bytes});
  }
  return plan;
}

export function reviewTestEvidence({policy,candidate,read,brief,pages,packet,plannedTests=[]}){
  if(!policy || !['previous-v5','previous-v6','previous-v7'].includes(policy.repairReview) || !Array.isArray(policy.paths) ||
    new Set(policy.paths).size!==policy.paths.length || typeof read!=='function')return [];
  const files=candidateFiles(candidate,policy.paths);
  if(!files)return [];
  const checks=completeBrief(brief,files,policy.paths),repaired=completePages(pages,candidate,files);
  const groups=registeredGroups(policy,files);
  if(!checks || !repaired || !groups)return [];

  const byTest=new Map();
  for(const group of groups){
    const list=byTest.get(group.target.testFile)??[];
    list.push(group);byTest.set(group.target.testFile,list);
  }
  const rows=[];
  for(const path of policy.paths){
    const related=byTest.get(path);
    if(!related || repaired.has(path))continue;
    const file=files.get(path);
    // completeBrief has already checked each module and test against the
    // candidate. Keep this file's registered checks together, including failures
    // in the eligibility decision. The reminder never grants read credit.
    if(related.some(group=>checks.get(group.id)!=='passed'))continue;
    const content=currentRead(read,path,file.sha256);
    if(!content)continue;
    const appended=policy.repairReview==='previous-v5'?null:verifiedAppend(packet,policy,candidate,file,content);
    if(policy.repairReview==='previous-v7'&&(!appended||!plannedTests.some(t=>
      t.path===path&&t.digest===file.sha256&&t.offset===appended.offset&&t.bytes===appended.bytes)))continue;
    rows.push({path,digest:file.sha256,checks:related.map(group=>({id:group.id,passedSteps:group.steps.length})),
      ...(appended?{appended}:{})});
  }
  return rows;
}
