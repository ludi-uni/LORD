// Ordinary GOAL review. Only version pins and receipts are durable. Neither
// opening a snapshot nor receiving it creates a reviewer read observation.
import {createHash} from 'node:crypto';
import {compactRepairRegion} from './goal-review-evidence.mjs';
import {TrustedProjectFileError,trustedRelativeParts} from './trusted-project-files.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const limit=48*1024;
export class NormalReviewError extends TrustedProjectFileError {}
const fail=message=>{throw new NormalReviewError(message);};
const tooLarge=()=>fail('レビュー資料が48 KiBを超えます。対象を分けてください。');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function approvedPaths(paths){
  if(!Array.isArray(paths)||paths.length<1||paths.length>32)fail('レビュー対象の既存ファイルを1～32件指定してください。');
  const selected=new Set();
  for(const path of paths){
    if(path!==trustedRelativeParts(path).join('/')||selected.has(path))fail('重複のない相対パスを / 区切りで指定してください。');
    selected.add(path);
  }
  return [...selected];
}

function checkedRead(files,path){
  const row=files.read(path);
  if(row.path!==path||typeof row.content!=='string'||hash(row.content)!==row.digest)
    fail('レビュー対象の原文を照合できません。');
  return {path,digest:row.digest,bytes:Buffer.byteLength(row.content),content:row.content};
}

function inventory(files,path){
  const entries=[];
  let cursor=0,digest,size=0;
  for(;;){
    const page=files.list(path,{cursor,limit:100,withInventory:true});
    digest??=page.inventoryDigest;
    if(page.path!==path||!digest||page.inventoryDigest!==digest)fail('読取中にフォルダ一覧が変わりました。');
    for(const {name,kind} of page.entries){
      entries.push({name,kind});
      size+=Buffer.byteLength(JSON.stringify({name,kind}));
      if(size>limit)tooLarge();
    }
    if(page.next===null)break;
    if(page.next!==entries.length||page.next<=cursor)fail('フォルダ一覧の続きが確認できません。');
    cursor=page.next;
  }
  const full=entries.map(({name,kind})=>({name,path:[path,name].filter(Boolean).join('/'),kind}));
  if(hash(JSON.stringify(full))!==digest)fail('フォルダ一覧を照合できません。');
  return {path,count:entries.length,entries,digest};
}

function capture(files,paths,bodyPageKiB){
  if(bodyPageKiB!==undefined&&![24,48].includes(bodyPageKiB))fail('本文ページの大きさを確認してください。');
  const limit=bodyPageKiB?512*1024:48*1024;
  const directories=new Map(),selected=[],original=new Map();
  let size=0;
  for(const path of approvedPaths(paths)){
    // Resolve every component from the trusted listing. A different spelling
    // or Windows short name cannot select a second alias for the same file.
    let parent='';
    for(const name of path.split('/')){
      if(!directories.has(parent)){
        const row=inventory(files,parent);
        size+=Buffer.byteLength(JSON.stringify(row));
        if(size>limit)tooLarge();
        directories.set(parent,row);
      }
      const child=parent?parent+'/'+name:name;
      if(!directories.get(parent).entries.some(e=>e.name===name&&e.kind===(child===path?'file':'folder')))
        fail('レビュー対象がフォルダ一覧にありません。名前と種類を確認してください。');
      parent=child;
    }
    const {content,...row}=checkedRead(files,path);
    size+=2*row.bytes;
    if(size>limit)tooLarge();
    selected.push(row);
    original.set(path,content);
  }
  const pin={version:1,paths:[...paths],files:selected,directories:[...directories.values()]};
  if(bodyPageKiB)pin.bodyPageKiB=bodyPageKiB;
  return {pin:{...pin,digest:hash(JSON.stringify(pin))},original};
}

function packetFor(pin,original,current,iteration){
  const files=pin.files.map(({path,digest})=>{
    const before=original.get(path),after=current.get(path),bytes=Buffer.from(after);
    const diff=before===after?{kind:'unchanged',hunks:[],truncated:false}:compactRepairRegion(Buffer.from(before),bytes);
    for(const hunk of diff.hunks)hunk.after=bytes.subarray(hunk.offset,hunk.offset+hunk.length).toString('utf8');
    return {path,originalDigest:digest,currentDigest:hash(bytes),original:before,current:after,diff};
  });
  // Both complete listings have been compared. Transmit identical names only once.
  const listings=pin.directories.map(({path,digest,entries})=>({path,identical:true,digest,entries}));
  const packet={version:1,iteration,scope:{paths:pin.paths,complete:true},files,listings};
  const text=JSON.stringify(packet);
  if(pin.bodyPageKiB){
    if(Buffer.byteLength(text)>512*1024)fail('分割対象の比較資料が512 KiBを超えます。');
    packet.files=files.map(({original,current,...meta})=>meta);
    if(Buffer.byteLength(JSON.stringify(packet))>limit)tooLarge();
  }else if(Buffer.byteLength(text)>limit)tooLarge();
  const receipt={version:1,iteration,baselineDigest:pin.digest,payloadDigest:hash(text),
    files:files.map(file=>({path:file.path,before:file.originalDigest,after:file.currentDigest})),
    directories:listings.map(({path,digest})=>({path,digest}))};
  return {packet,receipt,...(pin.bodyPageKiB?{documents:files}:{})};
}

export function pinNormalReview(files,paths,bodyPageKiB){
  const {pin,original}=capture(files,paths,bodyPageKiB);
  packetFor(pin,original,original,1);
  return pin;
}

export function openNormalReview(files,pin){
  const {pin:baseline,original}=capture(files,pin?.paths,pin?.bodyPageKiB);
  if(!same(baseline,pin))fail('指定されたファイルまたは一覧が変更されています。承認内容を作り直してください。');
  const expected=new Map(baseline.files.map(row=>[row.path,row.digest]));
  function read(source,path){
    if(!expected.has(path))fail('承認されたファイルのみ読み取れます。');
    const row=checkedRead(source,path);
    if(row.digest!==expected.get(path))fail('承認後に対象が変更されています。');
    return row;
  }
  function confirm(source){
    for(const prior of baseline.directories){
      if(!same(inventory(source,prior.path),prior))fail('承認後にフォルダ一覧が変更されています。');
    }
    for(const path of baseline.paths)read(source,path);
    return true;
  }
  function contents(source){
    return new Map(baseline.paths.map(path=>[path,read(source,path).content]));
  }
  const restrict=source=>Object.freeze({
    list(path='',options={}){
      const prior=baseline.directories.find(row=>row.path===path);
      if(!prior)fail('承認されたフォルダのみ一覧できます。');
      const page=source.list(path,{...options,withInventory:true});
      if(page.inventoryDigest!==prior.digest)fail('承認後にフォルダ一覧が変更されています。');
      return page;
    },
    read(path){
      const row=read(source,path);
      return {path:row.path,content:row.content,digest:row.digest};
    },
    applyChange(change){
      const {path,before,content}=change??{};
      if(!expected.has(path)||typeof content!=='string'||before!==expected.get(path))
        fail('承認された既存ファイルのみ更新できます。');
      if(Buffer.byteLength(content)>(baseline.bodyPageKiB?262144:limit))tooLarge();
      confirm(source);
      packetFor(baseline,original,contents(source).set(path,content),1);
      const result=source.applyChange({path,content,before});
      // An error after the write cannot safely be classified as a refusal.
      if(result.path!==path||result.created!==false||result.digest!==hash(content))
        throw new NormalReviewError('更新結果を照合できません。',{mutationUncertain:true});
      expected.set(path,result.digest);
      return result;
    }
  });
  function review(source,iteration){
    if(!Number.isSafeInteger(iteration)||iteration<1)fail('レビュー回数を確認してください。');
    confirm(source);
    return packetFor(baseline,original,contents(source),iteration);
  }
  return Object.freeze({confirm,restrict,review,originals:()=>new Map(original)});
}

export function normalReviewObserved(receipt,observations,operations){
  return receipt.files.every(({path,after})=>observations.observedReads.some(r=>r.path===path&&r.digest===after))&&
    receipt.directories.every(({path,digest})=>observations.observedLists.some(r=>r.path===path)&&
      operations.findLast(op=>op.action==='list'&&op.path===path)?.inventoryDigest===digest);
}
