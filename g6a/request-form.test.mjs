import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {accessPresets,approvalSummary,changedFiles,currentPreset,presetAccess,requestSummary,runOverview} from './request-ui/request-form.mjs';

const roles=['planner','instructor','worker','reviewer'];
test('a plain choice never grants moving or deleting, and only the worker may write',()=>{
  for(const [preset] of accessPresets.filter(([id])=>id!=='custom')){
    const value=presetAccess(preset,roles);
    assert.deepEqual(value.stageFileActions,{planner:[],worker:[]});
    assert.deepEqual(roles.filter(role=>value.stageAccess[role]==='edit'),preset==='edit'?['worker']:[]);
    assert.equal(currentPreset(value,roles),preset);
  }
  const edit=presetAccess('edit',roles);
  assert.equal(currentPreset({...edit,stageFileActions:{planner:[],worker:['trash']}},roles),'custom');
  assert.equal(currentPreset({...edit,stageAccess:{...edit.stageAccess,planner:'edit'}},roles),'custom');
  assert.equal(currentPreset({...edit,stageAccess:{...edit.stageAccess,reviewer:'none'}},roles),'custom');
});

test('the summary names every write, irreversible deletion, call limit and possible charge',()=>{
  const text=value=>requestSummary({trusted:true,goalMode:true,maxCalls:32,...value}).map(row=>row.text).join('\n');
  assert.match(text(presetAccess('read',roles)),/変更しません[\s\S]*最大32回[\s\S]*追加料金が発生/);
  const all={stageAccess:{planner:'edit',instructor:'read',worker:'edit',reviewer:'read'},stageFileActions:{planner:['move'],worker:['trash','delete']}};
  assert.match(text(all),/計画・実装担当がファイルを作成・変更[\s\S]*移動・削除（復元可）[\s\S]*実装担当が、元に戻せない完全削除/);
  assert.equal(requestSummary({trusted:true,...all}).find(row=>/完全削除/.test(row.text)).tone,'danger');
  assert.match(text({...all,trusted:false,stageFileActions:{}}),/フォルダは渡しません/);
  for(const preset of ['read','edit'])assert.match(text(presetAccess(preset,roles)),/読んだファイルの内容を、外部のAIに送信/);
  assert.doesNotMatch(text({...all,trusted:false,stageFileActions:{}}),/読んだファイル/);
  assert.match(text({...all,trusted:false,stageFileActions:{},recipients:['A','B','A'],closed:true}),/依頼文を、外部のAIに送信します（A、B）[\s\S]*非公開の内容/);
  assert.match(text({...presetAccess('read',roles),strict:true}),/追加料金は許可しません/);
});

test('the approval summary follows the frozen stages, including every kind of file change',()=>{
  const run=(worker,extra={})=>({folder:{},goalMode:true,goalLimits:{maxCalls:64},stages:[{role:'planner',permission:{operations:[labels.list,labels.read]}},{role:'worker',permission:{operations:worker}}],...extra});
  const text=value=>approvalSummary(value).map(row=>row.text).join('\n');
  assert.match(text(run([labels.list,labels.read])),/ファイルは変更しません[\s\S]*最大64回/);
  for(const write of [labels.write,labels.update])assert.match(text(run([labels.list,labels.read,write])),/実装担当がファイルを作成・変更/,write);
  assert.match(text(run([labels.read,labels.write],{stageFileActions:{worker:['delete']}})),/完全削除/);
  assert.match(text(run([],{stages:[{role:'planner',permission:{operations:[]}}]})),/フォルダは渡しません/);
  assert.match(text(run([],{spending:{mode:'included-only'}})),/追加料金は許可しません/);
  const full=run([labels.read],{classification:'closed',cleanupSelection:{receipts:[{},{}],cargoTargets:[{}],ignoreTemp:true}});
  full.stages[0].label='Devin';full.stages[1].destination='X / Y';
  assert.match(text(full),/（Devin、X \/ Y）[\s\S]*非公開[\s\S]*3件を、元に戻せない形で削除[\s\S]*gitignore/);
  assert.match(text({stages:[{role:'worker'}]}),/要約できません/,'an old draft is not described as harmless');
});

test('changed files show where each file ended up, including restores and permanent cleanup',()=>{
  const op=(action,path,to)=>({action,path,...(to?{to}:{})});
  assert.deepEqual(changedFiles([op('created','a'),op('updated','a'),op('moved','a','b')]),[{path:'b',action:'created'}]);
  assert.deepEqual(changedFiles([op('updated','d/x'),op('renamed','d','e')]),[{path:'e/x',action:'updated'},{path:'e',action:'renamed'}]);
  assert.deepEqual(changedFiles([op('trashed','a'),op('restored','a'),op('trashed','b')]),[{path:'b',action:'trashed'}]);
  assert.deepEqual(changedFiles([op('updated','a'),op('trashed','a'),op('restored','a')]),[{path:'a',action:'updated'}]);
  assert.deepEqual(changedFiles([op('updated','d/x'),op('trashed','d')]),[{path:'d',action:'trashed'}]);
  assert.deepEqual(changedFiles([op('created','d/x'),op('trashed','d'),op('restored','d')]),[{path:'d/x',action:'created'}]);
  assert.deepEqual(changedFiles([op('purged-trash','p'),op('cleaned-cargo','target'),op('temp-ignore-confirmed','.gitignore'),op('write-requested','n')]),
    [{path:'p',action:'deleted'},{path:'target',action:'cleaned'},{path:'.gitignore',action:'updated'}]);
});

test('the overview separates passed, unmet and held conditions and lists each changed file once',()=>{
  const run={goalProgress:{criteria:[{id:'W1',status:'verified',description:'w1'},{id:'W2',status:'unmet',cause:'不足',description:'w2'}],
    formal:{items:[{id:'C1',description:'一',disposition:'target',verified:true,criteria:['W1']},{id:'C2',description:'二',disposition:'target',verified:false,criteria:['W2']},{id:'C3',description:'三',disposition:'held',criteria:[]}]}},
    fileOperations:[{action:'read',path:'r'},{action:'write-requested',path:'a'},{action:'created',path:'a'},{action:'updated',path:'a'},{action:'moved',path:'b',to:'c'}]};
  const view=runOverview(run);
  assert.deepEqual(view.rows.map(row=>[row.id,row.mark,row.cause]),[['C1','verified',undefined],['C2','unmet','不足'],['C3','held',undefined]]);
  assert.equal(view.headline,'合格 1 / 2件（ほかに保留 1件）');
  assert.deepEqual(view.files,[{path:'a',action:'created'},{path:'c',action:'moved'}]);
  run.goalProgress.formal.items[1].verified=true;
  assert.equal(runOverview(run).headline,'今回の条件はすべて合格しました（保留 1件）');
  delete run.goalProgress.formal;
  assert.deepEqual(runOverview(run).rows.map(row=>row.mark),['verified','unmet']);
  assert.equal(runOverview({}).headline,'');
});
