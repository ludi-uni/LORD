import test from 'node:test';
import assert from 'node:assert/strict';
import {goalOutcome} from './request-ui/goal-outcome.mjs';

const policy={paths:['cli.mjs'],checks:[{id:'json',description:'JSON 値'}]};
const run={goalMode:true,state:'completed',folderAccess:'edit',stages:[{role:'worker',state:'verified'}]};
test('a completed review is not a delivery and edit mode warns about direct changes',()=>{
  const summary=goalOutcome(run);
  assert.match(summary.status,/レビュー完了/);
  assert.match(summary.status,/独立検収.*なし/);
  assert.match(summary.target,/直接/);
  assert.doesNotMatch(summary.status,/納品済み/);
  assert.equal(goalOutcome({state:'completed',goalMode:false}),null);
});
test('delivery requires matching evidence, a completed job and an Inbox receipt',()=>{
  const acceptance={...policy,state:'passed',record:{iteration:1,rows:[{id:'json',pass:true}]}};
  assert.match(goalOutcome({...run,acceptance}).status,/納品未確認/);
  acceptance.delivered=true;
  assert.match(goalOutcome({...run,acceptance}).status,/Inbox に納品済み/);
  assert.doesNotMatch(goalOutcome({...run,state:'held',acceptance}).status,/納品済み/);
  assert.match(goalOutcome({...run,acceptance:{...acceptance,state:'invalid'}}).status,/照合できません/);
});
test('hold guidance separates a missing result from a rejected condition and preserved prior evidence',()=>{
  const held={...run,state:'held',acceptance:{...policy,state:'failed',record:{iteration:2,rows:[{id:'json',pass:false,category:'implementation'}]}}};
  const summary=goalOutcome(held);
  assert.match(summary.status,/第2周/);
  assert.equal(summary.checks[0].label,'不合格');
  assert.match(summary.next,/未達/);
  assert.match(goalOutcome({...held,stages:[{state:'unknown'}]}).next,/再送せず/);
  assert.match(goalOutcome({...held,revoked:true}).next,/取り消/);
});

test('calibration and inspector errors never look like failed work or a delivered item',()=>{
  const id='run-time-test-quality';
  const acceptance={checks:[{id}],version:2,calibrationRequired:true,state:'pending',calibration:{state:'pending'}};
  assert.match(goalOutcome({...run,state:'draft',acceptance}).status,/事前校正/);
  const active=goalOutcome({...run,state:'running',acceptance});
  assert.match(active.delivery.detail,/事前校正/);
  assert.equal(active.checkSummary,'');
  const held=calibration=>goalOutcome({...run,state:'held',acceptance:{...acceptance,state:'unconfirmed',calibration}});
  const mismatch=held({state:'failed',category:'acceptance-plan'});
  assert.equal(mismatch.delivery.count,0);
  assert.match(mismatch.next,/検査器/);
  assert.equal(mismatch.checks[0].label,'未検査');
  assert.match(held({state:'failed',category:'environment'}).next,/検査環境/);
  assert.match(held({state:'failed',category:'unknown'}).next,/再送せず/);
  for(const [issue,reason] of [['tests-invalid',/追加テスト/],['candidate-failed',/候補の実装/],
    ['mutation-invalid',/検査器/],['environment',/検査環境/]]){
    const category=issue==='environment'?issue:issue==='mutation-invalid'?'acceptance-plan':'implementation';
    const assessment=goalOutcome({...run,state:'held',acceptance:{...acceptance,calibration:{state:'passed'},
      state:category==='implementation'?'failed':'unconfirmed',
      record:{iteration:1,rows:[{id,pass:false,category,issue}]}}});
    assert.match(assessment.checks[0].label,reason);
    assert.equal(assessment.delivery.count,0);
  }
});

test('function check interruptions direct the owner to the checker and never report a rejected implementation',()=>{
  const id='price',functionChecks=[{id,moduleFile:'price.mjs',exportName:'price',count:4}];
  for(const [category,message] of [['acceptance-plan',/検査器/],['environment',/検査環境/],['unknown',/再送せず/]]){
    const result=goalOutcome({...run,state:'held',acceptance:{...policy,checks:[{id}],functionChecks,state:'unconfirmed',
      calibration:{state:'passed'},record:{iteration:1,rows:[{id,pass:false,category}]}}});
    assert.match(result.next,message);
    assert.match(result.checks[0].label,/確認不能/);
    assert.equal(result.delivery.count,0);
  }
});

test('a later quality group with a checker anomaly takes precedence over missing coverage',()=>{
  const checks=[{id:'bounds'},{id:'pairs'}],qualityGroups=checks.map(({id})=>({id,steps:[{id:'same',label:id}]}));
  const report={...run,state:'held',acceptance:{...policy,qualityGroups,checks,state:'unconfirmed',record:{iteration:1,
    rows:[{id:'bounds',pass:false,category:'implementation',failedChecks:['same']},
      {id:'pairs',pass:false,category:'acceptance-plan',issue:'mutation-invalid'}]}}};
  const result=goalOutcome(report);
  assert.match(result.checks[0].label,/bounds/);
  assert.match(result.checks[1].label,/検査器/);
  assert.match(result.next,/検査器/);
  assert.equal(result.delivery.count,0);
});

test('registered v2 explains pre-review checks and distinguishes passing checks from an Inbox delivery',()=>{
  const acceptance={...policy,version:2,state:'pending'};
  const draft=goalOutcome({...run,state:'draft',acceptance});
  assert.match(draft.status,/独立検査.*レビュー/);
  assert.doesNotMatch(draft.status,/レビュー後/);
  const checked={...acceptance,state:'checked',record:{iteration:1,rows:[{id:'json',pass:true}]}};
  for(const state of ['running','held']){
    const result=goalOutcome({...run,state,acceptance:checked});
    assert.match(result.status,/第1周.*独立検査.*合格.*未納品/);
    assert.doesNotMatch(result.status,/納品済み|結果未確定/);
  }
  assert.match(goalOutcome({...run,state:'draft',acceptance:{...acceptance,version:1}}).status,/レビュー後/);
});

test('run list inspection failures name only recognized deadline checks',()=>{
  const id='project-run-list-browser';
  const record={iteration:1,rows:[{id,pass:false,category:'implementation',failedChecks:['future','clear','transition','untrusted']}]};
  const outcome=goalOutcome({...run,state:'held',acceptance:{state:'failed',checks:[{id}],record}});
  assert.match(outcome.checks[0].label,/不合格.*残り時間.*期限切れへの切り替え/);
  assert.doesNotMatch(outcome.checks[0].label,/一括削除|clear|untrusted/);
});

test('generated-test quality counts one inspection and labels only recognized missed cases',()=>{
  const id='run-time-test-quality';
  const row={id,pass:false,category:'implementation',failedChecks:['infinite','private','empty-string','clear']};
  const acceptance={state:'failed',checks:[{id}],record:{iteration:1,rows:[row]}};
  const outcome=goalOutcome({...run,state:'held',acceptance});
  assert.match(outcome.checks[0].label,/不合格.*空文字.*無限/);
  assert.doesNotMatch(outcome.checks[0].label,/private|clear/);
  assert.equal(outcome.checks.length,1);
  acceptance.state='invalid';
  assert.equal(goalOutcome({...run,state:'held',acceptance}).checks[0].label,'確認不能');
});

test('web failures name affected behaviors and invalid evidence never shows a pass',()=>{
  const check={id:'project-directory-browser',description:'画面検査'};
  const row={id:check.id,pass:false,category:'implementation',
    failedChecks:['clear','storage-denied','untrusted-value']};
  const acceptance={state:'failed',checks:[check],record:{iteration:1,rows:[row]}};
  const outcome=goalOutcome({...run,state:'held',acceptance});
  assert.match(outcome.checks[0].label,/不合格.*一括削除.*取得拒否/);
  assert.doesNotMatch(outcome.checks[0].label,/untrusted-value/);
  row.pass=true;
  acceptance.state='invalid';
  assert.equal(goalOutcome({...run,acceptance}).checks[0].label,'確認不能');
});

test('the receipt explains delivery for this round without treating an unmatched result as delivered',()=>{
  const acceptance={...policy,state:'passed',record:{iteration:2,rows:[{id:'json',pass:true}]}};
  const result=(delivered,receiptState)=>goalOutcome({...run,acceptance:{...acceptance,delivered,receiptState}});
  const match=result(true,'matched');
  assert.match(match.status,/第2周.*独立検収.*合格.*Inbox に納品済み.*受領記録.*一致/);
  assert.equal(match.checkSummary,'1項目中1項目合格');
  assert.equal(match.next,'');
  assert.match(result(false,'missing').status,/納品未確認.*受領記録が見つかりません/);
  assert.match(result(false,'mismatch').status,/納品未確認.*受領記録.*一致しません/);
  for(const [delivered,receipt] of [[true,'missing'],[true,'mismatch'],[false,'matched'],['true','matched'],[true,'unknown'],[false,undefined]]){
    const outcome=result(delivered,receipt);
    assert.match(outcome.status,/納品未確認/);
    assert.doesNotMatch(outcome.status,/納品済み/);
    assert.match(outcome.next,/再取得/);
  }
  // An older server may only provide the verified boolean.
  assert.match(result(true,undefined).status,/Inbox に納品済み/);
});

test('counts follow registered checks rather than review votes, duplicate rows or previous rounds',()=>{
  const checks=['json','text','file','other'].map(id=>({id,description:id}));
  const record={iteration:2,rows:[{id:'json',pass:true},{id:'text',pass:false,category:'implementation'},
    {id:'file',pass:false,category:'unknown'},{id:'extra',pass:true},{id:'json',pass:true}]};
  const acceptance={checks,state:'failed',record};
  const held={...run,state:'held',goalProgress:{iteration:3,criteria:checks.map(c=>({...c,status:'verified'}))},acceptance};
  const summary=goalOutcome(held);
  assert.equal(summary.checkSummary,'4項目中1項目合格、不合格1項目、確認不能1項目、未検査1項目');
  assert.deepEqual(summary.checkParts,['1 / 4 項目 合格','不合格 1項目','確認不能 1項目','未検査 1項目']);
  assert.deepEqual(summary.checks.filter(c=>c.needsAttention).map(c=>c.id),['text','file','other']);
  assert.match(summary.status,/第2周.*不合格.*未納品/);
  assert.match(summary.next,/未達/);
  const invalid=goalOutcome({...run,acceptance:{...acceptance,state:'invalid',delivered:true,receiptState:'matched'}});
  assert.equal(invalid.checkSummary,'');
  assert.deepEqual(invalid.checkParts,[]);
  assert.ok(invalid.checks.every(c=>c.label==='確認不能'));
  assert.doesNotMatch(invalid.status,/合格|納品済み/);
  const lost=goalOutcome({...run,acceptance:{checks,state:'passed',delivered:true,receiptState:'matched'}});
  assert.match(lost.status,/照合できません/);
  assert.equal(lost.delivered,false);
  assert.equal(lost.checkSummary,'');
  assert.deepEqual(lost.checkParts,[]);
  for(const state of ['running','held','draft']){
    const pending=goalOutcome({...run,state,acceptance:{checks,state:'pending'}});
    assert.equal(pending.checkSummary,'');
    if(state!=='draft')assert.match(pending.status,/未納品/);
    assert.doesNotMatch(pending.status,/合格|納品済み/);
  }
});

test('review-pending and uncertain runs keep the independent counts and no delivery claim',()=>{
  const acceptance={...policy,state:'checked',record:{iteration:2,rows:[{id:'json',pass:true}]}};
  const checked=goalOutcome({...run,state:'running',acceptance});
  assert.equal(checked.checkSummary,'1項目中1項目合格');
  assert.match(checked.status,/第2周.*検査.*合格.*未納品/);
  const unknown=goalOutcome({...run,state:'held',acceptance:{...acceptance,state:'unconfirmed',
    record:{iteration:2,rows:[{id:'json',pass:false,category:'unknown'}]}}});
  assert.equal(unknown.checkSummary,'1項目中0項目合格、確認不能1項目');
  assert.match(unknown.status,/結果未確定.*未納品/);
  assert.match(unknown.next,/再送せず/);
});

test('Inbox delivery counts one receipt, not approved checks, revisions, files or reviews',()=>{
  const checks=[...policy.checks,{id:'scope',description:'変更範囲'}];
  const record={iteration:3,rows:checks.map(c=>({id:c.id,pass:true})),changes:[{},{}]};
  const acceptance={...policy,checks,state:'passed',delivered:true,record};
  for(const receiptState of ['matched',undefined]){
    const result=goalOutcome({...run,acceptance:{...acceptance,receiptState}});
    assert.equal(result.delivery.state,'delivered');
    assert.equal(result.delivery.count,1);
    assert.equal(result.checkSummary,'2項目中2項目合格');
  }
  for(const receiptState of ['missing','mismatch','unexpected']){
    const result=goalOutcome({...run,acceptance:{...acceptance,delivered:false,receiptState}});
    assert.equal(result.delivery.state,'unconfirmed');
    assert.equal(result.delivery.count,null);
  }
  assert.equal(goalOutcome({...run,acceptance:{...acceptance,receiptState:'mismatch'}}).delivery.count,null);
  assert.equal(goalOutcome({...run,acceptance:{...acceptance,state:'invalid'}}).delivery.count,null);
  assert.equal(goalOutcome({...run,acceptance:{...acceptance,record:null}}).delivery.count,null);
  assert.equal(goalOutcome(run).delivery,null);
  assert.equal(goalOutcome({...run,state:'draft',acceptance:{...policy,state:'pending'}}).delivery,null);
});

test('receipt counts use 件 while independent checks use 項目 without ambiguous totals',()=>{
  const checks=Array.from({length:5},(_,i)=>({id:'check-'+i,description:'確認 '+i}));
  const accepted={checks,state:'passed',delivered:true,receiptState:'matched',
    record:{iteration:4,rows:checks.map(check=>({id:check.id,pass:true}))}};
  const delivered=goalOutcome({...run,acceptance:accepted});
  assert.equal(delivered.delivery.count,1);
  assert.deepEqual(delivered.checkParts,['5 / 5 項目 合格']);
  assert.equal(delivered.checkSummary,'5項目中5項目合格');

  const partial=goalOutcome({...run,state:'held',acceptance:{...accepted,state:'failed',delivered:false,
    record:{iteration:4,rows:checks.map((check,i)=>({id:check.id,pass:i<4,category:i<4?null:'implementation'}))}}});
  assert.equal(partial.delivery.count,0);
  assert.deepEqual(partial.checkParts,['4 / 5 項目 合格','不合格 1項目']);
  assert.equal(partial.checkSummary,'5項目中4項目合格、不合格1項目');

  const dozen=Array.from({length:12},(_,i)=>({id:'check-'+i,description:'確認 '+i}));
  const untested=goalOutcome({...run,state:'held',acceptance:{checks:dozen,state:'failed',record:{iteration:5,rows:[]}}});
  assert.deepEqual(untested.checkParts,['0 / 12 項目 合格','未検査 12項目']);
  assert.equal(untested.checkSummary,'12項目中0項目合格、未検査12項目');
  assert.ok([...delivered.checkParts,...partial.checkParts,...untested.checkParts].every(part=>!part.includes('件')));
});

test('a held run can be undelivered or unverifiable; a check pass is not final acceptance',()=>{
  for(const state of ['running','held']){
    for(const progress of ['pending','checked','failed','unconfirmed']){
      const record={iteration:1,rows:[{id:'json',pass:progress==='checked',
        category:progress==='failed'?'implementation':progress==='unconfirmed'?'unknown':null}]};
      const acceptance={...policy,state:progress,delivered:false,record:progress==='pending'?undefined:record};
      const outcome=goalOutcome({...run,state,acceptance});
      assert.equal(outcome.delivery.count,0);
      assert.equal(outcome.delivery.state,'undelivered');
      if(progress==='checked')assert.match(outcome.delivery.detail,/レビュー.*最終照合/);
    }
    const broken=goalOutcome({...run,state,acceptance:{...policy,state:'invalid',delivered:false}});
    assert.equal(broken.delivery.count,null);
    assert.equal(broken.delivery.state,'unconfirmed');
  }
});
