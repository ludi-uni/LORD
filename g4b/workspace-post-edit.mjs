import assert from 'node:assert/strict';
import {diff,sum} from './workspace-tree.mjs';
import {boundNodeTests} from './workspace-node-test.mjs';

// After collection only. No dispatch, reservation, release, verification or
// delivery here. The caller keeps lifecycle ownership and independently verifies
// the exact returned candidate before trying to register it for delivery.
export async function checkWorkspaceCandidate({before,files,scope,config,repairLimit,writer,deadline,contractArtifacts=false}, {test,review,repair}){
  assert.ok(Object.hasOwn(config??{},'profile')&&Number.isSafeInteger(repairLimit)&&repairLimit>=0&&typeof writer==='string'&&writer.length);
  const initial=structuredClone(files), baseline=structuredClone(before), allowed=structuredClone(scope), tests=structuredClone(config);
  let attempt=0;
  const checkTime=()=>assert.ok(Date.now()<deadline,'work deadline');
  for(let current=initial;;){
    checkTime();
    const candidate=diff(baseline,current,allowed,{contractArtifacts}),treeDigest=sum(current);
    if(!contractArtifacts||tests.profile==='node-test-v1')boundNodeTests(tests,current);
    const result=await test(structuredClone(current),structuredClone(tests),deadline);
    checkTime();assert.equal(result.treeDigest,treeDigest,'test evidence does not match candidate');
    assert.equal(result.profile,tests.profile,'test profile mismatch');
    assert.ok(result.pass===true||result.reason==='tests-not-passed','test outcome unconfirmed');
    const reply=await review({digest:candidate.digest,changes:structuredClone(candidate.changes),test:structuredClone(result)},deadline);
    checkTime();
    assert.ok(reply?.normal===true&&reply.closed===true&&typeof reply.reviewer==='string'&&reply.reviewer.length&&reply.reviewer!==writer,'review terminal/independence not proved');
    assert.equal(reply.digest,candidate.digest,'stale review');
    assert.ok(['accept','revise'].includes(reply.verdict)&&Array.isArray(reply.findings)&&reply.findings.length<=8&&reply.findings.every(f=>typeof f==='string'&&f.length>0&&f.length<=240),'invalid review');
    if(result.pass&&reply.verdict==='accept')return {files:current,candidate,test:result,review:reply,repairs:attempt};
    assert.ok(attempt<repairLimit&&typeof repair==='function','candidate requires further work');
    assert.ok(reply.verdict!=='revise'||reply.findings.length,'revision without evidence');
    attempt++;
    const changed=await repair({digest:candidate.digest,findings:[...reply.findings],test:structuredClone(result)},deadline);
    checkTime();assert.ok(changed?.normal===true&&changed.closed===true,'repair termination unconfirmed');
    assert.equal(changed.parent,candidate.digest,'repair parent mismatch');
    current=structuredClone(changed.files);
    assert.notEqual(sum(current),treeDigest,'empty repair');
  }
}
