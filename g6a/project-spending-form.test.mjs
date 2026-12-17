import assert from 'node:assert/strict';
import test from 'node:test';
import {spendingChoices,spendingRequest} from './request-ui/project-spending-form.mjs';
import {projectDraft} from './request-ui/project-session.mjs';

test('strict alternative choices are other classified funding-check routes only',()=>{
  const project={classification:'oss',allowed:['a','b','c'],roles:{planner:'a',worker:'b'}};
  const rows=spendingChoices(project,[{id:'a',canCheckFunding:true,classifications:['oss'],models:['m1']},{id:'b',canCheckFunding:true,classifications:['oss'],models:['m2']},{id:'c',canCheckFunding:true,classifications:['oss'],models:['m3']},{id:'d',canCheckFunding:false,classifications:['oss'],models:['m4']}]);
  assert.deepEqual(rows.map(x=>[x.role,x.connection,x.model]),[['planner','b','m2'],['planner','c','m3'],['worker','a','m1'],['worker','c','m3']]);
});

test('do not submit an old alternative after a role, folder or permission change',()=>{
  const p={id:'one',allowed:['a','b'],roles:{planner:'a',worker:'a',reviewer:'a'},classification:'oss',
    roleModels:{planner:'m',worker:'m',reviewer:'m'},normalPermissionId:'active',permissionGeneration:2};
  const alternative={role:'worker',connection:'b',model:null};
  const connections=[{id:'b',canCheckFunding:true,classifications:['oss'],models:[]}];
  const draft={...projectDraft(undefined,p),text:'work',fundingMode:'included-only',alternative};
  assert.deepEqual(spendingRequest(draft,p,connections),{fundingMode:'included-only',alternative});
  for(const change of [{permissionGeneration:3},{folder:{bindingId:'different'}},{roles:{...p.roles,worker:'b'}}]){
    const next=projectDraft(draft,{...p,...change});
    assert.equal(next.alternative,undefined);
    assert.equal(next.fundingMode,'included-only');
  }
  assert.throws(()=>spendingRequest(draft,p,[]),/代替/);
  assert.throws(()=>spendingRequest(draft,{...p,normalPermissionId:null},connections),/通常実行/);
  assert.deepEqual(spendingRequest({...draft,fundingMode:'registered'},p,connections),{fundingMode:'registered'});
  assert.deepEqual(spendingRequest({}, {...p,normalPermissionId:null},connections),{});
});
