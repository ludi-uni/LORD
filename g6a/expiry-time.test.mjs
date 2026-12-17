import assert from 'node:assert/strict';
import test from 'node:test';
import {formatRemainingTime,nextExpiryUpdateDelay,remainingSeconds,validExpiryTime} from './request-ui/expiry-time.mjs';

test('expiry time accepts only valid positive millisecond deadlines',()=>{
  assert.equal(validExpiryTime(1),true);
  for(const value of [0,-1,1.5,NaN,Infinity,'1',null])assert.equal(validExpiryTime(value),false);
});

test('remaining time reaches expiry without becoming negative',()=>{
  assert.equal(remainingSeconds(10_001,10_000),1);
  assert.equal(remainingSeconds(10_000,10_000),0);
  assert.equal(remainingSeconds(9_999,10_000),0);
  assert.equal(remainingSeconds('invalid',10_000),null);
});

test('Japanese expiry labels show live seconds only below one minute',()=>{
  assert.equal(formatRemainingTime(59_001,0),'残り 60秒');
  assert.equal(formatRemainingTime(59_000,0),'残り 59秒');
  assert.equal(formatRemainingTime(60_000,0),'残り 1分');
  assert.equal(formatRemainingTime(3_600_000,0),'残り 1時間');
  assert.equal(formatRemainingTime(90_000_000,0),'残り 1日 1時間');
  assert.equal(formatRemainingTime(0,0),null);
  assert.equal(formatRemainingTime(10_000,10_000),'期限切れ');
});

test('countdown schedules one-second refreshes only while unexpired',()=>{
  assert.equal(nextExpiryUpdateDelay(10_500,10_000),500);
  assert.equal(nextExpiryUpdateDelay(70_000,10_000),1000);
  assert.equal(nextExpiryUpdateDelay(10_000,10_000),null);
  assert.equal(nextExpiryUpdateDelay('invalid',10_000),null);
});

test('only drafts with a valid future deadline show a countdown',async()=>{
  const {draftDeadline}=await import("./request-ui/expiry-time.mjs");
  const now=10_000;
  assert.deepEqual(draftDeadline('draft',now+1,now),{label:'承認待ち',showCountdown:true});
  assert.deepEqual(draftDeadline('draft',now,now),{label:'期限切れ',showCountdown:false});
  assert.deepEqual(draftDeadline('draft',now-1,now),{label:'期限切れ',showCountdown:false});
  assert.deepEqual(draftDeadline('draft','10001',now),{label:'期限を確認できません',showCountdown:false});
  assert.equal(draftDeadline('running',now+1,now),null);
  assert.equal(draftDeadline('completed',null,now),null);
});
