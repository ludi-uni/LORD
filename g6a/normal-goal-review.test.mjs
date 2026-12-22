import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trustedProjectFiles} from './trusted-project-files.mjs';
import {openNormalReview,pinNormalReview} from './normal-goal-review.mjs';

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'lord-normal-review-')),project=join(root,'project');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(project);
  writeFileSync(join(project,'a.txt'),'one\n');
  mkdirSync(join(project,'docs'));
  writeFileSync(join(project,'docs','b.txt'),'二\n');
  return {files:trustedProjectFiles(root,'project'),project};
}

test('approved originals, changes and current listings are complete while the receipt is text-free',t=>{
  const {files}=setup(t),pin=pinNormalReview(files,['a.txt','docs/b.txt']);
  assert.equal(pin.files.length,2);
  assert.deepEqual(pin.directories.map(dir=>dir.path),['','docs']);
  const session=openNormalReview(files,pin),limited=session.restrict(files);
  limited.applyChange({path:'a.txt',before:pin.files[0].digest,content:'uno\n'});
  limited.applyChange({path:'docs/b.txt',before:pin.files[1].digest,content:'三\n'});
  const {packet,receipt}=session.review(files,1);
  assert.equal(packet.scope.complete,true);
  assert.equal(packet.files[0].original,'one\n');
  assert.equal(packet.files[1].current,'三\n');
  assert.equal(receipt.files.length,2);
  assert.doesNotMatch(JSON.stringify([pin,receipt]),/one|三/);
  assert.equal(session.confirm(files),true);
});

test('all UTF-8 hunks reconstruct the exact original after multiple edits and appends',t=>{
  const {files,project}=setup(t);
  const before='見出し\n家族👩‍👩‍👦\n共通行\nが\n末尾\n';
  writeFileSync(join(project,'a.txt'),before);
  const pin=pinNormalReview(files,['a.txt']),session=openNormalReview(files,pin);
  const limited=session.restrict(files);
  assert.equal(session.review(files,1).packet.files[0].diff.kind,'unchanged');
  for(const content of [before+'追加\n','見出し\n家族👩‍👩‍👧\n共通行\nが\n末尾\n','末尾\n','']){
    limited.applyChange({path:'a.txt',before:limited.read('a.txt').digest,content});
    const {diff,original}=session.review(files,2).packet.files[0];
    assert.equal(original,before);
    assert.equal(diff.truncated,false);
    let bytes=Buffer.from(content);
    for(const hunk of diff.hunks.toReversed()){
      const {offset,length}=hunk;
      assert.equal(bytes.subarray(offset,offset+length).toString(),hunk.after);
      bytes=Buffer.concat([bytes.subarray(0,offset),Buffer.from(hunk.before),bytes.subarray(offset+length)]);
    }
    assert.deepEqual(bytes,Buffer.from(before));
  }
});

test('scope rejects unselected bodies, directory descent, creation, forged pins and stale writes',t=>{
  const {files,project}=setup(t);
  for(const paths of [['a.txt','a.txt'],['docs\\b.txt'],['.hidden'],['../a.txt'],['A.txt'],[],['docs']])
    assert.throws(()=>pinNormalReview(files,paths));
  const pin=pinNormalReview(files,['a.txt']);
  const session=openNormalReview(files,pin),limited=session.restrict(files);
  assert.throws(()=>openNormalReview(files,{...pin,digest:'0'.repeat(64)}));
  assert.throws(()=>limited.read('docs/b.txt'));
  assert.throws(()=>limited.list('docs'));
  for(const path of ['new.txt','docs/b.txt','a.txt'])
    assert.throws(()=>limited.applyChange({path,before:null,content:'new'}));
  assert.doesNotMatch(JSON.stringify(session.review(files,1).packet),/b.txt|二/);
  writeFileSync(join(project,'a.txt'),'changed');
  assert.throws(()=>limited.applyChange({path:'a.txt',before:pin.files[0].digest,content:'stale'}));
  assert.equal(readFileSync(join(project,'a.txt'),'utf8'),'changed');
  assert.throws(()=>session.confirm(files));
  assert.throws(()=>openNormalReview(files,pin));
});

test('paged listings are complete and detect mixed versions and new visible entries',t=>{
  const {files,project}=setup(t);
  for(let i=0;i<101;i++)writeFileSync(join(project,'z'+String(i).padStart(3,'0')+'.txt'),'x');
  const pin=pinNormalReview(files,['a.txt']);
  assert.equal(pin.directories[0].count,103);
  const session=openNormalReview(files,pin);
  const moving={read:files.read,list(path,options){
    if(options.cursor)writeFileSync(join(project,'new.txt'),'x');
    return files.list(path,options);
  }};
  assert.throws(()=>pinNormalReview(moving,['a.txt']),/読取中/);
  assert.throws(()=>session.restrict(files).list(''));
  assert.throws(()=>session.confirm(files));
});

test('an oversized source or escaped diff is refused before it can change the working copy',t=>{
  const {files,project}=setup(t),pin=pinNormalReview(files,['a.txt']);
  const limited=openNormalReview(files,pin).restrict(files);
  for(const content of ['x'.repeat(30000),'"'.repeat(15000)]){
    assert.throws(()=>limited.applyChange({path:'a.txt',before:pin.files[0].digest,content}),/48 KiB/);
    assert.equal(files.read('a.txt').digest,pin.files[0].digest);
  }
  writeFileSync(join(project,'a.txt'),'"'.repeat(15000));
  assert.throws(()=>pinNormalReview(files,['a.txt']),/48 KiB/);
});
