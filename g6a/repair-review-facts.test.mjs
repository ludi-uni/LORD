import test from 'node:test';
import assert from 'node:assert/strict';
import {sha256} from './tree-store-v2.mjs';
import {repairReviewBrief} from './repair-review-brief.mjs';

const digest=text=>sha256(Buffer.from(text));
const readOf=(path,content)=>({path,content,digest:digest(content)});
const packet=(files,repair)=>({candidateDigest:'candidate',checks:[{id:'database',status:'passed'}],files,repair:{previousDigest:'previous',files:repair}});
const page=(path,beforeDigest,afterDigest,parts,last)=>({previousDigest:'previous',candidateDigest:'candidate',path,beforeDigest,afterDigest,kind:'edit',parts,last});

test('reports complete per-file facts only from approved keys and authenticated old/current changed bytes',()=>{
  const deleted=`${'x'.repeat(49*1024)}\nTABLE_ID=RX381562 | tail`;
  const beforeB='TABLE_ID=OLD';
  const afterB='TABLE_ID=NEW';
  const a={path:'a',beforeDigest:digest(deleted),afterDigest:digest(''),kind:'edit'};
  const b={path:'b',beforeDigest:digest(beforeB),afterDigest:digest(afterB),kind:'edit'};
  const missing={path:'pending',beforeDigest:'not-used',afterDigest:digest(''),kind:'edit'};
  const split=49*1024+11;
  const pages=[
    page('a',a.beforeDigest,a.afterDigest,[{index:0,line:1,offset:0,length:0,beforeOffset:0,beforeBytes:Buffer.byteLength(deleted),before:deleted.slice(0,split)}],false),
    page('a',a.beforeDigest,a.afterDigest,[{index:0,line:1,offset:0,length:0,beforeOffset:Buffer.byteLength(deleted.slice(0,split)),beforeBytes:Buffer.byteLength(deleted),before:deleted.slice(split)}],true)
  ];
  const repair=[{path:'b',beforeDigest:b.beforeDigest,afterDigest:b.afterDigest,kind:'edit',hunks:[{line:1,offset:0,length:Buffer.byteLength(afterB),before:beforeB}]}];
  const out=repairReviewBrief({packet:packet([a,b,missing],repair),pages,read:path=>path==='a'?readOf('a',''):path==='b'?readOf('b',afterB):null,limit:200000,
    factChecks:[{id:'database',description:'両方の TABLE_ID が一致'}]});
  assert.deepEqual(out.files,[
    {path:'a',complete:true,changeCount:1,deletions:1},
    {path:'b',complete:true,changeCount:1,deletions:0},
    {path:'pending',complete:false,changeCount:null,deletions:null}
  ]);
  assert.deepEqual(out.changes.map(c=>c.hunks[0].ref),['C1.1','C2.1']);
  assert.deepEqual(out.facts,[
    {ref:'C1.1:before:1',path:'a',change:'C1.1',side:'before',key:'TABLE_ID',value:'RX381562'},
    {ref:'C2.1:before:1',path:'b',change:'C2.1',side:'before',key:'TABLE_ID',value:'OLD'},
    {ref:'C2.1:after:1',path:'b',change:'C2.1',side:'after',key:'TABLE_ID',value:'NEW'}
  ]);
  const noKey=repairReviewBrief({packet:packet([a,b,missing],repair),pages,read:path=>path==='a'?readOf('a',''):path==='b'?readOf('b',afterB):null,limit:200000,
    factChecks:[{id:'database',description:'OTHER_ID のみ確認'}]});
  assert.deepEqual(noKey.facts,[]);
});

test('a compact value edit keeps its real key and suffix without collecting context or operators',()=>{
  const before='BUILD_TAG=Rx25; REGION=south;\n',after='BUILD_TAG=Rx55; REGION=south;\n';
  const f={path:'a',beforeDigest:digest(before),afterDigest:digest(after),kind:'edit'};
  const repair=[{...f,hunks:[{line:1,offset:12,length:1,before:'2'}]}];
  const inputs={packet:packet([f],repair),pages:[],read:()=>readOf('a',after),limit:4096,
    factChecks:[{id:'database',description:'Compare BUILD_TAG and REGION.'}]};
  const out=repairReviewBrief(inputs);
  assert.deepEqual(out.facts.map(t=>[t.key,t.value,t.side]),[['BUILD_TAG','Rx25','before'],['BUILD_TAG','Rx55','after']]);
  const old='BUILD_TAG==bad\nBUILD_TAG=>alsoBad\nOTHER_BUILD_TAG=bad\nBUILD_TAG=v1 | valid\n';
  const info={path:'a',beforeDigest:digest(old),afterDigest:digest(''),kind:'edit'};
  const body=packet([info],[{...info,hunks:[{line:1,offset:0,length:0,before:old}]}]);
  const only=repairReviewBrief({...inputs,packet:body,read:()=>readOf('a','')});
  assert.deepEqual(only.facts.map(t=>t.value),['v1']);
});

test('does not make a partial page look like a complete old assignment, and preserves v2 without factChecks',()=>{
  const before='TABLE_ID=RX381562',after='';
  const file={path:'a',beforeDigest:digest(before),afterDigest:digest(after),kind:'edit'};
  const first=page('a',file.beforeDigest,file.afterDigest,[{index:0,line:1,offset:0,length:0,beforeOffset:0,beforeBytes:Buffer.byteLength(before),before:'TABLE_ID=RX'}],false);
  const input={packet:packet([file],[]),pages:[first],read:()=>readOf('a',after),limit:4096};
  const facts=repairReviewBrief({...input,factChecks:[{id:'database',description:'TABLE_ID'}]});
  assert.deepEqual(facts.files,[{path:'a',complete:false,changeCount:null,deletions:null}]);
  assert.deepEqual(facts.facts,[]);
  const plain=repairReviewBrief(input);
  const explicitUndefined=repairReviewBrief({...input,factChecks:undefined});
  assert.equal(JSON.stringify(explicitUndefined),JSON.stringify(plain));
  assert.equal(repairReviewBrief({...input,factChecks:[{id:'unknown',description:'TABLE_ID'}]}),null);
  assert.equal(repairReviewBrief({...input,factChecks:[{id:'database',description:'TABLE_ID'}],limit:20}),null);
});
