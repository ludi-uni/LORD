import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowRecommendation } from './request-ui/workflow-recommendation.mjs';

const checked={state:'draft',goalMode:true,task:'cli.mjs の表示を修正する',acceptance:{paths:['cli.mjs'],checks:[{id:'output'}]}};

test('Quick: one bounded file with registered machine checks',()=>{
  assert.deepEqual(workflowRecommendation(checked),{
    level:'quick',label:'Quick',reason:'対象は1ファイルで、登録済みの機械検査があります。',
  });
});

test('Standard: unclear drafts are not lightened',()=>{
  const value=workflowRecommendation({state:'draft',task:'表示を調整する'});
  assert.equal(value.level,'standard');
  assert.match(value.reason,/確認/);
  for(const draft of [
    {...checked,task:''},
    {...checked,acceptance:{...checked.acceptance,checks:[{}]}},
    {...checked,acceptance:{...checked.acceptance,paths:['cli.mjs','other.mjs']}},
    {...checked,stageFileActions:{worker:['rename']}},
    {...checked,cleanupSelection:{ignoreTemp:true}},
  ])assert.equal(workflowRecommendation(draft).level,'standard');
  assert.equal(workflowRecommendation({...checked,task:'API の build を直す'}).level,'quick');
});

test('Advanced: multi-domain or explicit multi-review work',()=>{
  assert.equal(workflowRecommendation({...checked,task:'UI と API を変更し、複数レビューする'}).level,'advanced');
  assert.equal(workflowRecommendation({...checked,task:'画面を調整する',stages:[{role:'reviewer'},{role:'reviewer'}]}).level,'advanced');
});

test('Critical: irreversible, authentication, migration, paid, or external work wins',()=>{
  for(const task of ['認証の設定を変更する','データ移行を行う','有料APIを購入する','外部へメール送信する','本番に反映する','DBのテーブルを削除する','change access permissions','publish to GitHub']){
    assert.equal(workflowRecommendation({...checked,task}).level,'critical',task);
  }
  assert.equal(workflowRecommendation({...checked,stageFileActions:{worker:['delete']}}).level,'critical');
  assert.equal(workflowRecommendation({...checked,cleanupSelection:{receipts:['discard']}}).level,'critical');
});

test('recommendation is advisory and only reads its argument',()=>{
  const draft=structuredClone(checked);
  const before=structuredClone(draft);
  assert.equal(workflowRecommendation(draft).level,'quick');
  assert.deepEqual(draft,before);
});
