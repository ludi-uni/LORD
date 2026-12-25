import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {trustedProjectFiles} from './trusted-project-files.mjs';
import {openNormalReview,pinNormalReview} from './normal-goal-review.mjs';
import {workspaceOperationLabels as labels,workspaceStage} from './trusted-workspace-stage.mjs';

// With this setting the reviewer receives the bodies in three replies.
// Drafted by a LORD run and corrected before use.
const paths=['src/ui/large.txt','src/ui/small.txt'];
const answer={action:'goal-review',criteria:[{id:'c1',status:'verified',
  evidence:[{kind:'read',path:paths[0],observed:true}]}]};

// 0 means no failure. Otherwise reads fail once that many replies were returned.
function start(t,failAfter=0){
  const root=mkdtempSync(join(tmpdir(),'lord-paged-read-')),project=join(root,'project');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(project,'src','ui'),{recursive:true});
  writeFileSync(join(project,'src','ui','large.txt'),('x'.repeat(99)+'\n').repeat(530));
  writeFileSync(join(project,'src','ui','small.txt'),'ok\n');
  const trusted=trustedProjectFiles(root,'project'),pin=pinNormalReview(trusted,paths,48);
  const session=openNormalReview(trusted,pin),source=session.restrict(trusted);
  const {packet,documents}=session.review(source,1);
  const busy=Object.assign(new Error('EBUSY: resource busy or locked, open'),{code:'EBUSY',syscall:'open'});
  const state={sent:0,replied:0,failedReads:0,commits:[],records:[],busy};
  const files={...source,read(path){
    if(failAfter&&state.replied>=failAfter){state.failedReads++;throw busy;}
    return source.read(path);
  }};
  state.task=workspaceStage({
    prompt:'independently review\nLORD_NORMAL_REVIEW='+JSON.stringify(packet)+'\n',
    role:'reviewer',mode:'read',strictActions:true,turnBudget:3,files,
    normalBatch:{pin,packet,documents,structuredNotes:true,aggregateFacts:true,
      commit(receipt,operations){state.commits.push({receipt,operations});}},
    permission:{operations:[labels.list,labels.read],expires:Date.now()+60_000},
    check:()=>session.confirm(source),record:row=>state.records.push(row),
    invoke:async(input,verify)=>{
      state.sent++;
      verify();
      const reply=state.sent<3?{action:'next',note:'page '+state.sent+' checked',concern:''}:answer;
      state.replied++;
      return JSON.stringify(reply);
    }});
  return state;
}

test('three page review commits once with every page and read operation',async t=>{
  const state=start(t);
  assert.deepEqual(JSON.parse(await state.task),answer);
  assert.equal(state.sent,3);
  assert.equal(state.commits.length,1);
  const {receipt,operations}=state.commits[0];
  const count=action=>operations.filter(row=>row.action===action).length;
  assert.equal(receipt.pages.length,3);
  assert.equal(operations.length,8);
  assert.equal(count('list'),3);
  assert.equal(count('list-complete'),3);
  assert.equal(count('read'),2);
  assert.equal(state.records.length,0);
});

for(const failAfter of [1,2,3])test('read failure after reply '+failAfter+' stops without a commit',async t=>{
  const state=start(t,failAfter);
  await assert.rejects(state.task,error=>{
    assert.equal(error,state.busy);
    assert.equal(error.code,'EBUSY');
    assert.equal(error.syscall,'open');
    return true;
  });
  assert.equal(state.sent,failAfter);
  assert.equal(state.replied,failAfter);
  assert.equal(state.failedReads,1);
  assert.equal(state.commits.length,0);
  assert.equal(state.records.length,0);
});
