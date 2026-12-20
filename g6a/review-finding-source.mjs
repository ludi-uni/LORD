import {sha256} from './tree-store-v2.mjs';
import {testTitleChange} from './review-test-titles.mjs';

const utf8=value=>Buffer.from(value,'utf8');
const validText=value=>typeof value==='string'&&value.isWellFormed()&&utf8(value).toString('utf8')===value;
const boundary=(bytes,at)=>at===0||at===bytes.length||(bytes[at]&0xc0)!==0x80;

function checkedRead(reader,path,digest){
  const value=reader(path);
  if(!value||value.path!==path||value.digest!==digest||!validText(value.content))return null;
  const bytes=utf8(value.content);
  return sha256(bytes)===digest?{text:value.content,bytes}:null;
}

function sourceHunk(brief,ref){
  if(!brief||brief.truncated===true||!Array.isArray(brief.changes)||typeof ref!=='string'||!/^[CR][1-9][0-9]*\.[1-9][0-9]*$/.test(ref))return null;
  const prefix=brief.comparison?.scheme==='split-v1'?'R':'C';
  if(ref[0]!==prefix)return null;
  let found;
  const paths=brief.files??brief.changes;
  if(!Array.isArray(paths))return null;
  for(const change of brief.changes){
    if(!change||typeof change.path!=='string'||typeof change.beforeDigest!=='string'||typeof change.afterDigest!=='string'||
      !Array.isArray(change.hunks))return null;
    const fileIndex=paths.findIndex(f=>f?.path===change.path);
    if(fileIndex<0)return null;
    for(const [hunkIndex,hunk] of change.hunks.entries()){
      if(hunk?.ref!==prefix+(fileIndex+1)+'.'+(hunkIndex+1))return null;
      if(hunk.ref!==ref)continue;
      if(found)return null;
      found={change,hunk};
    }
  }
  return found;
}

function hunkShape(hunk){
  const prior=hunk?.prior;
  if(!Number.isSafeInteger(hunk?.offset)||!Number.isSafeInteger(hunk?.length)||hunk.offset<0||hunk.length<0||
    (hunk.line!==undefined&&(!Number.isSafeInteger(hunk.line)||hunk.line<1))||!prior||prior.complete!==true||
    !Number.isSafeInteger(prior.bytes)||prior.bytes<0||prior.received!==prior.bytes)return null;
  if(typeof prior.text==='string'){
    if(!validText(prior.text)||utf8(prior.text).length!==prior.bytes)return null;
  }else if(!prior.preview||typeof prior.preview!=='object'||!validText(prior.preview.start)||!validText(prior.preview.end))return null;
  return {offset:hunk.offset,length:hunk.length,priorBytes:prior.bytes,text:prior.text,preview:prior.preview,line:hunk.line};
}

function completePrevious(change,current,previous){
  const hunks=[];
  for(const hunk of change.hunks){
    const shape=hunkShape(hunk);if(!shape)return null;hunks.push(shape);
  }
  if(hunks.some((h,i)=>h.offset+h.length>current.bytes.length||(i&&h.offset<hunks[i-1].offset+hunks[i-1].length)))return null;
  let old;
  if(hunks.every(h=>typeof h.text==='string')){
    const parts=[];let at=0;
    for(const hunk of hunks){parts.push(current.bytes.subarray(at,hunk.offset),utf8(hunk.text));at=hunk.offset+hunk.length;}
    old=Buffer.concat([...parts,current.bytes.subarray(at)]);
    if(sha256(old)!==change.beforeDigest)return null;
  }else{
    if(typeof previous!=='function')return null;
    const supplied=checkedRead(previous,change.path,change.beforeDigest);if(!supplied)return null;
    old=supplied.bytes;
  }
  let currentAt=0,oldAt=0;
  for(const hunk of hunks){
    const unchanged=hunk.offset-currentAt;
    if(oldAt+unchanged>old.length||!current.bytes.subarray(currentAt,hunk.offset).equals(old.subarray(oldAt,oldAt+unchanged)))return null;
    const prior=old.subarray(oldAt+unchanged,oldAt+unchanged+hunk.priorBytes);
    if(prior.length!==hunk.priorBytes||hunk.text!==undefined&&!prior.equals(utf8(hunk.text)))return null;
    if(hunk.preview&&(!prior.subarray(0,utf8(hunk.preview.start).length).equals(utf8(hunk.preview.start))||
      !prior.subarray(Math.max(0,prior.length-utf8(hunk.preview.end).length)).equals(utf8(hunk.preview.end))))return null;
    hunk.oldOffset=oldAt+unchanged;
    currentAt=hunk.offset+hunk.length;oldAt=hunk.oldOffset+hunk.priorBytes;
  }
  if(!current.bytes.subarray(currentAt).equals(old.subarray(oldAt)))return null;
  if(!utf8(old.toString('utf8')).equals(old))return null;
  return {old,hunks};
}

function lineAt(bytes,offset){
  if(offset<0||offset>bytes.length)return null;
  const start=offset===0?0:bytes.lastIndexOf(10,offset-1)+1;
  let end=bytes.indexOf(10,offset);if(end<0)end=bytes.length;
  if(end>start&&bytes[end-1]===13)end--;
  let number=1;
  for(let i=0;i<start;i++)if(bytes[i]===10)number++;
  return {text:bytes.subarray(start,end).toString('utf8'),number};
}

export function findingSource({brief,ref,read,wholeLines,previous,testFile}={}){
  if(typeof read!=='function'||!Array.isArray(wholeLines)||wholeLines.some(x=>!x||typeof x.path!=='string'||!validText(x.before)||/[\r\n]/.test(x.before)))return null;
  const source=sourceHunk(brief,ref);if(!source)return null;
  const {change,hunk}=source,current=checkedRead(read,change.path,change.afterDigest);
  if(change.incomplete===true||change.unread===true||!current)return null;
  const rebuilt=completePrevious(change,current,previous);if(!rebuilt)return null;
  const selected=rebuilt.hunks[change.hunks.indexOf(hunk)];if(!selected)return null;
  if(!boundary(current.bytes,selected.offset)||!boundary(current.bytes,selected.offset+selected.length)||
    !boundary(rebuilt.old,selected.oldOffset)||!boundary(rebuilt.old,selected.oldOffset+selected.priorBytes))return null;
  const oldLine=lineAt(rebuilt.old,selected.oldOffset),newLine=lineAt(current.bytes,selected.offset);
  if(!oldLine||!newLine)return null;
  if(selected.line!==undefined&&newLine.number!==selected.line)return null;
  const prior=rebuilt.old.subarray(selected.oldOffset,selected.oldOffset+selected.priorBytes);
  const after=current.bytes.subarray(selected.offset,selected.offset+selected.length);
  const crosses=/[\r\n]/.test(prior.toString('utf8'))||/[\r\n]/.test(after.toString('utf8'));
  const anchors=wholeLines.filter(x=>x.path===change.path&&x.before===oldLine.text);
  const duplicate=rebuilt.old.toString('utf8').split(/\r?\n/).filter(line=>line===oldLine.text).length!==1;
  const allowedLine=!crosses&&newLine.text.trim().length>0&&oldLine.text!==newLine.text&&anchors.length>0&&!duplicate;
  const inspectTest=testFile===undefined?change.path.endsWith('.test.mjs'):change.path===testFile;
  const titleOnly=inspectTest?testTitleChange(rebuilt.old,current.bytes,selected):false;
  return {path:change.path,line:newLine.number,allowedLine,titleOnly};
}
