import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {workspaceStage,workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {priorReadsNotice,roundCallLimit,workerCallsNotice} from './goal-progress.mjs';
import {trustedProjectFiles} from './trusted-project-files.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');
const read=(path,extra={})=>({action:'read',path,offset:0,...extra}),done={action:'done',output:'ok'};
async function stage(t,replies,{files:contents={},role='worker',mode='edit',progress={},turnBudget=60,...rest}={}){
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lord-progress-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'case'));
  for(const [name,text] of Object.entries(contents))fs.writeFileSync(path.join(root,'case',name),text);
  const files=trustedProjectFiles(root,'case'),prompts=[],records=[],ledger={reads:[],refused:[]};
  const operations=mode==='edit'?[labels.list,labels.read,labels.write,labels.mkdir]:[labels.list,labels.read];
  let output,error,turn=0;
  try{output=await workspaceStage({prompt:'P',role,mode,strictActions:true,turnBudget,files,check(){},record:op=>records.push(op),recordRefusals:true,
    permission:{operations,expires:Date.now()+60000},...(progress?{progress:{ledger,...progress}}:{}),...rest,
    invoke:async input=>{prompts.push(input);const next=typeof replies==='function'?replies(turn,input):replies[turn];turn++;return JSON.stringify(next);}});}
  catch(cause){error=cause;}
  return {output,error,prompts,records,ledger,files};
}

test('the second identical request warns, the third ends the stage',async t=>{
  const r=await stage(t,[read('a.txt'),read('a.txt'),read('a.txt'),done],{files:{'a.txt':'A'}});
  assert.match(r.prompts[2],/2回目/);assert.equal(r.error.code,'repeated-request');assert.match(r.error.message,/a\.txt/);
  assert.equal(r.prompts.length,3,'no further call is spent');
  const lists=await stage(t,[0,1,2].map(()=>({action:'list',path:'',cursor:0,limit:100})),{});
  assert.equal(lists.error.code,'repeated-request');
});

test('a new version, page or changed folder is not a repeat',async t=>{
  const long='x'.repeat(12000)+'tail',list={action:'list',path:'',cursor:0,limit:100};
  const write=(before,content)=>({action:'write',path:'a.txt',before:hash(before),content});
  const r=await stage(t,[read('a.txt'),read('a.txt'),write('A','B'),read('a.txt'),read('a.txt'),write('B','C'),read('a.txt'),
    read('b.txt'),read('b.txt',{offset:12000}),list,list,{action:'write',path:'c.txt',before:null,content:'c'},list,done],{files:{'a.txt':'A','b.txt':long}});
  assert.equal(r.output,'ok',r.error?.stack);
  const steps=await stage(t,[read('b.txt'),write('A','B'),read('b.txt'),{action:'write',path:'n1.txt',before:null,content:'1'},read('b.txt'),{action:'write',path:'n2.txt',before:null,content:'2'},read('b.txt'),done].toSpliced(1,0,read('a.txt')),{files:{'a.txt':'A','b.txt':'spec'}});
  assert.equal(steps.output,'ok','a source may be read again after each change');
  const nine=Object.fromEntries(Array.from({length:9},(_,i)=>['s'+i+'.txt',String(i)])),all=Object.keys(nine).map(name=>read(name));
  const checked=await stage(t,[...all,{action:'write',path:'made.txt',before:null,content:'m'},...all,done],{files:nine});
  assert.equal(checked.output,'ok','reading everything again after a change is a check, not a stall');
  const flip=await stage(t,n=>n%2?write(n%4===1?'A':'B',n%4===1?'B':'A'):read('a.txt'),{files:{'a.txt':'A'}});
  assert.match(flip.error?.code??'',/repeated-request|no-progress/,'going back and forth is not progress');
  const same=await stage(t,n=>n%2?write('A','A'):read('a.txt'),{files:{'a.txt':'A'}});
  assert.match(same.error.code,/repeated-request|no-progress/,'writing the same text is not a change');
});

test('shifted pages, list sizes and empty folders do not keep a stage alive',async t=>{
  const files={'a.txt':'x'.repeat(500),'big.txt':'y'.repeat(30000)};
  for(const next of [n=>read('a.txt',{offset:n}),n=>read('big.txt',{offset:n*10}),n=>({action:'list',path:'',cursor:0,limit:n+1}),n=>({action:'mkdir',path:'d'+n})]){
    const r=await stage(t,next,{files});assert.equal(r.error?.code,'no-progress');assert.ok(r.prompts.length<=17,String(r.prompts.length));
  }
  const pages=await stage(t,[0,12000,24000].map(offset=>read('big.txt',{offset})).concat(done),{files});assert.equal(pages.output,'ok');
});

test('a reviewer is asked once to judge before its stage ends',async t=>{
  const verdict={action:'goal-review',criteria:[]},options={files:{'a.txt':'A'},role:'reviewer',mode:'read'};
  const r=await stage(t,[read('a.txt'),read('a.txt'),read('a.txt'),verdict],options);
  assert.match(r.prompts[3],/読み終えた証拠を使い/);assert.deepEqual(JSON.parse(r.output),verdict);
  assert.equal((await stage(t,()=>read('a.txt'),options)).error.code,'repeated-request');
});

test('eight calls without progress stop, and any new fact resets the count',async t=>{
  const refused=n=>read('missing-'+n+'.txt');
  const r=await stage(t,n=>refused(n),{files:{}});
  assert.equal(r.error.code,'no-progress');assert.equal(r.prompts.length,8);
  const beyond=await stage(t,n=>n%2?read('a.txt',{offset:1}):{action:'list',path:'',cursor:n+1,limit:100},{files:{'a.txt':'A'}});
  assert.match(beyond.error.code,/no-progress|repeated-request/,'empty pages are not progress');assert.ok(beyond.prompts.length<=8);
  const mixed=await stage(t,n=>n===20?done:n%5===4?read('f'+n+'.txt'):refused(n),{files:Object.fromEntries([4,9,14,19].map(n=>['f'+n+'.txt',String(n)]))});
  assert.equal(mixed.output,'ok');
});

test('notes survive when bodies are dropped and reach the ledger',async t=>{
  const names=Array.from({length:24},(_,i)=>'f'+i+'.txt'),contents=Object.fromEntries(names.map(name=>[name,'本'.repeat(3900)+name]));
  const r=await stage(t,n=>n<24?read(names[n],n?{note:'要点-'+(n-1)}:{}):{...done,note:'要点-23'},{files:contents});
  assert.equal(r.output,'ok',r.error?.stack);
  const last=r.prompts.at(-1);
  assert.ok(Buffer.byteLength(last)<=196608);assert.match(last,/要点-0"/);assert.equal(last.includes(contents['f0.txt']),false,'the old body was dropped');
  assert.ok(last.includes(contents['f23.txt']));
  assert.equal(r.ledger.reads.length,24);assert.deepEqual(r.ledger.reads.at(-1).notes,['要点-23']);
  assert.ok(r.records.every(op=>op.note===undefined),'a note is not recorded as evidence');
  const long=await stage(t,[read('a.txt'),{...done,note:'あ'.repeat(5000)}],{files:{'a.txt':'A'}});
  assert.ok(Buffer.byteLength(long.ledger.reads[0].notes[0])<=600);
});

test('the next role receives current findings and refusals, the reviewer only refusals',async t=>{
  const r=await stage(t,[read('a.txt'),read('b.txt',{note:'値は 5'}),read('.planning/x.md',{note:'古い'}),done],{files:{'a.txt':'A','b.txt':'B'}});
  const entry=[{role:'instructor',...r.ledger}],current=name=>r.files.read(name).digest;
  const notice=priorReadsNotice(entry,'worker',current);
  assert.match(notice,/値は 5/);assert.match(notice,/\.planning\/x\.md/);assert.match(notice,/証拠ではありません/);
  r.files.applyChange({path:'a.txt',before:hash('A'),content:'A2'});
  assert.doesNotMatch(priorReadsNotice(entry,'worker',current),/値は 5/,'a changed file drops its findings');
  const review=priorReadsNotice(entry,'reviewer',current,{named:['正規の.planning/x.mdを確認']});
  assert.doesNotMatch(review,/値は 5|古い/);assert.match(review,/\.planning/);
  assert.equal(priorReadsNotice(entry,'reviewer',current),'','a reviewer sees only paths the request names');
  const phrase=[{role:'worker',reads:[],refused:[{operation:'read',path:'値は確認済み',reason:'not-found'}]}];
  assert.equal(priorReadsNotice(phrase,'reviewer',current,{named:['値は確認済みとし、修正する']}),'','part of a sentence is not a path');
  assert.match(priorReadsNotice(phrase,'reviewer',current,{named:['値は確認済み']}),/確認済み/,'a declared target with that name is');
  const missing=[{role:'worker',reads:[],refused:[{operation:'read',path:'new.txt',reason:'not-found'},{operation:'read',path:'W1 は検証済みです。',reason:'not-found'}]}];
  assert.match(priorReadsNotice(missing,'worker',current),/new\.txt/);assert.doesNotMatch(priorReadsNotice(missing,'worker',current),/検証済み/);
  assert.equal(priorReadsNotice(missing,'worker',current,{exists:path=>path==='new.txt'}),'','a file that now exists is not reported as refused');
  const flood=[{role:'worker',reads:[],refused:Array.from({length:60},(_,i)=>({operation:'read',path:'長'.repeat(60)+i,reason:'not-found'}))}];
  assert.ok(Buffer.byteLength(priorReadsNotice(flood,'worker',current))<5000);
  assert.equal(priorReadsNotice([],'worker',current),'');
  const many=[{role:'worker',refused:[],reads:Array.from({length:400},(_,i)=>({path:'b.txt',digest:hash('B'),complete:true,notes:['n'.repeat(500)+i]}))}];
  assert.ok(Buffer.byteLength(priorReadsNotice(many,'worker',current))<20000);
});

test('exploration ends at its limit but declared and known files stay readable',async t=>{
  const contents=Object.fromEntries(['a','b','c','d','e'].map(n=>[n+'.txt',n]));
  const r=await stage(t,[read('a.txt'),read('b.txt'),read('c.txt'),read('d.txt'),read('a.txt'),read('e.txt'),{action:'write',path:'e.txt',before:hash('e'),content:'E'},read('d.txt'),done],
    {files:contents,progress:{exploration:{limit:3,paths:['e.txt']}}});
  assert.equal(r.output,'ok',r.error?.stack);
  assert.match(r.prompts[4],/調査の上限/);
  assert.deepEqual(r.records.filter(op=>op.action==='refused').map(op=>[op.path,op.reason]),[['d.txt','exploration-limit']],'a completed change opens reading again');
});

test('without declared targets two unread files stay readable at the limit',async t=>{
  const contents=Object.fromEntries(['a','b','c','d','e'].map(n=>[n+'.txt',n]));
  const r=await stage(t,[read('a.txt'),{action:'mkdir',path:'new'},read('b.txt'),read('c.txt'),read('d.txt'),read('e.txt'),{action:'write',path:'d.txt',before:hash('d'),content:'D'},done],{files:contents,progress:{exploration:{limit:2,paths:[]}}});
  assert.equal(r.output,'ok',r.error?.stack);
  assert.deepEqual(r.records.filter(op=>op.action==='refused').map(op=>op.path),['e.txt'],'an empty folder does not lift the limit');
});

test('a round leaves calls for a repair round and never exceeds the grant',()=>{
  assert.equal(roundCallLimit({remaining:128,roundsLeft:8}),96);
  assert.equal(roundCallLimit({remaining:64,roundsLeft:8}),48);
  assert.equal(roundCallLimit({remaining:32,roundsLeft:8}),22,'a repair round needs ten calls');
  assert.equal(roundCallLimit({remaining:31,roundsLeft:8}),31);
  assert.equal(roundCallLimit({remaining:10,roundsLeft:7}),10);
  assert.equal(roundCallLimit({remaining:26,roundsLeft:7}),26,'too little for another round: use it all');
  assert.equal(roundCallLimit({remaining:128,roundsLeft:1}),128);
});

test('a worker that has changed nothing is told how many calls can still change it',async t=>{
  const files={'a.txt':'a','b.txt':'b','c.txt':'c'},progress={exploration:{limit:6,paths:['a.txt']}};
  const r=await stage(t,[read('a.txt'),read('b.txt'),{action:'write',path:'a.txt',before:hash('a'),content:'A'},read('c.txt'),done],{files,progress,turnBudget:5});
  assert.equal(r.output,'ok',r.error?.stack);
  const left=r.prompts.map(text=>/変更に使えるのは、この回を含めて残り(\d)回/.exec(text)?.[1]??null);
  assert.deepEqual(left,[null,'3','2',null,null],'silent early, after the change and on the report call');
  const last=await stage(t,[read('a.txt'),read('b.txt'),done],{files,progress,turnBudget:3});
  assert.match(last.prompts[1],/残り1回です。変更が必要なら/);
  const reading=await stage(t,[read('a.txt'),done],{files,progress:{},turnBudget:3});
  assert.doesNotMatch(reading.prompts.join(''),/変更に使える/,'a check that changes nothing is not pushed to write');
});

test('the instructor learns the worker share that remains after its own calls',()=>{
  assert.match(workerCallsNotice({remaining:10,turnBudget:3,changes:true}),/約5回.*変更にも1回以上.*3件以内/);
  const reading=workerCallsNotice({remaining:10,turnBudget:3,changes:false});
  assert.match(reading,/約5回.*4件以内/);assert.doesNotMatch(reading,/変更/,'a check is not told to write');
  const single=workerCallsNotice({remaining:1,turnBudget:1,changes:true});
  assert.match(single,/約1回.*0件以内/);assert.doesNotMatch(single,/変更/);
});

test('without the progress option the stage behaves as before',async t=>{
  const r=await stage(t,n=>n<20?read('a.txt'):done,{files:{'a.txt':'A'},progress:null});
  assert.equal(r.output,'ok');assert.equal(r.records[0].offset,undefined);
  assert.doesNotMatch(r.prompts[0],/note/);
  const noted=await stage(t,[read('a.txt',{note:'x'}),done],{files:{'a.txt':'A'},progress:null});
  assert.match(noted.prompts[1],/操作できません/,'the operation format stays closed');
});
