import test from 'node:test';
import assert from 'node:assert/strict';
import {goalStagePrompt} from './goal-stage-prompt.mjs';
import {GoalLoopError,goalPlanCorrectionPrompt,goalReviewCorrectionPrompt,parseGoalPlan,parseGoalPlanCorrection,parseGoalReview} from './goal-loop.mjs';

const acceptance={paths:['a.mjs'],checks:[{id:'suite',description:'新しい検査が旧実装では失敗する'}]};
const criteria=acceptance.checks.map(c=>({...c,evidence:'read',requiredOperations:['read']}));
const prompt=role=>goalStagePrompt({role,label:role,task:'test',acceptance,prior:[],iteration:0});
const correction={previousReply:'{}',registered:acceptance};
const observedReads=[{path:'a.mjs',digest:'a'.repeat(64)}];
const evidence=[{kind:'read',path:'a.mjs',observed:true}];
const parse=(row,ownerDecision)=>parseGoalReview(JSON.stringify({action:'goal-review',criteria:[{id:'suite',status:'verified',evidence,...row}],ownerDecision}),{criteria,observedReads});

test('registered planning describes when LORD runs checks, including a correction',()=>{
  const retry=goalPlanCorrectionPrompt({...correction,grantedOperations:['read','write'],task:'test',error:new GoalLoopError('invalid-criteria','retry')});
  for(const p of [prompt('planner'),retry]){
    assert.match(p,/実装後.*LORD.*独立検査/);
    assert.match(p,/レビュー.*(渡|提示)/);
    assert.ok(p.includes(acceptance.checks[0].id));
  assert.match(p,/UTF-8.*800バイト/);
  }
});

test('registered length correction uses approved checks and never exposes original overflow text',()=>{
 const original='要件'.repeat(401),previous=JSON.stringify({action:'goal-plan',criteria:[{id:'suite',description:original,evidence:'read',requiredOperations:['read']}],capabilities:['read'],ownerDecision:{needed:false}});
 let error;try{parseGoalPlan(previous,{grantedOperations:['read']});}catch(caught){error=caught;}
 const corrected=JSON.stringify({action:'goal-plan',criteria:[{id:'suite',description:acceptance.checks[0].description,evidence:'read',requiredOperations:['read']}],capabilities:['read'],ownerDecision:{needed:false}});
 const parsed=parseGoalPlanCorrection(corrected,{grantedOperations:['read'],previousReply:previous,error,registered:acceptance});
 assert.equal(parsed.criteria[0].originalRequirement,undefined);
 assert.throws(()=>parseGoalPlanCorrection(JSON.stringify({action:'goal-plan',criteria:[{id:'suite',description:'changed',evidence:'read',requiredOperations:['read']}],capabilities:['read'],ownerDecision:{needed:false}}),{grantedOperations:['read'],previousReply:previous,error,registered:acceptance}),e=>e.code==='invalid-criteria');
 const prompt=goalPlanCorrectionPrompt({task:'test',grantedOperations:['read'],error,previousReply:previous,registered:acceptance});
 assert.doesNotMatch(prompt,new RegExp(original));
});

test('registered reviews and corrections distinguish explanation fields and preserve owner decisions',()=>{
  const retry=goalReviewCorrectionPrompt({...correction,criteria,error:new GoalLoopError('invalid-review','review')});
  for(const p of [prompt('reviewer'),retry]){
    assert.match(p,/finding/);
    assert.match(p,/cause/);
    assert.match(p,/"needed":false/);
  }
  assert.deepEqual(parse({finding:'根拠'},{needed:true,reason:'確認が必要'}).ownerDecision,{needed:true,reason:'確認が必要'});
  assert.throws(()=>parse({cause:'有効な読取記録に誤った説明欄'}),e=>e.code==='invalid-review'&&e.message.includes('finding'));
  assert.throws(()=>parse({evidence:[]}),e=>e.code==='missing-evidence');
  assert.throws(()=>parse({evidence:[{kind:'read',path:'b.mjs',observed:true}]}),e=>e.code==='invalid-evidence');
  assert.throws(()=>parse({},{needed:false,reason:''}),e=>e.code==='invalid-review'&&e.message.includes('reason'));
});
