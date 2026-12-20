import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from './tree-store-v2.mjs';
import {findingSource} from './review-finding-source.mjs';

const digest=text=>sha256(Buffer.from(text));
const readOf=(path,content)=>({path,content,digest:digest(content)});
function brief(path,before,after,hunks){return {changes:[{path,beforeDigest:digest(before),afterDigest:digest(after),hunks:hunks.map((h,i)=>({ref:`C1.${i+1}`,line:h.line??1,offset:h.offset,length:h.length,prior:{text:h.before,bytes:Buffer.byteLength(h.before),received:Buffer.byteLength(h.before),complete:true}}))}]};}
const call=(b,ref,path,after,wholeLines,previous)=>findingSource({brief:b,ref,read:p=>p===path?readOf(path,after):null,wholeLines,previous});

test('locates an anchored source line after a large preceding deletion without using its old offset',()=>{
  const removed='// '+'.'.repeat(56*1024)+'\n',old=`${removed}  if(selected>total)return '全'+total+'件を選択';\n`;
  const after="  if(selected===total)return '全'+total+'件を選択';\n",offset=after.indexOf('===');
  const b=brief('ui.mjs',old,after,[{offset:0,length:0,before:removed},{offset,before:'>',length:3}]);
  b.changes.unshift({path:'unrelated',beforeDigest:digest('x'),afterDigest:digest('y'),incomplete:true,hunks:[{ref:'C1.1',line:1,offset:0,length:1,prior:{text:'x',bytes:1,received:1,complete:true}}]});
  b.changes[1].hunks.forEach((h,i)=>h.ref=`C2.${i+1}`);
  const removedPrior=b.changes[1].hunks[0].prior;delete removedPrior.text;removedPrior.preview={start:removed.slice(0,80),end:removed.slice(-80)};
  assert.deepEqual(call(b,'C2.2','ui.mjs',after,[{path:'ui.mjs',before:"  if(selected>total)return '全'+total+'件を選択';"}],p=>p==='ui.mjs'?readOf(p,old):null),{path:'ui.mjs',line:1,allowedLine:true,titleOnly:false});
});

function edit(before,from,to,{tag=from,extra}={}){
  const p='any-name.mjs',start=before.indexOf(tag);
  assert(start>=0);
  const change=(doc,at,text,next)=>({offset:Buffer.byteLength(doc.slice(0,at)),length:Buffer.byteLength(next),
    line:doc.slice(0,at).split('\n').length,before:text});
  assert.equal(before.slice(start,start+from.length),from);
  let after=before.slice(0,start)+to+before.slice(start+from.length);
  const hunks=[change(before,start,from,to)];
  if(extra){
    const [a,b]=extra,i=after.indexOf(a);
    assert(i>start);hunks.push(change(after,i,a,b));after=after.replace(a,b);
  }
  const b=brief(p,before,after,hunks);
  return hunks.map((_,i)=>findingSource({brief:b,ref:`C1.${i+1}`,read:()=>readOf(p,after),
    testFile:p,wholeLines:[]})?.titleOnly);
}
const header="import test, { it as spec } from 'node:test';\n";

test('a static node:test name, unlike a callback or option, is not evidence of missing assertions',()=>{
  for(const call of [
    "test('old',()=>{ run(); });",
    'test ("old", async (t) => { run(); });',
    'spec(\n"old", function named() { run(); });',
    "await test(`old`,()=>run());",
    "test('old\\'s', {timeout:5}, function(){});",
    "test('parent',async (ctx)=>{ await ctx.test('old',()=>{}); });",
    "test('parent',async (ctx)=>{ await ctx.test('old',async()=>{}); });"
  ])assert.deepEqual(edit(header+call,'old','新しい⚡'),[true],call);
  for(const [a,b] of [['run()','fail()'],['true','false'],['1','2'],['old','new']]){
    const s=header+"test('label', {skip:true},()=>{ run(); check(1, 'old'); });";
    assert.deepEqual(edit(s,a,b),[false],a);
  }
});

test('UTF-8 byte ranges survive multiple unequal edits, BOM, emoji, escapes and CRLF',()=>{
  const source="\uFEFF// 🎨\r\n"+header+"test('前😀',()=>{});\r\ntest('後😀',()=>{});\r\n";
  assert.deepEqual(edit(source,'前','長い変更',{extra:['後','続き📝']}),[true,true]);
  assert.deepEqual(edit(header+"test('A',()=>{});",'A','\\x41'),[null]);
  assert.deepEqual(edit(header+"test('old',()=>{});",'old','old',{}),[null]);
  assert.deepEqual(edit(header+"test('old',()=>{});","'old',","'new',"),[null]);
});

test('a name does not shield a separate executable change or one large replacement',()=>{
  const source=header+"test('old',()=>{\n  assert.equal(1, 1);\n});";
  assert.deepEqual(edit(source,'old','new',{extra:['1, 1','1, 0']}),[null,false]);
  assert.deepEqual(edit(source,source.slice(header.length),"test('new',()=>{ run(); });"),[false]);
});

test('ambiguous bindings, invalid syntax and dynamic names do not prove either kind of change',()=>{
  const call="test('old',()=>{});";
  for(const text of [call,"import test from 'other';"+call,'function test(){};'+call,
    header+'function wrapper(test){'+call+'}',header+call+'{',
    header+"test(`old${v}`,()=>{});",header+"test('old'+suffix,()=>{});",
    header+"test('parent',(t)=>{t=other;t.test('old',()=>{});});",
    header+"test('parent',(t)=>{ function f(t){ t.test('old',()=>{}); } });",
    header+"test('parent',()=>{ other.test('old',()=>{}); });",
    header+"const name='old';test(name,()=>{});",
    header+'//'+call,header+"test.skip('old',()=>{});",header+call+'\n//'+' '.repeat(1048576)]){
    assert.deepEqual(edit(text,'old','new'),[null],text.slice(0,160));
  }
});

test('fails closed for fake refs, unread/wrong versions, malformed evidence, adjacent lines and duplicate anchors',()=>{
  const old='  const a=1;\n',after='  const a=2;\n',b=brief('a',old,after,[{offset:10,length:1,before:'1'}]),lines=[{path:'a',before:'  const a=1;'}];
  assert.equal(call(b,'C1.2','a',after,lines),null);
  assert.equal(findingSource({brief:b,ref:'C1.1',read:()=>null,wholeLines:lines}),null);
  assert.equal(call(b,'C1.1','a','  const a=3;\n',lines),null);
  assert.equal(call(b,'C1.1','a',after,[{path:'a',before:'bad\n'}]),null);
  const multi='  const a=1;\n  const b=2;\n',multiAfter='  const a=3;\n  const b=2;\n';
  const mb=brief('a',multi,multiAfter,[{offset:10,length:4,before:'1;\n '}]);
  assert.deepEqual(call(mb,'C1.1','a',multiAfter,[{path:'a',before:'  const a=1;'}]),{path:'a',line:1,allowedLine:false,titleOnly:false});
  const dup='  const a=1;\n  const a=1;\n',dupAfter='  const a=2;\n  const a=1;\n';
  const db=brief('a',dup,dupAfter,[{offset:10,length:1,before:'1'}]);
  assert.equal(call(db,'C1.1','a',dupAfter,lines).allowedLine,false);
});

test('accepts digest-bound CRLF and can use trusted previous bytes when a complete brief has previews',()=>{
  const old='  const a=1;\r\n',after='  const a=2;\r\n',b=brief('a',old,after,[{offset:10,length:1,before:'1'}]);
  assert.deepEqual(call(b,'C1.1','a',after,[{path:'a',before:'  const a=1;'}]),{path:'a',line:1,allowedLine:true,titleOnly:false});
  const preview=structuredClone(b);delete preview.changes[0].hunks[0].prior.text;preview.changes[0].hunks[0].prior.preview={start:'1',end:'1'};
  assert.deepEqual(call(preview,'C1.1','a',after,[{path:'a',before:'  const a=1;'}],p=>p==='a'?readOf('a',old):null),{path:'a',line:1,allowedLine:true,titleOnly:false});
  const insertedOld='if(a<b){}\n',insertedAfter='if(a<=b){}\n',inserted=brief('a',insertedOld,insertedAfter,[{offset:5,length:1,before:''}]);
  assert.equal(call(inserted,'C1.1','a',insertedAfter,[{path:'a',before:'if(a<b){}'}]).allowedLine,true);
});

test('an inline deletion on an authorized line is distinct from deleting that line',()=>{
  const before='x<=10\n',after='x<10\n',anchor=[{path:'a',before:'x<=10'}];
  const b=brief('a',before,after,[{offset:2,length:0,before:'='}]);
  assert.equal(call(b,'C1.1','a',after,anchor).allowedLine,true);
  // A non-compact interval may have no line hint. Derive it from the verified bytes.
  delete b.changes[0].hunks[0].line;
  assert.equal(call(b,'C1.1','a',after,anchor).line,1);
  b.changes[0].hunks[0].line=4;
  assert.equal(call(b,'C1.1','a',after,anchor),null);
});

test('file numbers use the full approved path list even for partial packets',()=>{
  const b=brief('a','x','y',[{offset:0,length:1,before:'x'}]);
  b.files=[{path:'first',complete:false},{path:'a',complete:true}];
  b.changes[0].hunks[0].ref='C2.1';
  assert.equal(call(b,'C2.1','a','y',[{path:'a',before:'x'}]).allowedLine,true);
});

test('returns verified scope violations for whole-line deletion and incomplete files',()=>{
  const old="test('check argument types',()=>{\n",after='';
  const b=brief('a',old,after,[{offset:0,length:0,before:old}]);
  assert.deepEqual(call(b,'C1.1','a',after,[{path:'a',before:"test('check argument types',()=>{"}]),{path:'a',line:1,allowedLine:false,titleOnly:false});
  b.changes[0].incomplete=true;
  assert.equal(call(b,'C1.1','a',after,[]),null);
  const complete=brief('a','x\n','y\n',[{offset:0,length:1,before:'x'}]);complete.truncated=true;
  assert.equal(call(complete,'C1.1','a','y\n',[]),null);
});
