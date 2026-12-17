import assert from 'node:assert/strict';
import test from 'node:test';
import {workspaceStage,workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';

async function budget({sizes,focused=false,remaining,write,turns}){
  const texts=sizes.map(n=>'a'.repeat(n)),paths=texts.map((_,i)=>i+'.mjs');
  const trace=[],ops=[];
  const files={
    read(path){const content=texts[paths.indexOf(path)];return {path,content,digest:sha256(content)};},
    applyChange({path,content,before}){
      assert.equal(before,files.read(path).digest);
      texts[paths.indexOf(path)]=content;
      return {path,digest:sha256(content),created:false};
    }
  };
  const permission={operations:[labels.read,labels.list,labels.write,labels.mkdir],expires:Date.now()+60000};
  await workspaceStage({prompt:'test',role:'worker',mode:'edit',files,strictActions:true,
    turnBudget:Math.ceil(remaining*2/3),registeredPath:paths[0],permission,
    reviewReservation:{paths,remaining,focused},check:()=>{},record:op=>ops.push(op),
    invoke:async input=>{
      trace.push(Number(input.match(/呼び出し \d+\/(\d+)/)[1]));
      const path=paths[0];
      if(write&&trace.length===1)return JSON.stringify({action:'read',path,offset:0});
      if(write&&trace.length===2)return JSON.stringify({action:'write',path,before:files.read(path).digest,content:write});
      if(turns&&trace.length<trace[0])return JSON.stringify({action:'read',path,offset:0});
      return JSON.stringify({action:'done',output:'ok'});
    }});
  return {trace,ops};
}

test('R04 repair reserves five page reads and one verdict out of fourteen remaining calls',async()=>{
  const result=await budget({sizes:[2228,1032,26423],remaining:14,turns:true});
  assert.equal(result.trace.length,8);
  assert.ok(result.trace.every(n=>n===8));
  assert.equal(result.ops.length,7);
});
test('R07 reserves one read per nonempty page, one for an empty file and a final verdict',async()=>{
  for(const focused of [false,true]){
    const {trace}=await budget({sizes:[111810,99486,12000,1,0,5000],remaining:62,focused});
    assert.equal(trace[0],38);
  }
});
test('a small focused review still fits one call and other stages keep their normal share',async()=>{
  assert.deepEqual((await budget({sizes:[2228,1032,26423],remaining:14,focused:true})).trace,[10]);
  assert.deepEqual((await budget({sizes:[12000],remaining:30})).trace,[20]);
});
test('growing the edited file updates the outstanding page allowance without increasing the grant',async()=>{
  const {trace}=await budget({sizes:[8000,12000,12001],remaining:14,write:'z'.repeat(24001)});
  assert.deepEqual(trace,[9,9,7]);
});
test('an explicit review that cannot fit stops before the worker contacts the model',async()=>{
  await assert.rejects(budget({sizes:[12000,12001,12001],remaining:6}),error=>error.code==='turn-budget-exhausted');
});
