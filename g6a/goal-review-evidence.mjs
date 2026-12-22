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

export function compactRepairRegion(before,after){
  const region=compactRegion(before,after);
  let offset=0,line=1;
  for(const hunk of region.hunks){
    while(offset<hunk.offset){if(after[offset++]===10)line++;}
    hunk.line=line;
  }
  return region;
}

function repairPage(info,parts,last=false){
  return {previousDigest:info.previousDigest,candidateDigest:info.candidateDigest,path:info.path,
    ...(info.comparison?{comparison:info.comparison}:{}),
    beforeDigest:info.beforeDigest,afterDigest:info.afterDigest,kind:info.kind,parts,last};
}

// File numbering is over the approved manifest, not the subset on this
// page. The same repair reference survives a change of presentation.
export function repairComparison(record,scopeCheck,previousDigest){
  return {scheme:'split-v1',baselineDigest:record.baselineDigest,scopeId:scopeCheck.id,
    scopeIteration:1,scopeOriginDigest:scopeCheck.originDigest,scopeStatus:scopeCheck.status,
    previousDigest,previousIteration:record.iteration-1,iteration:record.iteration};
}

function repairScope(previousCandidate,candidate,store,paths){
  const previous=verifyManifest(previousCandidate,store.limits),next=verifyManifest(candidate,store.limits);
  if(previous.files.length!==next.files.length||previous.files.some((file,i)=>file.path!==next.files[i].path||file.mode!==next.files[i].mode))
    throw Error('repair review scope');
  if(!Array.isArray(paths))throw Error('repair review scope');
  const approved=new Map(previous.files.map((file,index)=>[file.path,index]));
  let prior=-1;
  for(const path of paths){
    const index=approved.get(path);
    if(!Number.isInteger(index)||index<=prior)throw Error('repair review scope');
    prior=index;
  }
  return {previous,next,indices:paths.map(path=>approved.get(path))};
}

function partFor(hunk,index,before,beforeOffset,beforeBytes){
  return {index,...(hunk.ref?{ref:hunk.ref}:{}),line:hunk.line,offset:hunk.offset,length:hunk.length,beforeOffset,beforeBytes,before};
}

function utf8Prefix(bytes,size){
  let end=Math.min(size,bytes.length);
  while(end&&end<bytes.length&&continuation(bytes[end]))end--;
  return end;
}

// This is deliberately a separate, pure generator: the legacy packet has a
// cumulative size policy, while repair consumers may ask again for only their
// missing files and must be able to reconstruct every requested old version.
export function* repairReviewPages({previousCandidate,candidate,store,paths,maxBytes=limit,comparison}){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<=0||maxBytes>limit)throw Error('repair review limit');
  const {previous,next,indices}=repairScope(previousCandidate,candidate,store,paths);
  for(let selected=0;selected<paths.length;selected++){
    const path=paths[selected],index=indices[selected],before=previous.files[index],after=next.files[index];
    const info={previousDigest:previous.digest,candidateDigest:next.digest,path,beforeDigest:before.sha256,afterDigest:after.sha256,
      ...(comparison?{comparison}:{}),
      kind:before.sha256===after.sha256?'unchanged':undefined};
    if(info.kind==='unchanged'){
      const page=repairPage(info,[],true);
      if(Buffer.byteLength(JSON.stringify(page))>maxBytes)throw Error('repair review limit');
      yield page;
      continue;
    }
    const region=compactRepairRegion(store.get(before),store.get(after));
    if(comparison)numberHunks(region,index,'R');
    info.kind=region.kind;
    const capacity=maxBytes-Buffer.byteLength(JSON.stringify(repairPage(info,[])));
    let parts=[],room=capacity;
    for(const [index,hunk] of region.hunks.entries()){
      const bytes=Buffer.from(hunk.before);
      let start=0;
      do{
        // Account for JSON escaping and commas, without serializing a growing
        // page for every small hunk. Split only on a UTF-8 boundary.
        const available=room-(parts.length?1:0);
        const partForSize=n=>partFor(hunk,index,bytes.subarray(start,start+n).toString('utf8'),start,bytes.length);
        const fits=part=>Buffer.byteLength(JSON.stringify(part))<=available;
        const remaining=bytes.length-start;
        let take=remaining;
        if(take>available||!fits(partForSize(take))){
          let low=1,high=Math.min(remaining,available);
          take=0;
          while(low<=high){
            const mid=(low+high)>>>1;
            const size=utf8Prefix(bytes.subarray(start),mid);
            if(!size||fits(partForSize(size))){take=Math.max(take,size);low=mid+1;}
            else high=mid-1;
          }
          if(!take){
            if(!parts.length)throw Error('repair review limit');
            yield repairPage(info,parts);
            parts=[];room=capacity;
            continue;
          }
        }
        const part=partForSize(take);
        parts.push(part);
        room=available-Buffer.byteLength(JSON.stringify(part));
        start+=take;
        if(start===bytes.length)break;
        yield repairPage(info,parts);
        parts=[];room=capacity;
      }while(true);
    }
    if(parts.length)yield repairPage(info,parts,true);
  }
}

function numberHunks(region,index,prefix){
  for(const [i,h] of region.hunks.entries())h.ref=prefix+(index+1)+'.'+(i+1);
}

function fileEvidence(base,next,store,compact,repair=false,split=false){
  const region=compact?(repair?compactRepairRegion:compactRegion):changedRegion;
  return base.files.map((before,i)=>{
    const after=next.files[i];
    const info={path:before.path,beforeDigest:before.sha256,afterDigest:after.sha256};
    if(before.sha256===after.sha256)return {...info,kind:'unchanged'};
    const diff=region(store.get(before),store.get(after));
    if(split)numberHunks(diff,i,repair?'R':'C');
    return {...info,...diff};
  });
}

// Drop the largest changes first. Once the cumulative packet fits, the
// optional repair may spend only the remaining space, down to zero bytes.
function trimFiles(out,files,compact){
  const size=file=>compact?Buffer.byteLength(JSON.stringify(file.hunks)):file.beforeBytes+file.afterBytes;
  const bySize=files.filter(f=>f.truncated===false).sort((a,b)=>size(b)-size(a));
  while(bySize.length&&Buffer.byteLength(JSON.stringify(out))>limit){
    const file=bySize.shift();
    if(compact)delete file.hunks;
    else{
      delete file.beforeChanged;
      delete file.afterChanged;
    }
    file.truncated=true;
    if(Object.hasOwn(file,'complete'))file.complete=false;
  }
}

function addRepair(out,previous,next,store,record,compact,explicit){
  const files=fileEvidence(previous,next,store,compact,true,!!out.comparison);
  // Mark only whole, presented repair diffs. trimFiles revokes this when a body is removed.
  if(explicit)for(const file of files)file.complete=!file.truncated;
  const repair={previousIteration:record.iteration-1,previousDigest:previous.digest,status:'complete',files};
  out.repair=repair;
  trimFiles(out,files,compact);
  if(files.some(f=>f.truncated))repair.status='truncated';
  if(Buffer.byteLength(JSON.stringify(out))>limit){
    delete repair.files;
    repair.status='truncated';
  }
  if(Buffer.byteLength(JSON.stringify(out))>limit)delete out.repair;
}

export function reviewEvidence({baseline,candidate,store,policy,record,compact=false,previousCandidate,comparison}){
  const base=verifyManifest(baseline,store.limits),next=verifyManifest(candidate,store.limits);
  if(base.digest!==policy.baselineDigest||record.baselineDigest!==base.digest||
    record.candidateDigest!==next.digest||record.planDigest!==policy.planDigest||
    base.files.length!==policy.paths.length||base.files.length!==next.files.length||
    base.files.some((file,i)=>file.path!==next.files[i].path||file.path!==policy.paths[i]))
    throw Error('review evidence scope');
  const checks=policy.checks.map(({id})=>{
    const row=record.rows.find(row=>row.id===id);
    const status=row?.pass===true?'passed':row?.category==='implementation'?'failed':'unconfirmed';
    const failedChecks=status==='failed'?inspectionById(id,policy.qualityGroups,policy.functionChecks)?.failures(row.failedChecks)??[]:[];
    const group=policy.findingChecks&&status==='passed'&&policy.qualityGroups?.find(g=>g.id===id);
    return {id,status,...(group?{passedSteps:group.steps.length}:{}),...(failedChecks.length?{failedChecks}:{})};
  });
  const split=previousCandidate!==undefined&&policy.findingChecks?.referenceMode==='split-v1';
  if(split&&(!comparison||comparison.scheme!=='split-v1'||comparison.previousDigest!==previousCandidate.digest||
    comparison.scopeId!==policy.findingChecks.scopeId||comparison.baselineDigest!==base.digest||
    comparison.iteration!==record.iteration))throw Error('repair comparison');
  // Never relabel a single aggregate span as the first granular repair hunk.
  const granular=compact||split;
  const files=fileEvidence(base,next,store,granular,false,split);
  const out={baselineDigest:base.digest,candidateDigest:next.digest,checks,
    ...(split?{comparison:{...comparison},presentation:compact?'compact':'normal'}:{}),files};
  trimFiles(out,files,granular);
  if(Buffer.byteLength(JSON.stringify(out))>limit)throw Error('review evidence limit');
  if(previousCandidate!==undefined){
    const previous=verifyManifest(previousCandidate,store.limits);
    if(!Number.isSafeInteger(record.iteration)||record.iteration<2||previous.files.length!==base.files.length||
      previous.files.some((f,i)=>f.path!==base.files[i].path||f.mode!==base.files[i].mode||f.mode!==next.files[i].mode))
      throw Error('review evidence scope');
    addRepair(out,previous,next,store,record,granular,['previous-v3','previous-v4','previous-v5','previous-v6','previous-v7'].includes(policy.repairReview));
  }
  return out;
}
