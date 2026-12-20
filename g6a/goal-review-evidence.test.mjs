import test from 'node:test';
import assert from 'node:assert/strict';
import {manifest,sha256} from './tree-store-v2.mjs';
import {repairReviewPages,reviewEvidence} from './goal-review-evidence.mjs';
import {reviewEvidencePrompt} from './goal-stage-prompt.mjs';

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
  return {baseline,candidate,store,policy,record,snapshot:files};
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

function restoreRepairPages(candidate,pages){
  const hunks=new Map();
  for(const {parts} of pages)for(const part of parts){
    const hunk=hunks.get(part.index)??{...part,before:''};
    hunk.before+=part.before;
    hunks.set(part.index,hunk);
  }
  return restoreCandidate(candidate,[...hunks.values()].sort((a,b)=>a.index-b.index));
}

test('repair pages are bounded, ordered compact deltas that restore requested files',()=>{
  const before=['alpha old\nbridge\nomega old\n','delete 😀\n'.repeat(8000),'same'],after=['alpha new\nbridge\nomega new\n','', 'same'];
  const data=inputs(before,after);
  const pages=[...repairReviewPages({previousCandidate:data.baseline,candidate:data.candidate,store:data.store,paths:['0.txt','1.txt','2.txt']})];
  assert.deepEqual([...new Set(pages.map(page=>page.path))],['0.txt','1.txt','2.txt']);
  assert.ok(pages.every(page=>Buffer.byteLength(JSON.stringify(page))<=48*1024));
  assert.equal(pages.find(page=>page.path==='0.txt').parts.length,2);
  for(const path of ['0.txt','1.txt','2.txt']){
    const filePages=pages.filter(page=>page.path===path);
    assert.equal(filePages.filter(page=>page.last).length,1);
    assert.equal(filePages.at(-1).last,true);
  }
  assert.equal(restoreRepairPages(after[0],pages.filter(page=>page.path==='0.txt')),before[0]);
  assert.equal(restoreRepairPages(after[1],pages.filter(page=>page.path==='1.txt')),before[1]);
  assert.deepEqual(pages.at(-1).parts,[]);
  assert.doesNotMatch(JSON.stringify(pages),/alpha new|private/);
});

test('repair pages preserve UTF-8 boundaries and empty-before append parts',()=>{
  const data=inputs(['start'],['start'+ '😇'.repeat(12000)]);
  const pages=[...repairReviewPages({previousCandidate:data.baseline,candidate:data.candidate,store:data.store,paths:['0.txt']})];
  assert.ok(pages.length===1);
  assert.deepEqual(pages[0].parts,[{index:0,line:1,offset:5,length:48000,beforeOffset:0,beforeBytes:0,before:''}]);
  assert.equal(pages[0].last,true);
  assert.ok(Buffer.byteLength(JSON.stringify(pages[0]))<=48*1024);
  const deletion=inputs(['😀'.repeat(20000)],['']);
  const deleted=[...repairReviewPages({previousCandidate:deletion.baseline,candidate:deletion.candidate,store:deletion.store,paths:['0.txt']})];
  assert.ok(deleted.every(page=>page.parts.every(part=>!part.before.includes('\uFFFD'))));
  assert.equal(restoreRepairPages('',deleted),'😀'.repeat(20000));
});

test('many small hunks and escaped text share bounded repair pages',()=>{
  const body=value=>Array.from({length:1400},(_,i)=>'// block '+i+'\n'+value+' '+i+'\n').join('');
  const before=body('前😀"\t\\'),after=body('後💡');
  const data=inputs([before],[after]);
  const options={previousCandidate:data.baseline,candidate:data.candidate,store:data.store,paths:['0.txt']};
  const pages=[...repairReviewPages(options)];
  assert.ok(pages.length>1&&pages.length<12);
  assert.ok(pages.every(page=>Buffer.byteLength(JSON.stringify(page))<=49152));
  assert.deepEqual(pages,[...repairReviewPages(options)]);
  assert.equal(restoreRepairPages(after,pages),before);
});

test('repair pages reject noncanonical manifests and paths outside ordered approved subsets',()=>{
  const data=inputs(['one','two'],['ONE','TWO']);
  const call=paths=>[...repairReviewPages({previousCandidate:data.baseline,candidate:data.candidate,store:data.store,paths})];
  for(const paths of [['0.txt','0.txt'],['1.txt','0.txt'],['other.txt'],{}])
    assert.throws(()=>call(paths),/scope/);
  assert.throws(()=>[...repairReviewPages({previousCandidate:{...data.baseline,digest:'0'.repeat(64)},candidate:data.candidate,store:data.store,paths:['0.txt']})],/manifest/);
  const changedMode=manifest(data.candidate.files.map(file=>({...file,mode:'100755'})),data.store.limits);
  assert.throws(()=>[...repairReviewPages({previousCandidate:data.baseline,candidate:changedMode,store:data.store,paths:['0.txt']})],/scope/);
});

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

test('case-specific review discloses missed IDs only inside their own registered group',()=>{
  const data=inputs(['old'],['new']);
  data.policy.qualityGroups=['bounds','pairs'].map(id=>({id,steps:[{id:id+'-only',label:'公開項目名'},{id:'same',label:'同名'}]}));
  for(const {id}of data.policy.qualityGroups){
    data.policy.checks.push({id});
    data.record.rows.push({id,category:'implementation',pass:false,
      failedChecks:['same','bounds-only','hidden message','pairs-only','same']});
  }
  const packet=reviewEvidence(data);
  assert.deepEqual(packet.checks.slice(-2).map(x=>x.failedChecks),[['bounds-only','same'],['pairs-only','same']]);
  assert.doesNotMatch(JSON.stringify(packet),/hidden message|公開項目名/);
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

test('repair review preserves cumulative evidence when only metadata or no repair marker fits',()=>{
  for(const compact of [false,true]){
    // Use a deletion with a tunable byte count in the cumulative delta.
    const build=n=>{
      const data=inputs(['a'.repeat(n)],['b']);
      data.record.iteration=2;
      return {...data,compact,previousCandidate:data.snapshot(['c'.repeat(5000)])};
    };
    const size=p=>Buffer.byteLength(JSON.stringify(p));
    const probe=build(40000);
    const space=49152-size(reviewEvidence({...probe,previousCandidate:undefined}));
    for(const spare of [1200,190,0]){
      const data=build(40000+space-spare);
      const cumulative=reviewEvidence({...data,previousCandidate:undefined});
      assert.equal(size(cumulative),49152-spare);
      const packet=reviewEvidence(data),{repair,...original}=packet;
      assert.deepEqual(original,cumulative);
      assert(size(packet)<=49152);
      assert.equal(original.files[0].truncated,false);
      if(spare===0)assert.equal(repair,undefined);
      else{
        assert.equal(repair.status,'truncated');
        assert.equal(repair.previousDigest,data.previousCandidate.digest);
        if(spare===190)assert.equal(repair.files,undefined);
        else assert.equal(repair.files[0].truncated,true);
      }
      const prompt=reviewEvidencePrompt(packet,compact,true);
      assert.match(prompt,/省略/);assert.match(prompt,/unverifiable/);
      assert.doesNotMatch(prompt,/ccccc|private/);
    }
  }
});

test('prior candidate delta includes restored files and leaves cumulative evidence byte-identical',()=>{
  const data=inputs(['base one\n','base two\n','unchanged\n'],['current one\n','base two\n','unchanged\n']);
  const legacy=JSON.stringify(reviewEvidence(data));
  assert.equal(JSON.stringify(reviewEvidence({...data,previousCandidate:undefined})),legacy);
  data.previousCandidate=data.snapshot(['prior one\n','prior two\n','unchanged\n']);
  data.record.iteration=2;
  const {repair,...cumulative}=reviewEvidence(data);
  assert.equal(JSON.stringify(cumulative),legacy);
  assert.equal(repair.previousIteration,1);
  assert.equal(repair.previousDigest,data.previousCandidate.digest);
  assert.equal(repair.status,'complete');
  assert.deepEqual(repair.files.map(({path,kind})=>({path,kind})),[
    {path:'0.txt',kind:'edit'},{path:'1.txt',kind:'edit'},{path:'2.txt',kind:'unchanged'}
  ]);
  assert.equal(repair.files[1].beforeChanged,'prior');
  assert.equal(repair.files[1].afterChanged,'base');
});

test('compact prior repair marks current UTF-8 hunk lines without repeating candidate text',()=>{
  const before='first 😀\nsecond\nthird\n';
  const current='first 😇\nsecond\nlast\n';
  const data=inputs([before],[current]);
  data.previousCandidate=data.snapshot(['first old\nsecond\nthird\n']);
  data.record.iteration=3;
  const file=reviewEvidence({...data,compact:true}).repair.files[0];
  assert.equal(file.kind,'edit');
  assert.deepEqual(file.hunks.map(({line,before})=>({line,before})),[{line:1,before:'old'},{line:3,before:'third'}]);
  assert.doesNotMatch(JSON.stringify(file),/😇|last/);
});

test('prior repair truncates its own text before metadata and rejects incompatible prior manifests',()=>{
  const data=inputs(['base'],['current']);
  data.previousCandidate=data.snapshot(['prior '.repeat(9000)]);
  data.record.iteration=2;
  const out=reviewEvidence(data);
  assert.ok(Buffer.byteLength(JSON.stringify(out))<=49152);
  assert.equal(out.repair.status,'truncated');
  assert.equal(out.repair.files[0].truncated,true);
  assert.equal(out.repair.files[0].beforeChanged,undefined);
  for(const invalid of [
    {...data.previousCandidate,digest:'0'.repeat(64)},
    data.snapshot(['other','extra']),
    manifest(data.previousCandidate.files.map(file=>({...file,mode:'100755'})),data.store.limits)
  ]) assert.throws(()=>reviewEvidence({...data,previousCandidate:invalid}),/scope|manifest/);
  assert.throws(()=>reviewEvidence({...data,record:{...data.record,iteration:1}}),/scope/);
});
