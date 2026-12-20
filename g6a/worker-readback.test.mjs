import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {assessWorkerReadback} from './worker-readback.mjs';

const hash=value=>createHash('sha256').update(value,'utf8').digest('hex');
const paths=['one.txt','two.txt','three.txt'];
function fixture(values={}){
  const data=Object.fromEntries(paths.map(path=>[path,values[path]??path]));
  return {data,read:path=>({path,content:data[path],digest:hash(data[path])})};
}
const write=(path,value)=>({action:'updated',path,digest:hash(value)});
const whole=path=>({action:'read',path,digest:hash(path),complete:true,automatic:true});
function assessed(operations,values,chosen=paths){
  return assessWorkerReadback({paths:chosen,operations,report:'done 😀',read:fixture(values).read});
}

test('requires every approved target after the final write, including an unchanged third file (H19a)',()=>{
  const reread={...whole('one.txt'),digest:hash('new')};
  const r=assessed([write('one.txt','new'),reread,reread,reread,whole('two.txt'),whole('two.txt')],{ 'one.txt':'new'});
  assert.equal(r.status,'incomplete');assert.deepEqual(r.files.map(x=>x.status),['verified','verified','missing']);
  assert.deepEqual(r.missing,['three.txt']);
});

test('rejects otherwise complete receipts recorded before the final write and reports exact proof digests',()=>{
  const ops=[whole('one.txt'),whole('two.txt'),whole('three.txt'),write('one.txt','new')];
  const r=assessed(ops,{'one.txt':'new'});
  assert.equal(r.lastWriteIndex,3);assert.equal(r.pass,false);
  assert.equal(r.reportDigest,hash('done 😀'));assert.equal(r.operationsDigest,hash(JSON.stringify(ops)));
});

test('accepts chronological manual rereads, but rejects reversed/gapped, stale, and surrogate-split evidence',()=>{
  const text='a😀bc',d=hash(text),base=[write('one.txt',text),whole('two.txt'),whole('three.txt')];
  const good=[...base,{action:'read',path:'one.txt',digest:d,offset:0,end:3,next:3},{action:'read',path:'one.txt',digest:d,offset:3,end:5,next:null,complete:true}];
  assert.equal(assessed(good,{'one.txt':text}).pass,true);
  const restart=[...base,...good.slice(-2,-1),...good.slice(-2)];
  assert.equal(assessed(restart,{'one.txt':text}).pass,true);
  for(const pages of [
    [{offset:0,end:3,next:3},{offset:4,end:5,next:null,complete:true}],
    [{offset:3,end:5,next:null,complete:true},{offset:0,end:3,next:3}],
    [{offset:0,end:2,next:2},{offset:2,end:5,next:null,complete:true}],
    [{offset:0,end:5,next:null,complete:true,digest:hash('stale')}]
  ]){
    const ops=[...base,...pages.map(page=>({action:'read',path:'one.txt',digest:d,...page}))];
    assert.equal(assessed(ops,{'one.txt':text}).pass,false);
  }
});

test('handles duplicate/manual and automatic receipts, reviewer activity, out-of-scope writes, and no-write without reads',()=>{
  const dup=[write('one.txt','new'),whole('two.txt'),whole('three.txt'),
    {action:'read',path:'one.txt',digest:hash('new'),offset:0,end:3,next:null,complete:true},
    {action:'read',path:'one.txt',digest:hash('new'),offset:0,end:3,next:null,complete:true}];
  assert.equal(assessed(dup,{'one.txt':'new'}).pass,true);
  const forged=[write('one.txt','new'),{...whole('one.txt'),digest:hash('new'),offset:1},whole('two.txt'),whole('three.txt')];
  assert.equal(assessed(forged,{'one.txt':'new'}).pass,false);
  const reviewer=[write('one.txt','new'),whole('one.txt'),whole('two.txt'),{...whole('three.txt'),role:'reviewer'}];
  assert.equal(assessed(reviewer,{'one.txt':'new'}).pass,false);
  const outside=assessed([write('outside.txt','x')],{});
  assert.equal(outside.status,'invalid');assert.deepEqual(outside.missing,[]);
  let called=false;
  const r=assessWorkerReadback({paths,operations:[],report:'done',read:()=>{called=true;throw Error('must not read');}});
  assert.equal(r.status,'no-write');assert.equal(called,false);
});

test('accepts complete batched read-all receipts, but not an empty completion report',()=>{
  const ops=[write('one.txt','new'),
    {action:'read',path:'one.txt',digest:hash('new'),complete:true,batched:true},
    {...whole('two.txt'),batched:true},{...whole('three.txt'),batched:true}];
  assert.equal(assessed(ops,{'one.txt':'new'}).status,'verified');
  const {read}=fixture();
  const empty=assessWorkerReadback({paths,operations:[],report:'',read});
  assert.equal(empty.pass,false);assert.deepEqual(empty.missing,[]);
  const malformed=assessWorkerReadback({paths,operations:{},report:'done',read});
  assert.equal(malformed.pass,false);
});

test('explicit ranges cannot borrow a missing end or stitch across a write or a different version',()=>{
  const path=paths[0],digest=hash(path);
  const start={action:'read',path,digest,offset:0,end:3,next:3,complete:false};
  const finish={action:'read',path,digest,offset:3,end:path.length,next:null,complete:true};
  const changed=[write(paths[2],paths[2]),whole(paths[1]),whole(paths[2])];
  for(const tail of [
    [{...finish,offset:0,end:undefined}],
    [{...finish,offset:0,end:'7'}],
    [{...finish,offset:0,complete:false}],
    [start,{...finish,offset:2}],
    [start,{...finish,digest:hash('other')}],
    [{action:'read',path,result:{complete:true,digest},automatic:true}],
    [{...start,automatic:true,complete:true}]
  ])assert.deepEqual(assessed([...changed,...tail]).missing,[path]);
  assert.deepEqual(assessed([start,...changed,finish]).missing,[path]);
  // Continuing a pre-write scan is not enough. Restarting from zero and
  // delivering the entire version afterwards does satisfy the requirement.
  assert.equal(assessed([start,...changed,finish,start,finish]).pass,true);
  assert.equal(assessed([start,...changed,finish,whole(path)]).pass,true);
});

test('counts a new read after the last of multiple writes, handles empty files and binds the report',()=>{
  const ops=[write(paths[0],''),{...whole(paths[0]),digest:hash('')},write(paths[1],paths[1]),whole(paths[1]),whole(paths[2])];
  const data={[paths[0]]:''};
  assert.deepEqual(assessed(ops,data).missing,[paths[0]]);
  ops.push({action:'read',path:paths[0],offset:0,end:0,next:null,complete:true,digest:hash('')});
  const a=assessed(ops,data);
  assert.equal(a.pass,true);
  const b=assessWorkerReadback({paths,operations:ops,report:'another report',read:fixture(data).read});
  assert.equal(a.operationsDigest,b.operationsDigest);assert.notEqual(a.reportDigest,b.reportDigest);
  assert(!JSON.stringify(a).includes('done 😀'));
  const live=fixture(data);
  const mismatched=assessWorkerReadback({paths,operations:ops,report:'ok',
    read:p=>p===paths[0]?{...live.read(p),content:'substituted'}:live.read(p)});
  assert.deepEqual(mismatched.missing,[paths[0]]);
  assert.throws(()=>assessWorkerReadback({paths,operations:ops,report:'ok',read(){throw Error('denied');}}),/denied/);
});
