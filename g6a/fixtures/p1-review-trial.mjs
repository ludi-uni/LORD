import {canonicalDigest} from '../runner-profile.mjs';
import {isDigest,safePath} from '../tree-store-v2.mjs';

const issueCode=/^[a-z][a-z0-9-]{0,63}$/;
function validPath(path){
  try{return safePath(path)===path;}catch{return false;}
}
function freeze(value){
  const copy=structuredClone(value);
  const visit=item=>{
    if(item&&typeof item==='object'&&!Object.isFrozen(item)){
      for(const child of Object.values(item))visit(child);
      Object.freeze(item);
    }
    return item;
  };
  return visit(copy);
}
const compact=finding=>({candidateDigest:finding.candidateDigest,criterionId:finding.criterionId,
  evidenceDigest:finding.evidenceDigest,path:finding.path,code:finding.code,kind:finding.kind});

function intact(record){
  if(!record||!isDigest(record.digest)||!isDigest(record.candidateDigest)||!isDigest(record.evidenceDigest)||
    !Array.isArray(record.rows)||!record.rows.length||!Array.isArray(record.changes))return false;
  const {digest,...body}=record;
  if(digest!==canonicalDigest(body))return false;
  return new Set(record.rows.map(row=>row?.id)).size===record.rows.length&&record.rows.every(row=>
    typeof row?.id==='string'&&/^[a-z][a-z0-9_-]{0,39}$/i.test(row.id)&&isDigest(row.evidenceDigest)&&typeof row.pass==='boolean')&&
    new Set(record.changes.map(change=>change?.path)).size===record.changes.length&&record.changes.every(change=>
      validPath(change?.path)&&isDigest(change.before)&&isDigest(change.after));
}

function assess(finding,record){
  if(!finding||typeof finding!=='object')return {owner:'レビュー項目の形式を確認してください。'};
  if(finding.candidateDigest!==record.candidateDigest)return {owner:'別の候補に対する指摘です。候補を確認してください。'};
  const row=record.rows.find(item=>item.id===finding.criterionId);
  if(!row)return {owner:'条件IDを照合できません。条件を確認してください。'};
  if(finding.evidenceDigest!==row.evidenceDigest)return {owner:'条件の証拠を照合できません。証拠を確認してください。'};
  if(!validPath(finding.path)||typeof finding.code!=='string'||!issueCode.test(finding.code))return {owner:'変更箇所と問題コードを確認してください。'};
  if(!['mandatory','out-of-scope','conflict'].includes(finding.kind))return {owner:'指摘の扱いを確認してください。'};
  if(!record.changes.some(change=>change.path===finding.path))return {outOfScope:compact(finding)};
  return {finding:compact(finding)};
}

export async function runReviewTrial({mode,record,reviewers={},trusted=false}={}){
  if(mode!=='advanced')return {state:'not-applicable',authorizeDelivery:false};
  if(trusted!==true||!intact(record))return {state:'rejected',authorizeDelivery:false};
  const snapshot=freeze({candidateDigest:record.candidateDigest,evidenceDigest:record.evidenceDigest,
    rows:record.rows.map(({id,pass,evidenceDigest})=>({id,pass,evidenceDigest})),
    changes:record.changes.map(({path,before,after})=>({path,before,after})),digest:record.digest});
  const lanes=['requirements','quality'];
  const settled=await Promise.allSettled(lanes.map(async lane=>reviewers[lane](snapshot)));
  const pending=[],ownerDecisions=[],outOfScope=[],valid=[];
  settled.forEach((result,index)=>{
    const lane=lanes[index];
    if(result.status!=='fulfilled'||!Array.isArray(result.value)){pending.push(lane);return;}
    for(const item of result.value){
      const result=assess(item,snapshot);
      if(result.owner)ownerDecisions.push({lane,reason:result.owner});
      else if(result.outOfScope)outOfScope.push({...result.outOfScope,lane});
      else valid.push({...result.finding,lane});
    }
  });
  const byTarget=new Map(),duplicates=[],mandatory=[],conflicts=[];
  for(const item of valid){
    const key=JSON.stringify([item.criterionId,item.evidenceDigest,item.path,item.code]);
    if(!byTarget.has(key))byTarget.set(key,new Map());
    const opinions=byTarget.get(key);
    if(opinions.has(item.kind))duplicates.push({...item,of:opinions.get(item.kind).lane});
    else opinions.set(item.kind,item);
  }
  for(const opinions of byTarget.values()){
    if(opinions.size>1||opinions.has('conflict')){
      const conflict=[...opinions.values()];
      conflicts.push(conflict);
      ownerDecisions.push({reason:'指摘の扱いを決める必要があります。',conflict});
    }else if(opinions.has('mandatory'))mandatory.push(opinions.get('mandatory'));
    else outOfScope.push(opinions.get('out-of-scope'));
  }
  return {state:pending.length||ownerDecisions.length?'pending':'reviewed',
    authorizeDelivery:false,pending,mandatory,duplicates,outOfScope,conflicts,ownerDecisions};
}
