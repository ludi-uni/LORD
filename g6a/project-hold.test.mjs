import test from 'node:test';
import assert from 'node:assert/strict';
import {holdGuidance} from './request-ui/orchestration-status.mjs';
import {goalOutcome} from './request-ui/goal-outcome.mjs';

const run={state:'held',goalMode:true,stages:[],acceptance:{state:'pending',checks:[]}};
test('hold guidance uses fixed labels and keeps stale or absent metadata inert',()=>{
  const hold={role:'private role',code:'private text'};
  assert.equal(holdGuidance({...run,state:'completed',hold}),null);
  assert.equal(holdGuidance(run),null);
  const view=holdGuidance({...run,hold});
  assert.equal(view.label,'原因未確認');
  assert.doesNotMatch(JSON.stringify(view),/private/);
  assert.match(view.next,/再送せず/);
});
test('unconfirmed dispatch or inspection keeps the no-replay guidance',()=>{
  const hold={role:'worker',code:'quota'};
  for(const patch of [{stages:[{state:'unknown'}]},{spending:{unresolved:1}}]){
    const row={...run,hold,...patch};
    assert.equal(holdGuidance(row).label,'実装 · 結果未確認');
    assert.match(goalOutcome(row).next,/再送せず/);
  }
  assert.match(goalOutcome({...run,hold,acceptance:{state:'unconfirmed'}}).next,/再送せず/);
  assert.match(goalOutcome({...run,hold:{role:'planner',code:'save-unconfirmed'}}).next,/再送せず.*保存/);
});
test('known causes point to different recovery steps and never claim delivery',()=>{
  for(const [code,match] of [['quota',/利用枠/],['funding',/利用資格/],['approval-changed',/承認/],
    ['context-limit',/ファイル/],['call-limit',/呼び出し回数/],['turn-limit',/レビュー/],['iteration-limit',/未達/],
    ['same-cause-three-times',/繰り返し/],['reply-rejected',/証拠/],['owner',/判断/],['inspection-failed',/不合格/]]){
    const data={...run,hold:{code,role:'reviewer'}};
    assert.match(holdGuidance(data).label,/^レビュー · /);
    const summary=goalOutcome(data);
    assert.match(summary.next,match);
    assert.equal(summary.delivery.count,0);
  }
});
