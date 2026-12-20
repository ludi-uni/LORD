import assert from 'node:assert/strict';
import test from 'node:test';
import {sha256} from './tree-store-v2.mjs';
import {reviewTestEvidence,planTestReplay} from './review-test-evidence.mjs';

function fixture(){
  const source={"implementation.mjs":'export const value=1;\n',"first.test.mjs":'test one\n',"second.test.mjs":'test two\n'};
  const paths=['implementation.mjs','first.test.mjs','second.test.mjs'];
  const files=paths.map(path=>({path,sha256:sha256(Buffer.from(source[path]))}));
  const candidate={digest:'candidate-v5',files};
  const policy={repairReview:'previous-v5',paths,qualityGroups:[
    {id:'first',steps:[{id:'one'},{id:'two'}],target:{moduleFile:'implementation.mjs',testFile:'first.test.mjs'}},
    {id:'second',steps:[{id:'three'}],target:{moduleFile:'implementation.mjs',testFile:'second.test.mjs'}},
    {id:'also-first',steps:[{id:'four'}],target:{moduleFile:'implementation.mjs',testFile:'first.test.mjs'}}
  ]};
  const brief={truncated:false,files:paths.map(path=>({path,complete:true})),checks:policy.qualityGroups.map(({id})=>({id,status:'passed'})),
    changes:files.map(file=>({path:file.path,afterDigest:file.sha256,hunks:[]}))};
  const pages=[{path:'implementation.mjs',candidateDigest:candidate.digest,last:true}];
  let calls=[];
  const read=path=>{calls.push(path);const content=source[path],digest=files.find(file=>file.path===path)?.sha256;return content===undefined?null:{path,digest,content};};
  return {source,files,candidate,policy,brief,pages,read,calls};
}

function planFixture(){
  const f=fixture(),path=f.policy.paths[1],prefix=Buffer.from('existing\n');
  const tail=Buffer.from("const vectors=[['east',2,3,5],['west',9,4,13]];\n");
  const bytes=Buffer.concat([prefix,tail]),digest=sha256(bytes);
  f.source[path]=bytes.toString();
  f.files[1].sha256=digest;
  f.brief.changes[1].afterDigest=digest;
  f.policy.repairReview='previous-v7';f.policy.baselineDigest='approved';
  f.policy.qualityGroups[0].target.parameters=['x','y'];
  const diff={path,beforeDigest:sha256(prefix),afterDigest:digest,kind:'append',truncated:false,
    hunks:[{before:'',offset:prefix.length,length:tail.length}]};
  f.packet={baselineDigest:'approved',candidateDigest:f.candidate.digest,checks:f.brief.checks,
    files:[diff],repair:{status:'truncated',files:[{path,complete:true,truncated:false}]}};
  f.viewed=new Map([[digest,bytes]]);
  return f;
}

test('v7 selects a table from the approved append independent of step labels, names or reviewer state',()=>{
  const f=planFixture(),plan=planTestReplay(f);
  assert.equal(plan.length,1);
  assert.equal(plan[0].path,f.policy.paths[1]);assert.equal(plan[0].offset,9);
  assert.equal(f.calls.length,0);
  f.policy.qualityGroups[0].steps=[{id:'other1',label:'never send'},{id:'other2',label:'not disclosed'}];
  assert.deepEqual(planTestReplay(f),plan);
  const [shown]=reviewTestEvidence({...f,plannedTests:plan});
  assert.equal(shown.path,plan[0].path);assert.equal(shown.appended.bytes,plan[0].bytes);
  assert.doesNotMatch(JSON.stringify(shown),/never send|other1|not disclosed/);
  assert.deepEqual(reviewTestEvidence(f),[]);
  for(const change of [{offset:0},{digest:'wrong'},{bytes:1},{path:'other'}])
    assert.deepEqual(reviewTestEvidence({...f,plannedTests:[{...plan[0],...change}]}),[]);
});

test('v7 does not plan an appendix on missing coverage, a changed prefix, a partial packet, a failed check or a different table shape',()=>{
  for(const change of [
    f=>{f.packet.repair.status='complete';},f=>{f.packet.repair.files[0].complete=false;},
    f=>{f.packet.repair.files[0].truncated=true;},f=>{f.packet.files[0].beforeDigest='stale';},
    f=>{f.packet.files[0].kind='edit';},f=>{f.packet.files[0].truncated=true;},
    f=>{f.packet.files[0].hunks[0].length++;},f=>{f.packet.checks[0].status='failed';},
    f=>{f.viewed.clear();},f=>{f.viewed.set(f.files[1].sha256,Buffer.from('changed'));},
    f=>{f.policy.qualityGroups[0].target.parameters=['x'];},f=>{f.policy.qualityGroups[0].steps.push({id:'three'});},
    f=>{f.policy.repairReview='previous-v6';}
  ]){
    const f=planFixture();change(f);assert.deepEqual(planTestReplay(f),[]);
  }
});

test('emits only eligible registered tests in policy path and group order',()=>{
  const f=fixture();
  assert.deepEqual(reviewTestEvidence(f),[
    {path:'first.test.mjs',digest:f.files[1].sha256,checks:[{id:'first',passedSteps:2},{id:'also-first',passedSteps:1}]},
    {path:'second.test.mjs',digest:f.files[2].sha256,checks:[{id:'second',passedSteps:1}]}
  ]);
  assert.deepEqual(f.calls,['first.test.mjs','second.test.mjs']);
});

test('fails closed for prior versions, incomplete material, stale versions and repair-page test subjects',()=>{
  const cases=[f=>({...f,policy:{...f.policy,repairReview:'previous-v4'}}),
    f=>({...f,brief:{...f.brief,truncated:true}}),
    f=>({...f,pages:[{...f.pages[0],last:false}]}),
    f=>({...f,pages:[{...f.pages[0],candidateDigest:'other'}]}),
    f=>({...f,brief:{...f.brief,changes:f.brief.changes.map(c=>c.path==='implementation.mjs'?{...c,unread:true}:c)}}),
    f=>({...f,brief:{...f.brief,changes:f.brief.changes.slice(1)}}),
    f=>({...f,brief:{...f.brief,files:f.brief.files.map(file=>file.path==='second.test.mjs'?{...file,complete:false}:file)}})];
  for(const make of cases){const f=fixture();assert.deepEqual(reviewTestEvidence(make(f)),[]);}
  const repaired=fixture();
  assert.deepEqual(reviewTestEvidence({...repaired,pages:[...repaired.pages,{path:'first.test.mjs',candidateDigest:repaired.candidate.digest,last:true}]}).map(row=>row.path),['second.test.mjs']);
  const failed=fixture();
  assert.deepEqual(reviewTestEvidence({...failed,brief:{...failed.brief,checks:failed.brief.checks.map(c=>c.id==='second'?{...c,status:'failed'}:c)}}).map(row=>row.path),['first.test.mjs']);
});

test('v6 requires the exact approved prefix and the complete UTF-8 tail in either diff encoding',()=>{
  const f=fixture(),prefix='test ',text='one\n',name='first.test.mjs';
  const policy={...f.policy,repairReview:'previous-v6',baselineDigest:'approved'};
  const row={path:name,kind:'append',truncated:false,beforeDigest:sha256(Buffer.from(prefix)),afterDigest:f.files[1].sha256};
  const input=change=>({...f,policy,packet:{candidateDigest:f.candidate.digest,baselineDigest:'approved',files:[change]}});
  const compact={...row,hunks:[{offset:5,length:4,before:''}]};
  const full={...row,unchangedPrefixBytes:5,unchangedSuffixBytes:0,afterBytes:4,beforeChanged:''};
  for(const change of [compact,full]){
    const [one,two]=reviewTestEvidence(input(change));
    assert.deepEqual(one.appended,{offset:5,bytes:4,text});assert(!two.appended);
  }
  for(const change of [{...compact,kind:'edit'},{...compact,hunks:[{offset:5,length:3,before:''}]},
    {...compact,truncated:true},{...compact,beforeDigest:'wrong'},{...full,afterDigest:'wrong'},
    {...full,unchangedSuffixBytes:2},{...full,beforeChanged:'edit'}]){
    const [one]=reviewTestEvidence(input(change));assert(!one.appended);assert.equal(one.path,name);
  }
  const bad=input(compact);bad.packet.baselineDigest='other';assert(!reviewTestEvidence(bad)[0].appended);
  const stale=input(compact);stale.packet.candidateDigest='other';assert(!reviewTestEvidence(stale)[0].appended);
});

test('a missing result or a failure in any group suppresses the entire affected test reminder',()=>{
  const f=fixture();
  const other={path:'second.test.mjs',digest:f.files[2].sha256,checks:[{id:'second',passedSteps:1}]};
  for(const status of ['failed','unconfirmed',undefined]){
    const checks=f.brief.checks.flatMap(t=>t.id!=='also-first'?[t]:status?[{...t,status}]:[]);
    assert.deepEqual(reviewTestEvidence({...f,brief:{...f.brief,checks}}),[other]);
  }
  for(const steps of [[],[{id:'x'},{id:'x'}],[null]]){
    const groups=f.policy.qualityGroups.map((q,i)=>i? q:{...q,steps});
    assert.deepEqual(reviewTestEvidence({...f,policy:{...f.policy,qualityGroups:groups}}),[]);
  }
  const changes=f.brief.changes.map(t=>({...t,hunks:[{prior:{complete:false},current:{text:'other'}}]}));
  assert.deepEqual(reviewTestEvidence({...f,brief:{...f.brief,changes}}),[]);
});

test('does not leak underlying data or credit a malformed, unapproved or partial test read',()=>{
  const f=fixture();
  const unapproved={...f.policy,qualityGroups:[...f.policy.qualityGroups,{id:'outside',steps:[],target:{moduleFile:'implementation.mjs',testFile:'private.test.mjs'}}]};
  assert.deepEqual(reviewTestEvidence({...f,policy:unapproved}),[]);
  const result=reviewTestEvidence({...f,read:path=>path==='first.test.mjs'?{path,digest:f.files[1].sha256,content:'wrong'}:f.read(path)});
  assert.deepEqual(result,[{path:'second.test.mjs',digest:f.files[2].sha256,checks:[{id:'second',passedSteps:1}]}]);
  assert.doesNotMatch(JSON.stringify(result),/test one|test two|implementation|suggested|raw|label|code/);
});
