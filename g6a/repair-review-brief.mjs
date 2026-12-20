// A bounded, deterministic presentation of already-authorized repair evidence.
// It never recovers old text from storage: old text comes only from the packet
// or its contiguous repair pages, while current text comes only from read().
import {sha256} from './tree-store-v2.mjs';

const byteLength=value=>Buffer.byteLength(JSON.stringify(value));
const utf8=Buffer.from;
const previewBytes=160;

function textPreview(text,size){
  const bytes=utf8(text);
  if(bytes.length<=size)return {text};
  let end=Math.min(size>>>1,bytes.length),start=Math.max(end,bytes.length-(size>>>1));
  while(end&&end<bytes.length&&(bytes[end]&0xc0)===0x80)end--;
  while(start<bytes.length&&(bytes[start]&0xc0)===0x80)start++;
  return {preview:{start:bytes.subarray(0,end).toString('utf8'),end:bytes.subarray(start).toString('utf8')}};
}

function prior(text,bytes,received,complete,size){
  const out={bytes,received,complete,...textPreview(text,size)};
  const trimmed=text.trim();
  if(complete&&trimmed.startsWith('/*')&&trimmed.indexOf('*/',2)===trimmed.length-2)
    out.comment={open:'/*',close:'*/',firstCloseAtEnd:true};
  return out;
}

function asRead(read,path,digest){
  const value=read(path);
  if(value===null||value===undefined)return undefined;
  if(value.path!==path||value.digest!==digest||typeof value.content!=='string')return false;
  const bytes=utf8(value.content);
  return sha256(bytes)===digest&&bytes.toString('utf8')===value.content?{text:value.content,bytes}:false;
}

// Compact diffs deliberately trim common bytes. A little already-read text on
// either side makes a change such as 220 -> 16 in "2200" intelligible.
function surroundings(body,start,end){
  let a=Math.max(0,start-128),b=Math.min(body.length,end+128);
  while(a<start&&(body[a]&0xc0)===0x80)a++;
  while(b>end&&b<body.length&&(body[b]&0xc0)===0x80)b--;
  const prefix=body.subarray(a,start).toString().split('\n').at(-1);
  const suffix=body.subarray(end,b).toString().split('\n')[0];
  return prefix||suffix?{around:{prefix,suffix}}:{};
}

function packetFiles(packet){
  if(!packet||typeof packet.candidateDigest!=='string'||!Array.isArray(packet.checks)||!Array.isArray(packet.files))return null;
  const approved=new Map(),files=new Map();
  for(const file of packet.files){
    if(!file||typeof file.path!=='string'||typeof file.afterDigest!=='string'||approved.has(file.path))return null;
    approved.set(file.path,file);
  }
  for(const file of packet.repair?.files??[]){
    const base=approved.get(file?.path);
    if(!base||base.afterDigest!==file.afterDigest||typeof file.beforeDigest!=='string'||files.has(file.path))return null;
    const hunks=file.hunks??(file.truncated||file.beforeChanged===undefined?[]:
      [{offset:file.unchangedPrefixBytes,length:file.afterBytes,before:file.beforeChanged}]);
    if(!Array.isArray(hunks)||hunks.some(h=>typeof h?.before!=='string'))return null;
    files.set(file.path,{path:file.path,beforeDigest:file.beforeDigest,afterDigest:file.afterDigest,kind:file.kind,
      incomplete:!!file.truncated,hunks:hunks.map(h=>({...h,received:bytes(h.before),beforeBytes:bytes(h.before)}))});
  }
  return {approved,files,comparison:packet.comparison,previousDigest:packet.repair?.previousDigest,candidateDigest:packet.candidateDigest};
}

const bytes=s=>Buffer.byteLength(s,'utf8');
function addPageFiles(state,pages){
  if(!Array.isArray(pages))return false;
  for(const page of pages){
    if(!page||!Array.isArray(page.parts)||typeof page.last!=='boolean'||typeof page.previousDigest!=='string')return false;
    state.previousDigest??=page.previousDigest;
    if(state.previousDigest!==page.previousDigest||state.candidateDigest!==page.candidateDigest)return false;
    const allowed=state.approved.get(page.path);
    if(!allowed||allowed.afterDigest!==page.afterDigest)return false;
    if(state.comparison&&JSON.stringify(state.comparison)!==JSON.stringify(page.comparison))return false;
    let file=state.files.get(page.path);
    if(!file){
      file={path:page.path,beforeDigest:page.beforeDigest,afterDigest:page.afterDigest,kind:page.kind,hunks:[],incomplete:true};
      state.files.set(page.path,file);
    }
    if(!file.incomplete||file.beforeDigest!==page.beforeDigest||file.kind!==page.kind)return false;
    for(const part of page.parts){
      if(!part||typeof part.before!=='string'||!part.before.isWellFormed()||
        ![part.index,part.beforeOffset,part.beforeBytes,part.offset,part.length].every(n=>Number.isSafeInteger(n)&&n>=0))return false;
      let h=file.hunks.at(-1);
      if(part.index===file.hunks.length){
        if(h&&h.received!==h.beforeBytes)return false;
        h={ref:part.ref,line:part.line,offset:part.offset,length:part.length,before:'',received:0,beforeBytes:part.beforeBytes};
        file.hunks.push(h);
      }else if(!h||part.index!==file.hunks.length-1||h.received===h.beforeBytes)return false;
      if(h.ref!==part.ref||h.offset!==part.offset||h.length!==part.length||h.line!==part.line||
        h.beforeBytes!==part.beforeBytes||h.received!==part.beforeOffset)return false;
      h.before+=part.before;h.received+=bytes(part.before);
      if(h.received>h.beforeBytes)return false;
    }
    if(page.last){
      if(file.hunks.some(h=>h.received!==h.beforeBytes))return false;
      file.incomplete=false;
    }
  }
  return true;
}

function makeChanges(state,read,size,augmentation){
  const changes=[];
  const positions=new Map([...state.approved.keys()].map((path,i)=>[path,i+1]));
  const ordered=augmentation?[...positions.keys()].map(path=>state.files.get(path)).filter(Boolean):state.files.values();
  for(const file of ordered){
    const fileIndex=positions.get(file.path);
    const base=state.approved.get(file.path);
    const current=asRead(read,file.path,file.afterDigest);
    if(current===false)return null;
    const body=current?.bytes,hunks=[],fragments=[];
    let at=0;
    for(const source of file.hunks){
      const {line,offset,length,before,beforeBytes,received}=source;
      if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length)||offset<at||length<0||
        (body&&offset+length>body.length)||received>beforeBytes)return null;
      const after=body?.subarray(offset,offset+length);
      if(after&&!utf8(after.toString()).equals(after))return null;
      if(body)fragments.push(body.subarray(at,offset),utf8(before));
      at=offset+length;
      const ref=(state.comparison?'R':'C')+fileIndex+'.'+(hunks.length+1);
      if(state.comparison&&source.ref!==ref)return null;
      const hunk={...(augmentation?{ref}:{}),line,offset,length,prior:prior(before,beforeBytes,received,received===beforeBytes,size),
        current:after?{...textPreview(after.toString(),size),bytes:length}:{unread:true},
        ...(body?surroundings(body,offset,at):{})};
      hunks.push(hunk);
      if(augmentation&&body&&hunk.prior.complete){
        addFacts(augmentation.facts,augmentation.keys,file.path,hunk,body,'before',before);
        addFacts(augmentation.facts,augmentation.keys,file.path,hunk,body,'after',after.toString());
      }
    }
    if(body&&!file.incomplete&&sha256(Buffer.concat([...fragments,body.subarray(at)]))!==file.beforeDigest)return null;
    const change={path:file.path,beforeDigest:file.beforeDigest,afterDigest:file.afterDigest,
      kind:file.kind,cumulativeKind:base.kind,hunks,...(file.incomplete?{incomplete:true}:{}),...(!body?{unread:true}:{})};
    if(base.truncated)change.cumulativeOmitted=true;
    if(body&&base.kind==='edit'&&base.hunks?.length){
      if(state.comparison&&base.hunks.some((h,i)=>h.ref!=='C'+fileIndex+'.'+(i+1)))return null;
      change.cumulative=base.hunks.map(h=>({...(state.comparison?{ref:h.ref}:{}),offset:h.offset,length:h.length,prior:textPreview(h.before,size),
        current:textPreview(body.subarray(h.offset,h.offset+h.length).toString(),size)}));
    }
    changes.push(change);
  }
  return changes;
}

function approvedFactChecks(checks,factChecks){
  if(factChecks===undefined)return undefined;
  if(!Array.isArray(factChecks)||!checks.every(c=>c&&typeof c.id==='string'))return null;
  const registered=new Set(checks.map(c=>c.id)),seen=new Set();
  for(const check of factChecks){
    if(!check||typeof check.id!=='string'||typeof check.description!=='string'||
      !registered.has(check.id)||seen.has(check.id))return null;
    seen.add(check.id);
  }
  return factChecks;
}

function factKeys(factChecks){
  const keys=new Set();
  for(const {description} of factChecks)
    for(const key of description.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g))keys.add(key[0]);
  return keys;
}

// Only a complete scalar assignment named by an approved criterion is a
// factual reference. Compact diffs can trim the key or a shared value suffix.
// Use the already-read, digest-checked neighbouring bytes for those edges,
// and keep only tokens intersecting this change. No surrounding prose is kept.
function addFacts(facts,keys,path,hunk,body,side,fragment){
  if(!fragment||!keys.size)return;
  const start=hunk.offset,end=start+hunk.length;
  const left=body.subarray(Math.max(0,start-256),start).toString();
  const right=body.subarray(end,end+256).toString();
  const combined=left+fragment+right;
  const assignment=/(?:^|[\s|,;])([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*([A-Za-z0-9_./:@+-]+)(?=$|[\s|,;])/g;
  let occurrence=0;
  for(const match of combined.matchAll(assignment)){
    const [,key,value]=match;
    const from=match.index+match[0].indexOf(key),to=match.index+match[0].length;
    if(!keys.has(key)||from>=left.length+fragment.length||to<=left.length)continue;
    if(!from&&start>256||to===combined.length&&body.length-end>256)continue;
    facts.push({ref:hunk.ref+':'+side+':'+(++occurrence),path,change:hunk.ref,side,key,value});
  }
}

function fileCoverage(state){
  return [...state.approved.keys()].map(path=>{
    const file=state.files.get(path),complete=!!file&&!file.incomplete;
    return {path,complete,changeCount:complete?file.hunks.length:null,
      deletions:complete?file.hunks.filter(h=>h.length===0&&h.beforeBytes>0).length:null};
  });
}

function bounded(checks,changes,limit,augmentation){
  const unread=changes.filter(x=>x.unread).length;
  const extras=augmentation?{files:augmentation.files,facts:augmentation.facts,
    ...(augmentation.comparison?{comparison:augmentation.comparison}:{})}:{};
  const full={checks,changes,...extras,truncated:!!unread,...(unread?{omitted:{unread}}:{})};
  if(byteLength(full)<=limit)return full;
  // Cumulative excerpts and adjacent context are optional. Keep the repair
  // hunks in preference to repeating material already present in the packet.
  const focused=changes.map(({cumulative,hunks,...file})=>({...file,hunks:hunks.map(({around,...h})=>h)}));
  if(byteLength({...full,changes:focused})<=limit)return {...full,changes:focused};
  const concise=makeConcise(focused);
  // An opted-in factual claim is all-or-nothing: a smaller budget cannot
  // omit facts, files, or a change while retaining an exhaustive-looking set.
  if(augmentation){
    const out={checks,changes:concise,...extras,truncated:true,omitted:{excerpts:concise.reduce((n,x)=>n+x.hunks.length,0),unread}};
    return byteLength(out)<=limit?out:null;
  }
  const visible=[];
  for(const change of concise){
    const trial={checks,changes:[...visible,change],truncated:true,omitted:{files:0,hunks:0,excerpts:0,unread}};
    if(byteLength(trial)>limit)break;
    visible.push(change);
  }
  const omittedChanges=concise.slice(visible.length);
  const out={checks,changes:visible,truncated:true,omitted:{files:omittedChanges.length,hunks:omittedChanges.reduce((n,x)=>n+x.hunks.length,0),excerpts:concise.reduce((n,x)=>n+x.hunks.length,0),unread}};
  return byteLength(out)<=limit?out:null;
}

function makeConcise(changes){
  return changes.map(change=>({...change,hunks:change.hunks.map(h=>({...('ref' in h?{ref:h.ref}:{}),line:h.line,offset:h.offset,length:h.length,
    prior:{bytes:h.prior.bytes,received:h.prior.received,complete:h.prior.complete,preview:true},current:h.current.unread?{unread:true}:{bytes:h.current.bytes,preview:true}}))}));
}

export function repairReviewBrief({packet,pages,read,limit,factChecks}){
  if(!Number.isSafeInteger(limit)||limit<2||typeof read!=='function')return null;
  const state=packetFiles(packet);
  if(!state||!addPageFiles(state,pages))return null;
  const approvedFacts=approvedFactChecks(packet?.checks,factChecks);
  if(approvedFacts===null)return null;
  const augmentation=approvedFacts===undefined?undefined:{keys:factKeys(approvedFacts),facts:[],files:fileCoverage(state),comparison:state.comparison};
  const changes=makeChanges(state,read,previewBytes,augmentation);
  if(!changes)return null;
  return bounded(packet.checks,changes,limit,augmentation);
}
