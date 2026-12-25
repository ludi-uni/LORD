import test from 'node:test';
import assert from 'node:assert/strict';
import {GoalLoopError,GOAL_DESCRIPTION_BYTES,GOAL_MAX_ITERATIONS,GOAL_DEFAULT_MODEL_CALLS,decodePlanEnvelope,goalPlanPrompt,goalPlanCorrectionPrompt,parseGoalPlan,parseGoalPlanCorrection,goalReviewPrompt,goalReviewCorrectionPrompt,parseGoalReview,nextGoalDecision} from './goal-loop.mjs';

const read={path:'README.md',digest:'a'.repeat(64)};
const fileEvidence={kind:'read',...read};
const plan=JSON.stringify({action:'goal-plan',criteria:[{id:'readme',description:'README is checked',evidence:'read',requiredOperations:['read']}],capabilities:['list','read'],ownerDecision:{needed:false}});
const review=status=>JSON.stringify({action:'goal-review',criteria:[status==='verified'?{id:'readme',status,evidence:[fileEvidence]}:{id:'readme',status,cause:'missing directory operation',evidence:[]}]});

test('goal plan only accepts granted stable capabilities',()=>{
 assert.match(goalPlanPrompt({task:'organize',grantedOperations:['list','read']}),/move、rename/);
 assert.deepEqual(parseGoalPlan(plan,{grantedOperations:['list','read']}),{criteria:[{id:'readme',description:'README is checked',evidence:'read',requiredOperations:['read']}],capabilities:['list','read'],ownerDecision:{needed:false}});
 assert.throws(()=>parseGoalPlan(plan,{grantedOperations:['read']}),error=>error instanceof GoalLoopError&&error.code==='unsupported-capability');
 assert.throws(()=>parseGoalPlan(JSON.stringify({...JSON.parse(plan),capabilities:['move']}),{grantedOperations:['list','read']}),error=>error.code==='unsupported-capability');
});

test('measures decoded UTF-8 before trimming and accepts the exact boundary',()=>{
 const permissions={grantedOperations:['list','read']};
 for(const length of [799,800,801]){
   const v=JSON.parse(plan);
   v.criteria[0].description='日'.repeat(265)+'💻'+' '.repeat(length-799);
   const escaped=JSON.stringify(v).replaceAll('日','\\u65e5').replace('💻','\\ud83d\\udcbb');
   if(length===801)assert.throws(()=>parseGoalPlan(escaped,permissions),
     e=>e.descriptionOverflows?.[0].bytes===801&&e.descriptionOverflows[0].id==='readme');
   else assert.equal(parseGoalPlan(escaped,permissions).criteria.length,1);
 }
});

test('an owner stop survives even if a different criterion has invalid fields',()=>{
 const original=JSON.parse(plan);
 original.criteria[0].description='';
 original.ownerDecision={needed:true,reason:'先に判断が必要'};
 const previousReply=JSON.stringify(original),grantedOperations=['read','list'];
 let error;try{parseGoalPlan(previousReply,{grantedOperations});}catch(e){error=e;}
 assert.throws(()=>parseGoalPlanCorrection(plan,{previousReply,error,grantedOperations}),e=>e.code==='invalid-owner-decision');
});

test('ordinary correction can populate a missing criterion without changing an existing valid ID',()=>{
 const previousReply=JSON.stringify({...JSON.parse(plan),criteria:[]}),grantedOperations=['read','list'];
 let error;try{parseGoalPlan(previousReply,{grantedOperations});}catch(e){error=e;}
 assert.equal(parseGoalPlanCorrection(plan,{previousReply,error,grantedOperations}).criteria[0].id,'readme');
});

test('diagnoses every overflow even when the plan also needs a correction to its evidence',()=>{
 const long='日'.repeat(267);
 const initial={action:'goal-plan',criteria:[
  {id:'scope',description:long,evidence:'list',requiredOperations:[]},
  {id:'proof',description:long+'Z',evidence:'read',requiredOperations:['read']}
 ],capabilities:['read','list'],ownerDecision:{needed:false}};
 const previousReply=JSON.stringify(initial),grantedOperations=['read','list'];
 let error;try{parseGoalPlan(previousReply,{grantedOperations});}catch(e){error=e;}
 assert.deepEqual(error.descriptionOverflows,[{id:'scope',bytes:801,limit:800},{id:'proof',bytes:802,limit:800}]);
 assert.match(error.message,/一覧確認/);
 const v=structuredClone(initial);
 v.criteria[0].requiredOperations=['list'];v.criteria[0].description='範囲を確認';v.criteria[1].description='本文を照合';
 const corrected=parseGoalPlanCorrection(JSON.stringify(v),{previousReply,error,grantedOperations});
 assert.equal(corrected.criteria[1].originalRequirement,long+'Z');
 v.criteria[1].evidence='worker-output';v.criteria[1].requiredOperations=[];
 assert.throws(()=>parseGoalPlanCorrection(JSON.stringify(v),{previousReply,error,grantedOperations}));
});

test('description overflow reports every measured criterion without accepting the plan',()=>{
 const long='要件'.repeat(401),short='確認できる条件';
 const source={action:'goal-plan',criteria:[
  {id:'first',description:long,evidence:'read',requiredOperations:['read']},
  {id:'second',description:long+'x',evidence:'read',requiredOperations:['read']},
  {id:'third',description:short,evidence:'read',requiredOperations:['read']}
 ],capabilities:['read'],ownerDecision:{needed:false}};
 let error;try{parseGoalPlan(JSON.stringify(source),{grantedOperations:['read']});}catch(caught){error=caught;}
 assert.equal(GOAL_DESCRIPTION_BYTES,800);
 assert.equal(error.code,'invalid-criteria');
 assert.deepEqual(error.descriptionOverflows,[
  {id:'first',bytes:Buffer.byteLength(long),limit:800},
  {id:'second',bytes:Buffer.byteLength(long+'x'),limit:800}
 ]);
 assert.match(error.message,new RegExp('first.*'+Buffer.byteLength(long)));assert.match(error.message,new RegExp('second.*'+Buffer.byteLength(long+'x')));assert.doesNotMatch(error.message,/要件/);
});

test('length correction keeps host originals and frozen plan structure',()=>{
 const original='要件'.repeat(401),previous={action:'goal-plan',criteria:[
  {id:'first',description:original,evidence:'read',requiredOperations:['read']},
  {id:'second',description:'unchanged',evidence:'list',requiredOperations:['list']}
 ],capabilities:['list','read'],ownerDecision:{needed:false}};
 const previousReply=JSON.stringify(previous);
 let error;try{parseGoalPlan(previousReply,{grantedOperations:['list','read']});}catch(caught){error=caught;}
 const corrected={...previous,criteria:[
  {...previous.criteria[0],description:'要件を満たすことを検証する'},
  {...previous.criteria[1]}
 ]};
 const parsed=parseGoalPlanCorrection(JSON.stringify(corrected),{grantedOperations:['list','read'],previousReply,error});
 assert.equal(parsed.criteria[0].originalRequirement,original);
 assert.equal(parsed.criteria[1].originalRequirement,undefined);
 for(const changed of [
  {...corrected,criteria:[{...corrected.criteria[0],evidence:'worker-output',requiredOperations:[]},corrected.criteria[1]]},
  {...corrected,criteria:[corrected.criteria[0]]},
  {...corrected,ownerDecision:{needed:true,reason:'new decision'}}
 ])assert.throws(()=>parseGoalPlanCorrection(JSON.stringify(changed),{grantedOperations:['list','read'],previousReply,error}),e=>e.code==='invalid-criteria');
 const retry=goalPlanCorrectionPrompt({task:'x',grantedOperations:['list','read'],error,previousReply});
 assert.match(retry,/UTF-8.*800バイト/);assert.match(retry,/affected|該当/);
 assert.match(goalReviewPrompt({criteria:parsed.criteria,observedReads:[read]}),new RegExp(original));
 assert.match(goalReviewCorrectionPrompt({criteria:parsed.criteria,error:new GoalLoopError('invalid-review','x'),previousReply:'{}'}),new RegExp(original));
});

test('legacy evidence correction cannot turn a missing prior ID into a new length retry',()=>{
 const previous=JSON.stringify({action:'goal-plan',criteria:[
  {id:'first',description:'first requirement',evidence:'worker-output',requiredOperations:['cleanup-status']},
  {id:'second',description:'second requirement',evidence:'read',requiredOperations:['read']}
 ],capabilities:['read','cleanup-status'],ownerDecision:{needed:false}});
 let error;try{parseGoalPlan(previous,{grantedOperations:['read','cleanup-status']});}catch(caught){error=caught;}
 const reply=JSON.stringify({action:'goal-plan',criteria:[
  {id:'first',description:'要件'.repeat(401),evidence:'read',requiredOperations:['read']}
 ],capabilities:['read'],ownerDecision:{needed:false}});
 assert.throws(()=>parseGoalPlanCorrection(reply,{grantedOperations:['read','cleanup-status'],previousReply:previous,error}),caught=>caught.code==='invalid-criteria'&&!caught.descriptionOverflows&&caught.message.includes('ID'));
});

test('contradictory evidence names its criterion and produces a bounded correction prompt',()=>{
 const reply=JSON.stringify({action:'goal-plan',criteria:[{
  id:'independent-review',description:'Review cleanup work',evidence:'worker-output',requiredOperations:['read','cleanup-status']
 }],capabilities:['read','cleanup-status'],ownerDecision:{needed:false}});
 let error;
 try{parseGoalPlan(reply,{grantedOperations:['read','cleanup-status']});}catch(caught){error=caught;}
 assert.ok(error instanceof GoalLoopError);assert.equal(error.code,'invalid-criteria');
 assert.match(error.message,/independent-review/);
 const prompt=goalPlanCorrectionPrompt({task:'review cleanup',grantedOperations:['read','cleanup-status'],error,previousReply:reply});
 assert.match(prompt,/independent-review/);assert.match(prompt,/ファイル操作/);assert.match(prompt,/ファイル操作や外部ツールを使わず/);
 assert.throws(()=>goalPlanCorrectionPrompt({task:'x',grantedOperations:[],error:new GoalLoopError('invalid-json','bad'),previousReply:reply}),error=>error.code==='invalid-state');
});

test('plan accepts one leading JSON object with prose notes',()=>{
 const source={action:'goal-plan',criteria:[{id:'c1',description:'A brace } in text is valid',evidence:'read',requiredOperations:['read']}],capabilities:['read'],ownerDecision:{needed:false}};
 const prose='実施手順案: list と read を行います。\n未確認点: docs は後続工程で確認します。';
 const bare=JSON.stringify(source)+'\n'+prose;
 const fenced='```json\n'+JSON.stringify(source)+'\n```\n'+prose;
 for(const reply of [bare,fenced]){
  assert.deepEqual(decodePlanEnvelope(reply),{value:source,notes:prose});
  assert.deepEqual(parseGoalPlan(reply,{grantedOperations:['read']}),{criteria:[{id:'c1',description:'A brace } in text is valid',evidence:'read',requiredOperations:['read']}],capabilities:['read'],ownerDecision:{needed:false},notes:prose});
 }
 for(const reply of [JSON.stringify(source)+' trailing',JSON.stringify(source)+'\n'+JSON.stringify(source),JSON.stringify(source)+'\n補足\n```json\n{}\n```','```json\n'+JSON.stringify(source)+'\n``` trailing']){
  assert.throws(()=>parseGoalPlan(reply,{grantedOperations:['read']}),error=>error.code==='invalid-json');
 }
 assert.throws(()=>decodePlanEnvelope('{"action":"goal-plan"'),error=>error.code==='invalid-json');
 assert.throws(()=>decodePlanEnvelope('x'.repeat(65537)),error=>error.code==='invalid-json');
});

test('file criteria add read to a declared list operation',()=>{
 const readPlan=JSON.stringify({
  action:'goal-plan',
  criteria:[{id:'survey',description:'Repository contents are read',evidence:'read',requiredOperations:['list']}],
  capabilities:['list','read'],
  ownerDecision:{needed:false}
 });
 const parsed=parseGoalPlan(readPlan,{grantedOperations:['list','read']});
 assert.deepEqual(parsed.capabilities,['list','read']);
 assert.deepEqual(parsed.criteria[0].requiredOperations,['list','read']);
 assert.throws(()=>parseGoalPlan(readPlan,{grantedOperations:['list']}),error=>error.code==='unsupported-capability');
 const omittedCapability=JSON.stringify({...JSON.parse(readPlan),capabilities:['list']});
 assert.throws(()=>parseGoalPlan(omittedCapability,{grantedOperations:['list','read']}),error=>error.code==='invalid-criteria');
});

test('owner decision accepts a clear stop before actionable criteria',()=>{
 const blocked=JSON.stringify({
  action:'goal-plan',
  criteria:[],
  capabilities:[],
  ownerDecision:{needed:true,reason:'文書の移動には所有者の判断が必要です。'}
 });
 assert.deepEqual(parseGoalPlan(blocked,{grantedOperations:['list','read']}),{
  criteria:[],capabilities:[],ownerDecision:{needed:true,reason:'文書の移動には所有者の判断が必要です。'}
 });
 for(const ownerDecision of [
  {needed:false,reason:null},
  {needed:false,reason:'   '}
 ]){
  const value={...JSON.parse(plan),ownerDecision};
  assert.equal(parseGoalPlan(JSON.stringify(value),{grantedOperations:['list','read']}).ownerDecision.needed,false);
 }
 assert.throws(()=>parseGoalPlan(JSON.stringify({...JSON.parse(plan),ownerDecision:{needed:true}}),{grantedOperations:['list','read']}),error=>error.code==='invalid-owner-decision');
 assert.throws(()=>parseGoalPlan(JSON.stringify({...JSON.parse(plan),ownerDecision:{needed:true,reason:'判断が必要',extra:true}}),{grantedOperations:['list','read']}),error=>error.code==='invalid-owner-decision');
});

test('owner decision preserves a long Japanese stop reason',()=>{
 const reason='整理対象の構成、参照先、移設の影響を確認した結果、所有者による判断が必要です。'.repeat(28);
 assert.ok(Buffer.byteLength(reason,'utf8')>600);
 const result=parseGoalPlan(JSON.stringify({
  action:'goal-plan',criteria:[],capabilities:[],ownerDecision:{needed:true,reason}
 }),{grantedOperations:[]});
 assert.deepEqual(result,{criteria:[],capabilities:[],ownerDecision:{needed:true,reason}});
});

test('review evidence is tied to observed reads and covers every criterion',()=>{
 const criteria=parseGoalPlan(plan,{grantedOperations:['list','read']}).criteria;
 assert.match(goalReviewPrompt({criteria,observedReads:[read]}),/goal-review/);
 assert.deepEqual(parseGoalReview(review('verified'),{criteria,observedReads:[read]}).criteria[0].status,'verified');
 assert.throws(()=>parseGoalReview(review('verified'),{criteria,observedReads:[]}),error=>error.code==='invalid-evidence');
 assert.throws(()=>parseGoalReview(JSON.stringify({action:'goal-review',criteria:[{id:'readme',status:'unmet',evidence:[]}]}),{criteria,observedReads:[read]}),error=>error.code==='missing-cause');
});

test('review keeps a bounded finding without treating it as evidence',()=>{
 const criteria=[
  {id:'file',description:'File is checked',evidence:'read',requiredOperations:['read']},
  {id:'report',description:'Report is checked',evidence:'worker-output',requiredOperations:[]}
 ];
 const digest='b'.repeat(64),response=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'verified',finding:'The file matches the observed packaging path.',evidence:[{kind:'read',path:read.path,digest:read.digest}]},
  {id:'report',status:'unmet',cause:'One source is still unavailable',finding:'The remaining source is outside this repository.',evidence:[]}
 ]});
 const parsed=parseGoalReview(response,{criteria,observedReads:[read],workerOutput:{role:'worker',digest}});
 assert.deepEqual(parsed.criteria,[
  {id:'file',status:'verified',evidence:[fileEvidence],finding:'The file matches the observed packaging path.'},
  {id:'report',status:'unmet',cause:'One source is still unavailable',evidence:[],finding:'The remaining source is outside this repository.'}
 ]);
 const noEvidence=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'verified',finding:'Explanation alone cannot verify this.',evidence:[]},
  {id:'report',status:'unmet',cause:'One source is still unavailable',evidence:[]}
 ]});
 assert.throws(()=>parseGoalReview(noEvidence,{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='missing-evidence');
 const tooLong=JSON.parse(response);tooLong.criteria[0].finding='x'.repeat(4001);
 assert.throws(()=>parseGoalReview(JSON.stringify(tooLong),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-review');
});

test('text-only goal accepts only the server-scoped worker output evidence',()=>{
 const textPlan=parseGoalPlan(JSON.stringify({action:'goal-plan',criteria:[{id:'summary',description:'A summary is returned',evidence:'worker-output',requiredOperations:[]}],capabilities:[],ownerDecision:{needed:false}}),{grantedOperations:[]});
 const digest='b'.repeat(64),output=JSON.stringify({action:'goal-review',criteria:[{id:'summary',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest}]}]});
 assert.equal(parseGoalReview(output,{criteria:textPlan.criteria,workerOutput:{role:'worker',digest}}).criteria[0].status,'verified');
 assert.throws(()=>parseGoalReview(output,{criteria:textPlan.criteria,workerOutput:{role:'worker',digest:'c'.repeat(64)}}),error=>error.code==='invalid-evidence');
});

test('review accepts an evidence-free unmet condition and strips a bounded worker quote',()=>{
 const criteria=[
  {id:'file',description:'File matches the project',evidence:'read',requiredOperations:['read']},
  {id:'report',description:'Review is reported',evidence:'worker-output',requiredOperations:[]}
 ];
 const digest='b'.repeat(64);
 const response=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'unmet',cause:'one path still needs confirmation'},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest,quote:'The remaining path needs confirmation.'}]}
 ]});
 const parsed=parseGoalReview(response,{criteria,workerOutput:{role:'worker',digest}});
 assert.deepEqual(parsed.criteria,[
  {id:'file',status:'unmet',cause:'one path still needs confirmation',evidence:[]},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest}]}
 ]);
 assert.throws(()=>parseGoalReview(JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'unmet',cause:'missing proof',evidence:[{kind:'read',path:'README.md',digest:read.digest}]},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest,quote:'x'.repeat(4001)}]}
 ]}),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
});

test('review quotes are optional metadata and never replace bound evidence',()=>{
 const criteria=[
  {id:'file',description:'The file was inspected',evidence:'read',requiredOperations:['read']},
  {id:'report',description:'The report was inspected',evidence:'worker-output',requiredOperations:[]}
 ];
 const digest='b'.repeat(64),readQuote='Reviewed the full file.',workerQuote='Implementation reported the remaining mismatch.';
 const response=(fileStatus,reportStatus)=>JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:fileStatus,...(fileStatus==='verified'?{}:{cause:'one path still needs confirmation'}),evidence:[{kind:'read',path:read.path,digest:read.digest,quote:readQuote}]},
  {id:'report',status:reportStatus,...(reportStatus==='verified'?{}:{cause:'report needs another pass'}),evidence:[{kind:'worker-output',role:'worker',digest,quote:workerQuote}]}
 ]});
 for(const [fileStatus,reportStatus] of [['verified','unmet'],['unmet','verified']]){
  const parsed=parseGoalReview(response(fileStatus,reportStatus),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}});
  assert.deepEqual(parsed.criteria,[
   {id:'file',status:fileStatus,evidence:[fileEvidence],...(fileStatus==='verified'?{}:{cause:'one path still needs confirmation'})},
   {id:'report',status:reportStatus,evidence:[{kind:'worker-output',role:'worker',digest}],...(reportStatus==='verified'?{}:{cause:'report needs another pass'})}
  ]);
 }
 const base=JSON.parse(response('verified','verified'));
 base.criteria[0].evidence[0].digest='c'.repeat(64);
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
 base.criteria[0].evidence[0].digest=read.digest;base.criteria[0].evidence[0].extra=true;
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
 delete base.criteria[0].evidence[0].extra;base.criteria[1].evidence[0].quote=' ';
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
 base.criteria[1].evidence[0].quote='x'.repeat(4001);
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
 base.criteria[1].evidence[0].quote=workerQuote;base.criteria[1].evidence[0].role='reviewer';
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],workerOutput:{role:'worker',digest}}),error=>error.code==='invalid-evidence');
});

test('review accepts recorded supplementary evidence but requires the planned evidence kind for verified',()=>{
 const criteria=[
  {id:'file',description:'The saved file is checked',evidence:'read',requiredOperations:['read']},
  {id:'report',description:'The worker report is checked',evidence:'worker-output',requiredOperations:[]}
 ];
 const workerDigest='b'.repeat(64),response=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'verified',evidence:[
   {kind:'read',path:read.path,digest:read.digest},
   {kind:'worker-output',role:'worker',digest:workerDigest,quote:'Supplementary implementation context.'}
  ]},
  {id:'report',status:'unmet',cause:'One remaining path needs review',evidence:[
   {kind:'worker-output',role:'worker',digest:workerDigest},
   {kind:'read',path:read.path,digest:read.digest,quote:'The file supports the incomplete finding.'}
  ]}
 ]});
 const parsed=parseGoalReview(response,{criteria,observedReads:[read],workerOutput:{role:'worker',digest:workerDigest}});
 assert.deepEqual(parsed.criteria,[
  {id:'file',status:'verified',evidence:[fileEvidence,{kind:'worker-output',role:'worker',digest:workerDigest}]},
  {id:'report',status:'unmet',cause:'One remaining path needs review',evidence:[{kind:'worker-output',role:'worker',digest:workerDigest},fileEvidence]}
 ]);

 const wrongKindOnly=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:workerDigest}]},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:workerDigest}]}
 ]});
 assert.throws(()=>parseGoalReview(wrongKindOnly,{criteria,observedReads:[read],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');

 const forged=JSON.parse(response);
 forged.criteria[0].evidence[1].digest='c'.repeat(64);
 assert.throws(()=>parseGoalReview(JSON.stringify(forged),{criteria,observedReads:[read],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');
 forged.criteria[0].evidence[1].digest=workerDigest;
 forged.criteria[1].evidence[1].path='unread.md';
 assert.throws(()=>parseGoalReview(JSON.stringify(forged),{criteria,observedReads:[read],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');
});

test('review may reference an observed record without transcribing its digest',()=>{
 const criteria=[
  {id:'file',description:'The saved file is checked',evidence:'read',requiredOperations:['read']},
  {id:'inventory',description:'The directory is checked',evidence:'list',requiredOperations:['list']},
  {id:'report',description:'The worker report is checked',evidence:'worker-output',requiredOperations:[]}
 ];
 const workerDigest='b'.repeat(64),listDigest='c'.repeat(64);
 const response=JSON.stringify({action:'goal-review',criteria:[
  {id:'file',status:'verified',evidence:[{kind:'read',path:read.path,observed:true}]},
  {id:'inventory',status:'verified',evidence:[{kind:'list',path:'docs',observed:true}]},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',observed:true}]}
 ]});
 const parsed=parseGoalReview(response,{criteria,observedReads:[read],observedLists:[{path:'docs',digest:listDigest}],workerOutput:{role:'worker',digest:workerDigest}});
 assert.deepEqual(parsed.criteria,[
  {id:'file',status:'verified',evidence:[fileEvidence]},
  {id:'inventory',status:'verified',evidence:[{kind:'list',path:'docs',digest:listDigest}]},
  {id:'report',status:'verified',evidence:[{kind:'worker-output',role:'worker',digest:workerDigest}]}
 ]);
 const base=JSON.parse(response);
 base.criteria[0].evidence[0].path='unread.md';
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],observedLists:[{path:'docs',digest:listDigest}],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');
 base.criteria[0].evidence[0]={kind:'read',path:read.path,observed:true,digest:read.digest};
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],observedLists:[{path:'docs',digest:listDigest}],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');
 base.criteria[0].evidence[0]={kind:'read',path:read.path,observed:false};
 assert.throws(()=>parseGoalReview(JSON.stringify(base),{criteria,observedReads:[read],observedLists:[{path:'docs',digest:listDigest}],workerOutput:{role:'worker',digest:workerDigest}}),error=>error.code==='invalid-evidence');
});

test('list evidence accepts only a recorded complete listing',()=>{
 const criteria=[{id:'inventory',description:'一覧を照合する',evidence:'list',requiredOperations:['list']}];
 const digest='d'.repeat(64);
 const review=JSON.stringify({action:'goal-review',criteria:[{id:'inventory',status:'verified',evidence:[{kind:'list',path:'docs',digest}]}]});
 assert.equal(parseGoalReview(review,{criteria,observedLists:[{path:'docs',digest}]}).criteria[0].status,'verified');
 assert.throws(()=>parseGoalReview(review,{criteria,observedLists:[{path:'docs',digest:'e'.repeat(64)}]}),error=>error.code==='invalid-evidence');
 assert.throws(()=>parseGoalReview(review,{criteria,observedLists:[]}),error=>error.code==='invalid-evidence');
});

test('goal progression completes only after verified evidence and holds on limits',()=>{
 const parsed=parseGoalReview(review('verified'),{criteria:parseGoalPlan(plan,{grantedOperations:['list','read']}).criteria,observedReads:[read]});
 assert.equal(nextGoalDecision({review:parsed,iteration:1}).state,'completed');
 const unmet={criteria:[{id:'readme',status:'unmet',cause:'no mkdir support',evidence:[]}]};
 let state=nextGoalDecision({review:unmet,iteration:1});state=nextGoalDecision({review:unmet,iteration:2,stalledCauses:state.stalledCauses});state=nextGoalDecision({review:unmet,iteration:3,stalledCauses:state.stalledCauses});
 assert.equal(state.reason,'same-cause-three-times');
 assert.equal(nextGoalDecision({review:unmet,iteration:GOAL_MAX_ITERATIONS,stalledCauses:['different']}).reason,'iteration-limit');
 assert.equal(nextGoalDecision({review:unmet,iteration:1,modelCalls:GOAL_DEFAULT_MODEL_CALLS}).reason,'call-limit');
 for(const remaining of [1,2]){
   const decision=nextGoalDecision({review:unmet,iteration:1,modelCalls:GOAL_DEFAULT_MODEL_CALLS-remaining});
   assert.equal(decision.state,'held');assert.match(decision.reason,/3回分/);
 }
 assert.equal(nextGoalDecision({review:unmet,iteration:1,modelCalls:GOAL_DEFAULT_MODEL_CALLS-3}).state,'continue');
 const progress={criteria:[{id:'readme',status:'verified',evidence:[]},{id:'other',status:'unmet',cause:'still waiting',evidence:[]}]};
 const prior={criteria:[{id:'readme',status:'unmet',cause:'missing',evidence:[]},{id:'other',status:'unmet',cause:'still waiting',evidence:[]}]};
 assert.deepEqual(nextGoalDecision({review:progress,previousReview:prior,iteration:2,stalledCauses:['old','old']}).stalledCauses,['other\u001estill waiting']);
});

test('only a prerequisite that could not be confirmed earns one more round',()=>{
 const review=(gate,other='unmet')=>({criteria:[{id:'a',status:gate,cause:'証拠不足'},{id:'b',status:other,cause:'前提待ち'}]}),gates=new Set(['a']);
 assert.equal(nextGoalDecision({review:review('unverifiable'),iteration:1,gates}).state,'continue');
 assert.equal(nextGoalDecision({review:review('unverifiable'),iteration:1}).reason,'owner-decision-needed');
 assert.equal(nextGoalDecision({review:review('unverifiable'),iteration:1,gates:new Set(['b'])}).reason,'owner-decision-needed');
 assert.equal(nextGoalDecision({review:review('unverifiable','unverifiable'),iteration:1,gates}).reason,'owner-decision-needed');
 assert.equal(nextGoalDecision({review:review('unverifiable'),previousReview:review('unmet'),iteration:3,gates:new Set()}).reason,'owner-decision-needed','a gate already retried asks the owner');
 assert.equal(nextGoalDecision({review:review('unverifiable'),iteration:1,gates,modelCalls:GOAL_DEFAULT_MODEL_CALLS}).reason,'call-limit');
 assert.equal(nextGoalDecision({review:{...review('unverifiable'),ownerDecision:{needed:true,reason:'判断'}},iteration:1,gates}).reason,'判断');
});

test('an explicit cleanup request can fix unmet work while historical evidence stays unverifiable',()=>{
 const review={criteria:[{id:'history',status:'unverifiable',cause:'事前の調査記録がない'},{id:'index',status:'unmet',cause:'索引に追記が必要'}]};
 assert.equal(nextGoalDecision({review,iteration:1}).reason,'owner-decision-needed');
 let state=nextGoalDecision({review,iteration:1,continueUnmet:true});assert.equal(state.state,'continue');
 state=nextGoalDecision({review,iteration:2,continueUnmet:true,stalledCauses:state.stalledCauses});
 assert.equal(nextGoalDecision({review,iteration:3,continueUnmet:true,stalledCauses:state.stalledCauses}).reason,'same-cause-three-times');
 assert.equal(nextGoalDecision({review:{...review,ownerDecision:{needed:true,reason:'追加許可が必要'}},iteration:1,continueUnmet:true}).state,'held');
 assert.equal(nextGoalDecision({review:{criteria:[review.criteria[0]]},iteration:1,continueUnmet:true}).reason,'owner-decision-needed');
});
