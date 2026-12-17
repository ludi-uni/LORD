import test from 'node:test';
import assert from 'node:assert/strict';
import {manifest,sha256} from './tree-store-v2.mjs';
import {reviewEvidence} from './goal-review-evidence.mjs';

function inputs(before,after){
  const limits={maxFiles:9,maxEntries:9,maxBytes:1e6,maxFileBytes:1e6};
  const objects=new Map();
  const store={limits,get:({sha256,size})=>{
    const bytes=objects.get(sha256);
    assert.equal(bytes.length,size);
    return bytes;
  }};
  function files(texts){
    return manifest(texts.map((text,i)=>{
      const bytes=Buffer.from(text);
      objects.set(sha256(bytes),bytes);
      return {path:i+'.txt',mode:'100644',size:bytes.length,sha256:sha256(bytes)};
    }),limits);
  }
  const baseline=files(before),candidate=files(after);
  const policy={baselineDigest:baseline.digest,planDigest:'p',paths:baseline.files.map(f=>f.path),
    checks:[{id:'test',code:'private test'},{id:'other'},{id:'missing'}]};
  const record={baselineDigest:baseline.digest,planDigest:'p',candidateDigest:candidate.digest,
    rows:[{id:'test',pass:true,stdout:'private output'},{id:'other',pass:false,category:'implementation'},
      {id:'private row',pass:true}]};
  return {baseline,candidate,store,policy,record};
}

test('the packet includes complete changed regions and public verdicts only',()=>{
  const data=inputs(['old test\n','a😀z','untouched'],['old test\nnew test\n','a😇z','untouched']);
  const out=reviewEvidence(data);
  assert.deepEqual(out.checks,[{id:'test',status:'passed'},{id:'other',status:'failed'},{id:'missing',status:'unconfirmed'}]);
  assert.deepEqual(out.files.map(f=>f.kind),['append','edit','unchanged']);
  assert.equal(out.files[0].afterChanged,'new test\n');
  assert.equal(out.files[1].beforeChanged,'😀');
  assert.equal(out.files[1].afterChanged,'😇');
  assert.equal(out.files[1].unchangedSuffixBytes,1);
  assert.doesNotMatch(JSON.stringify(out),/private|old test|untouched|�/);
});

test('bounded evidence marks omitted changes without splitting UTF-8 or dropping file identities',()=>{
  const data=inputs(['old','a','b'],['😀'.repeat(15000),'a'+'\n'.repeat(26000),'b一']);
  const out=reviewEvidence(data);
  assert.ok(Buffer.byteLength(JSON.stringify(out))<=49152);
  assert.deepEqual(out.files.map(f=>f.truncated),[true,true,false]);
  assert.equal(out.files[0].afterChanged,undefined);
  assert.equal(out.files[1].kind,'append');
  assert.equal(out.files[2].afterChanged,'一');
});

test('unapproved paths or unrelated versions cannot be used as evidence',()=>{
  for(const key of ['candidateDigest','baselineDigest','planDigest']){
    const data=inputs(['old'],['new']);
    data.record[key]='wrong';
    assert.throws(()=>reviewEvidence(data),/scope/);
  }
  const data=inputs(['old'],['new']);
  data.policy.paths=['other.txt'];
  assert.throws(()=>reviewEvidence(data),/scope/);
});

function restoreCandidate(candidate,hunks){
  let bytes=Buffer.from(candidate);
  for(const hunk of [...hunks].reverse())
    bytes=Buffer.concat([bytes.subarray(0,hunk.offset),Buffer.from(hunk.before),bytes.subarray(hunk.offset+hunk.length)]);
  return bytes.toString('utf8');
}

test('compact evidence reconstructs UTF-8 candidate edits without repeating candidate text',()=>{
  const before='\uFEFFhead\r\nkeep one\r\nbefore 😀\r\nkeep two\r\nbefore tail';
  const after='\uFEFFhead\r\nkeep one\r\nafter 😇\r\nkeep two\r\nafter tail';
  const out=reviewEvidence({...inputs([before],[after]),compact:true});
  const file=out.files[0];
  assert.equal(file.kind,'edit');
  assert.equal(file.truncated,false);
  assert.equal(file.afterChanged,undefined);
  assert.equal(file.beforeChanged,undefined);
  assert.equal(file.hunks.length,2);
  assert.equal(restoreCandidate(after,file.hunks),before);
  assert.doesNotMatch(JSON.stringify(out),/after 😇|after tail/);
  for(const hunk of file.hunks)
    assert.equal(Buffer.from(after).subarray(hunk.offset,hunk.offset+hunk.length).toString('utf8').includes('\uFFFD'),false);
});

test('compact evidence represents appends and omits a file hunks atomically when bounded',()=>{
  const appended=reviewEvidence({...inputs(['\uFEFFold'],['\uFEFFold😀']),compact:true}).files[0];
  assert.deepEqual(appended.hunks,[{offset:Buffer.byteLength('\uFEFFold'),length:Buffer.byteLength('😀'),before:''}]);
  assert.equal(restoreCandidate('\uFEFFold😀',appended.hunks),'\uFEFFold');
  const huge='after '.repeat(9000);
  const bounded=reviewEvidence({...inputs(['before '.repeat(9000)],[huge]),compact:true}).files[0];
  assert.equal(bounded.truncated,true);
  assert.equal(bounded.hunks,undefined);
});

test('compact evidence uses unique line anchors to exclude a large invariant between edits',()=>{
  const repeated='repeat\r\n'.repeat(4000);
  const before='first before\r\n'+repeated+'unique bridge\r\n'+repeated+'last before\r\n';
  const after='first after\r\n'+repeated+'unique bridge\r\n'+repeated+'last after\r\n';
  const file=reviewEvidence({...inputs([before],[after]),compact:true}).files[0];
  assert.equal(file.hunks.length,2);
  assert.equal(restoreCandidate(after,file.hunks),before);
  assert.ok(Buffer.byteLength(JSON.stringify(file))<1000);
});

test('only fixed browser failure IDs can cross the review boundary',()=>{
  const data=inputs(['before'],['after']);
  const id='project-directory-browser';
  data.policy.checks.push({id});
  data.record.rows[1].failedChecks=['clear','private diagnostic'];
  data.record.rows.push({id,pass:false,category:'implementation',
    failedChecks:['storage-denied','private error text','clear','clear']});
  const packet=reviewEvidence(data);
  assert.deepEqual(packet.checks.at(-1),{id,status:'failed',failedChecks:['clear','storage-denied']});
  assert.equal(packet.checks[1].failedChecks,undefined);
  assert.doesNotMatch(JSON.stringify(packet),/private/);
  data.record.rows.at(-1).category='environment';
  assert.deepEqual(reviewEvidence(data).checks.at(-1),{id,status:'unconfirmed'});
});

test('a generated-test result sends only the fixed missed conditions to the reviewer',()=>{
  const data=inputs(['old'],['new']),id='run-time-test-quality';
  data.policy.checks.push({id});
  data.record.rows.push({id,pass:false,category:'implementation',
    failedChecks:['infinite','private message','clear','omitted','omitted','valid-with-fallback','empty-string']});
  const row=reviewEvidence(data).checks.at(-1);
  assert.deepEqual(row,{id,status:'failed',failedChecks:['valid-with-fallback','empty-string','omitted','infinite']});
  data.record.rows.at(-1).category='environment';
  assert.deepEqual(reviewEvidence(data).checks.at(-1),{id,status:'unconfirmed'});
});

test('run list evidence discloses only the failed steps of this inspection in host order',()=>{
  const data=inputs(['before'],['after']),id='project-run-list-browser';
  data.policy.checks.push({id});
  data.record.rows.push({id,pass:false,category:'implementation',
    failedChecks:['transition','clear','private error text','ticking','ticking']});
  assert.deepEqual(reviewEvidence(data).checks.at(-1),{id,status:'failed',failedChecks:['ticking','transition']});
  data.record.rows.at(-1).category='environment';
  assert.deepEqual(reviewEvidence(data).checks.at(-1),{id,status:'unconfirmed'});
});
