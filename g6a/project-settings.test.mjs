import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewRouting} from './request-ui/project-settings.mjs';

const permitted=[
  {id:'a',models:['base','fast'],defaultModel:'base'},
  {id:'b',models:['large'],defaultModel:null},
];
const project={roles:{planner:'a',worker:'b',reviewer:'a'},allowed:['a','b']};
function edit(previous=project){
  return {previous:structuredClone(previous),routes:{...previous.roles},values:{...previous.roleModels}};
}

test('a default model is equivalent to its resolved value and an unchanged edit cannot save',()=>{
  const draft=edit();
  draft.values.planner='base';
  const review=reviewRouting(project,draft,permitted);
  assert.deepEqual(review.changes,[]);
  assert.deepEqual(review.roleModels,{planner:'base',worker:null,reviewer:'base'});
  assert.equal(review.canSave,false);
});

test('the review uses the same role models and allowed destinations as the save',()=>{
  const draft=edit();
  draft.values.planner='fast';
  draft.routes.instructor='b';
  const review=reviewRouting(project,draft,permitted);
  assert.deepEqual(review.changes,['planner','instructor']);
  assert.equal(review.roleModels.planner,'fast');
  assert.deepEqual(review.allowed,['a','b']);
  assert.equal(review.canSave,true);
  assert.deepEqual(draft.previous,project);
});

test('a removed model or revoked destination cannot slip through on another role change',()=>{
  const draft=edit();
  draft.values.planner='removed';
  draft.values.worker='large';
  const missing=reviewRouting(project,draft,permitted);
  assert.deepEqual(missing.unavailable,['planner']);
  assert.equal(missing.canSave,false);
  const revoked=reviewRouting(project,draft,[permitted[1]]);
  assert.deepEqual(revoked.blocked,['planner','reviewer']);
  assert.equal(revoked.canSave,false);
});

test('reassignment removes a revoked destination and adds the newly selected one only once',()=>{
  const draft=edit();
  draft.routes.planner='c';
  draft.routes.reviewer='c';
  const review=reviewRouting(project,draft,[permitted[1],{id:'c',models:[]}]);
  assert.deepEqual(review.allowed,['b','c']);
  assert.deepEqual(review.removed,['a']);
  assert.equal(review.canSave,true);
});

test('a concurrent save of permissions or routing leaves the draft visible but blocks overwrite',()=>{
  const draft=edit();
  draft.values.planner='fast';
  for(const change of [{allowed:['b']},{roles:{...project.roles,reviewer:'b'}},{roleModels:{worker:'large'}}]){
    const review=reviewRouting({...project,...change},draft,permitted);
    assert.equal(review.outdated,true);
    assert.equal(review.canSave,false);
    assert.equal(review.roleModels.planner,'fast');
  }
});
