// The policy is an exhaustive restriction on a repair, never a write grant.
// Compare the stored versions, not the prompt's possibly truncated diff.
import {sha256,verifyManifest} from './tree-store-v2.mjs';
import {appendedTitleRanges} from './review-test-titles.mjs';
import {inspectBlocks} from './repair-blocks.mjs';

const unknown={status:'unknown'};
const violation=line=>({status:'violation',line});
function read(store,file){
  const bytes=store.get(file);
  if(!Buffer.isBuffer(bytes)||bytes.length!==file.size||sha256(bytes)!==file.sha256)return null;
  const text=bytes.toString('utf8');
  return Buffer.from(text).equals(bytes)?text:null;
}

function firstDifference(before,after){
  if(before===after)return null;
  let at=0,line=1;
  while(at<before.length&&before[at]===after[at]){if(before[at]==='\n')line++;at++;}
  return violation(line);
}

function inspectTitles(base,before,after,count){
  if(base===null||!before.startsWith(base))return unknown;
  if(!after.startsWith(base))return firstDifference(before,after);
  const a=appendedTitleRanges(before,base.length),b=appendedTitleRanges(after,base.length);
  if(!a||!b||a.length!==count||b.length!==count)return unknown;
  // Construct exactly the prior file with only the permitted names replaced.
  // Everything else (including quotes elsewhere, whitespace and EOLs) is exact.
  let at=0;
  const parts=[];
  for(const [i,range] of a.entries()){
    parts.push(before.slice(at,range.start),after.slice(b[i].start,b[i].end));
    at=range.end;
  }
  return firstDifference(parts.join('')+before.slice(at),after);
}

function leadingComment(text,firstLine){
  if(!text.startsWith(firstLine+'\n')&&!text.startsWith(firstLine+'\r\n'))return '';
  const end=text.indexOf('*/',2);
  if(end<0)return null;
  const tail=text.slice(end+2);
  if(!tail)return text;
  const eol=tail.startsWith('\r\n')?2:tail.startsWith('\n')?1:0;
  return eol?text.slice(0,end+2+eol):null;
}

function inspectLines(before,after,lines,comment,blocks){
  let offset=0;
  if(comment){
    const head=leadingComment(before,comment.firstLine);
    if(head===null)return unknown;
    if(head){
      before=before.slice(head.length);
      // An identical second comment may still be present after one deletion.
      // Moves conserve lines; only the explicitly inserted rows change the count.
      const added=blocks.flatMap(b=>b.parts).reduce((n,p)=>n+(p.insertLines??0),0);
      if(after.startsWith(head)&&after.split('\n').length!==before.split('\n').length+added){
        after=after.slice(head.length);offset=head.split('\n').length-1;
      }
    }
  }
  if(blocks.length)return inspectBlocks(before,after,lines,blocks,offset);
  if(before===after)return null;
  if(!lines.length)return violation(firstDifference(before,after).line+offset);
  const old=before.split('\n'),next=after.split('\n'),counts=new Map(lines.map(s=>[s,0]));
  const body=(values,i)=>i+1<values.length&&values[i].endsWith('\r')?values[i].slice(0,-1):values[i];
  for(let i=0;i<old.length;i++){
    const key=body(old,i);
    if(counts.has(key))counts.set(key,counts.get(key)+1);
  }
  let ambiguous=false;
  for(let i=0;i<Math.max(old.length,next.length);i++){
    if(old[i]===next[i])continue;
    const line=i+offset+1;
    if(i>=old.length||i>=next.length)return violation(line);
    const from=body(old,i),to=body(next,i);
    if(!counts.has(from)||!to.trim()||/[\r\0\u2028\u2029]/.test(to)||
      old[i].slice(from.length)!==next[i].slice(to.length))return violation(line);
    if(counts.get(from)!==1)ambiguous=true;
  }
  return ambiguous?unknown:null;
}

export function checkRepairScope({policy,store,baseline,scopeOrigin,candidate}){
  const {scopeId:id,wholeLines,repairScope}=policy.findingChecks;
  const original=verifyManifest(scopeOrigin,store.limits);
  const base=verifyManifest(baseline,store.limits),now=verifyManifest(candidate,store.limits);
  const identity={id,originDigest:original.digest};
  if(base.digest!==policy.baselineDigest||[original,base,now].some(t=>t.files.length!==policy.paths.length||
    t.files.some((f,i)=>f.path!==policy.paths[i]||f.mode!=='100644')))throw Error('repair scope');
  let uncertain;
  for(const [i,file] of original.files.entries()){
    const path=file.path,current=now.files[i];
    const blocks=repairScope.blockEdits?.filter(t=>t.path===path)??[];
    if(file.sha256===current.sha256&&!blocks.length)continue;
    const before=read(store,file),after=read(store,current);
    const titles=repairScope.appendedTestTitles.find(t=>t.path===path);
    const result=before===null||after===null?unknown:titles?
      inspectTitles(read(store,base.files[i]),before,after,titles.count):
      inspectLines(before,after,wholeLines.filter(t=>t.path===path).map(t=>t.before),
        repairScope.removeLeadingComments.find(t=>t.path===path),blocks);
    if(result?.status==='violation')return {...identity,path,...result};
    if(result)uncertain??={...identity,path,...result};
  }
  return uncertain??{...identity,status:'clear'};
}

export function scopeCause(check){
  return check.status==='violation'?
    '修正の許可範囲外です。'+check.path+' の'+check.line+'行目付近を修正前の状態に戻してください。':
    '承認された範囲に修正が収まるか確認できないため、納品を保留しました。';
}
