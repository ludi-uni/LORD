import test from 'node:test';
import assert from 'node:assert/strict';
import {runBadge,runGroup,runGroups,runMoment,whenText} from './request-ui/run-groups.mjs';

test('a request belongs to one group, and an unapproved one expires at its deadline',()=>{
  const now=1_800_000_000_000;
  assert.equal(runGroup({state:'draft',due:now+1},now),'waiting');
  assert.equal(runGroup({state:'draft',due:now},now),'expired');
  assert.equal(runGroup({state:'draft'},now),'expired');
  for(const state of ['running','held','completed'])assert.equal(runGroup({state},now),state);
  assert.equal(runGroup({state:'approved'},now),'running');
  for(const odd of [undefined,{},{state:'other'}])assert.equal(runBadge(runGroup(odd,now))[1],'状態未記録');
  assert.ok(runGroups.every(([id])=>runBadge(id)[1]!=='状態未記録'));
});

test('a withdrawn run shows its withdrawal, not a stop time nobody recorded',()=>{
  const run={createdAt:1,endedAt:2};
  assert.deepEqual(runMoment({...run,state:'held',revoked:true,hold:{role:'worker',code:'result-unconfirmed'}},true),{verb:'取消',time:2});
  assert.deepEqual(runMoment({...run,state:'held',hold:{role:'worker',code:'call-timeout'}},true),{verb:'停止',time:2});
  assert.deepEqual(runMoment({...run,state:'held'},true),{verb:'停止',time:2});
  assert.deepEqual(runMoment({...run,state:'completed'},true),{verb:'終了',time:2});
  assert.deepEqual(runMoment({createdAt:1,state:'held',revoked:true},true),{verb:'作成',time:1});
  assert.deepEqual(runMoment({...run,state:'held',revoked:true}),{verb:'作成',time:1});
});

test('times read naturally across midnight and years',()=>{
  const now=new Date(2027,0,2,9,30).getTime(),at=(...value)=>whenText(new Date(...value).getTime(),now);
  assert.equal(whenText(now-20_000,now),'たった今');
  assert.equal(at(2027,0,2,9,5),'25分前');
  assert.match(at(2027,0,2,0,10),/^今日 /);
  assert.match(at(2027,0,1,23,50),/^昨日 /);
  assert.match(at(2026,11,25,8,0),/^2026年12月25日 /);
  assert.match(at(2027,0,2,10,0),/10:00/);
  for(const odd of [undefined,NaN,0])assert.equal(whenText(odd,now),'時刻未記録');
});
