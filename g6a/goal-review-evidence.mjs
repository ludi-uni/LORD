// The reviewer already has read access to the candidate. Show only the changed
// region of approved files and an allowlist of results, never the runner proof.
import {verifyManifest} from './tree-store-v2.mjs';
import {inspectionById} from './inspection-checks.mjs';

const limit=48*1024;
const continuation=byte=>(byte&0xc0)===0x80;
function changedRegion(before,after){
  const {start,end}=commonBounds(before,after);
  const slice=bytes=>bytes.subarray(start,bytes.length-end);
  const left=slice(before),right=slice(after);
  const region={kind:start===before.length?'append':'edit',unchangedPrefixBytes:start,
    unchangedSuffixBytes:end,beforeBytes:left.length,afterBytes:right.length};
  // Never display a partial change as a complete diff. Keep the byte ranges
  // and fingerprints even if the text cannot fit in the reviewer's context.
  if(left.length+right.length>limit)return {...region,truncated:true};
  return {...region,beforeChanged:left.toString('utf8'),afterChanged:right.toString('utf8'),truncated:false};
}

function commonBounds(before,after){
  let start=0,end=0;
  while(start<before.length&&start<after.length&&before[start]===after[start])start++;
  while(start&&[before[start],after[start]].some(continuation))start--;
  while(end<before.length-start&&end<after.length-start&&
    before[before.length-1-end]===after[after.length-1-end])end++;
  while(end&&continuation(before[before.length-end]))end--;
  return {start,end};
}

function lineIndex(bytes){
  const lines=[];
  let start=0;
  for(let end=0;end<bytes.length;end++)if(bytes[end]===10){
    lines.push({start,end:end+1,key:bytes.subarray(start,end+1).toString('base64')});
    start=end+1;
  }
  if(start<bytes.length)lines.push({start,end:bytes.length,key:bytes.subarray(start).toString('base64')});
  return lines;
}

function uniquePositions(lines){
  const found=new Map();
  for(let index=0;index<lines.length;index++){
    const prior=found.get(lines[index].key);
    found.set(lines[index].key,prior?{count:prior.count+1,index:prior.index}:{count:1,index});
  }
  return found;
}

function monotonicAnchors(before,after){
  // A longest increasing subsequence of shared, unique lines gives ordered
  // byte boundaries without a quadratic table for large files.
  const left=lineIndex(before),right=lineIndex(after),leftPositions=uniquePositions(left),rightPositions=uniquePositions(right);
  const pairs=[];
  for(let index=0;index<left.length;index++){
    const match=rightPositions.get(left[index].key);
    if(leftPositions.get(left[index].key)?.count===1&&match?.count===1)pairs.push({left:index,right:match.index});
  }
  const tails=[],previous=Array(pairs.length);
  for(let index=0;index<pairs.length;index++){
    let low=0,high=tails.length;
    while(low<high){
      const middle=(low+high)>>>1;
      if(pairs[tails[middle]].right<pairs[index].right)low=middle+1;else high=middle;
    }
    previous[index]=low?tails[low-1]:-1;
    tails[low]=index;
  }
  const selected=[];
  for(let index=tails.at(-1)??-1;index>=0;index=previous[index])selected.push(pairs[index]);
  selected.reverse();
  return selected.map(({left:beforeIndex,right:afterIndex})=>({before:left[beforeIndex],after:right[afterIndex]}));
}

function compactRegion(before,after){
  if(after.subarray(0,before.length).equals(before)){
    return {kind:'append',hunks:[{offset:before.length,length:after.length-before.length,before:''}],truncated:false};
  }
  const anchors=monotonicAnchors(before,after);
  const hunks=[];
  let beforeStart=0,afterStart=0;
  for(const anchor of [...anchors,{before:{start:before.length},after:{start:after.length}}]){
    const beforePart=before.subarray(beforeStart,anchor.before.start);
    const afterPart=after.subarray(afterStart,anchor.after.start);
    const {start,end}=commonBounds(beforePart,afterPart);
    const beforeChanged=beforePart.subarray(start,beforePart.length-end);
    const afterChanged=afterPart.subarray(start,afterPart.length-end);
    if(beforeChanged.length||afterChanged.length)
      hunks.push({offset:afterStart+start,length:afterChanged.length,before:beforeChanged.toString('utf8')});
    beforeStart=anchor.before.end;
    afterStart=anchor.after.end;
  }
  return {kind:'edit',hunks,truncated:false};
}

export function reviewEvidence({baseline,candidate,store,policy,record,compact=false}){
  const base=verifyManifest(baseline,store.limits),next=verifyManifest(candidate,store.limits);
  if(base.digest!==policy.baselineDigest||record.baselineDigest!==base.digest||
    record.candidateDigest!==next.digest||record.planDigest!==policy.planDigest||
    base.files.length!==policy.paths.length||base.files.length!==next.files.length||
    base.files.some((file,i)=>file.path!==next.files[i].path||file.path!==policy.paths[i]))
    throw Error('review evidence scope');
  const checks=policy.checks.map(({id})=>{
    const row=record.rows.find(row=>row.id===id);
    const status=row?.pass===true?'passed':row?.category==='implementation'?'failed':'unconfirmed';
    const failedChecks=status==='failed'?inspectionById(id)?.failures(row.failedChecks)??[]:[];
    return {id,status,...(failedChecks.length?{failedChecks}:{})};
  });
  const files=base.files.map((before,i)=>{
    const after=next.files[i];
    const info={path:before.path,beforeDigest:before.sha256,afterDigest:after.sha256};
    if(before.sha256===after.sha256)return {...info,kind:'unchanged'};
    return {...info,...(compact?compactRegion(store.get(before),store.get(after)):changedRegion(store.get(before),store.get(after)))};
  });
  const out={baselineDigest:base.digest,candidateDigest:next.digest,checks,files};
  // Drop the largest changes first so small tests remain visible.
  const size=file=>compact?Buffer.byteLength(JSON.stringify(file.hunks)):file.beforeBytes+file.afterBytes;
  const bySize=files.filter(f=>f.truncated===false).sort((a,b)=>size(b)-size(a));
  while(Buffer.byteLength(JSON.stringify(out))>limit){
    const file=bySize.shift();
    if(!file)throw Error('review evidence limit');
    if(compact)delete file.hunks;
    else{
      delete file.beforeChanged;
      delete file.afterChanged;
    }
    file.truncated=true;
  }
  return out;
}
