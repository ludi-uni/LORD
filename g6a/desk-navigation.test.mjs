import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesFilter,projectGroups,readProjectOrder,updateProjectOrder,historyEntries,appendInstruction,excerpt} from './request-ui/desk-navigation.mjs';

const projects=Array.from({length:8},(_,i)=>({id:'p'+i,name:'集計 API '+i,folder:{path:'work/item'+i}}));

test('project and session search normalize full width characters and combine terms',()=>{
  assert.ok(matchesFilter(' ＡＰＩ　集計 ',projects[0].name));
  assert.ok(matchesFilter('相談 ２','相談メモ','session-2'));
  assert.equal(matchesFilter('API 写真','集計 API'),false);
  assert.deepEqual(projectGroups(projects,readProjectOrder(null),'p3 item3').others,[projects[3]]);
});

test('pins and five most recent project ids survive a round trip without retaining names or paths',()=>{
  let order=readProjectOrder(null);
  for(const p of projects)order=updateProjectOrder(order,p.id,'open');
  order=updateProjectOrder(order,'p4','open');
  assert.deepEqual(order.recent,['p4','p7','p6','p5','p3']);
  const stored=JSON.stringify(updateProjectOrder(order,'p4','pin'));
  assert.doesNotMatch(stored,/集計|work/);
  const restored=readProjectOrder(stored),groups=projectGroups(projects,restored,'');
  assert.deepEqual(groups.pinned,[projects[4]]);
  assert.deepEqual(groups.recent.map(p=>p.id),['p7','p6','p5','p3']);
  assert.equal(Object.values(groups).flat().length,projects.length);
  assert.deepEqual(updateProjectOrder(restored,'p4','unpin'),order);
});

test('unavailable projects and invalid stored preferences do not create phantom rows',()=>{
  assert.deepEqual(readProjectOrder('{'),{pinned:[],recent:[]});
  const stored=readProjectOrder('{"pinned":["p1",null,42,"missing","p1"],"recent":["p1","p3"]}');
  const result=projectGroups(projects,stored,'');
  assert.deepEqual(result.pinned,[projects[1]]);
  assert.deepEqual(result.recent,[projects[3]]);
});

test('history searches beyond the visible window and preserves original positions in reverse order',()=>{
  const turns=Array.from({length:21},(_,i)=>({input:'依頼 '+i,reply:i%10===0?'回答の対象':'情報'}));
  assert.deepEqual(historyEntries(turns,'対象').map(row=>row.index),[20,10,0]);
  assert.equal(historyEntries(turns,'依頼 ２０')[0].input,'依頼 20');
  assert.equal(historyEntries(turns,'対象外').length,0);
  assert.match(excerpt('前'.repeat(120)+'目印', '目印'),/目印/);
});

test('reuse appends only the original instruction and leaves existing input intact',()=>{
  const [row]=historyEntries([{input:'  元の指示\n改行',reply:'非対象の回答',references:['ref']}],'元の');
  assert.equal(appendInstruction('書きかけ  ',row.input),'書きかけ  \n  元の指示\n改行');
  assert.equal(appendInstruction('本文\n','次'),'本文\n次');
  assert.equal(appendInstruction('本文',null),'本文');
  assert.equal(appendInstruction('','先頭'),'先頭');
});
