import assert from 'node:assert/strict';
import test from 'node:test';
import {codexReviewResult} from './codex-review-result.mjs';

const thread='thread-r42', turn='turn-r42';
const notice=(method,params)=>({method,params});
const started=()=>notice('turn/started',{threadId:thread,turn:{id:turn,status:'inProgress'}});
const item=(text,phase='final_answer')=>notice('item/completed',{threadId:thread,turnId:turn,item:{id:phase==='final_answer'?'message-1':phase,type:'agentMessage',phase,text}});
const completed=(items=[])=>notice('turn/completed',{threadId:thread,turn:{id:turn,status:'completed',items}});
const usage=total=>notice('thread/tokenUsage/updated',{threadId:thread,turnId:turn,tokenUsage:{last:{inputTokens:1,outputTokens:2,cachedInputTokens:0},total}});
function collect(rows){const result=codexReviewResult(thread,turn);for(const row of rows)result.observe(row);return result;}
function collectEmptyRegistry(rows,options={emptyMcpRegistry:true}){const result=codexReviewResult(thread,turn,options);for(const row of rows)result.observe(row);return result;}
const registryText=tool=>tool==='list_mcp_resources'?'{"resources":[]}':'{"resourceTemplates":[]}';
function registryItem(id,tool,status='inProgress',extra={}){
  const complete=status==='completed';
  return {type:'mcpToolCall',id,server:'codex',environmentId:null,tool,status,arguments:{},appContext:null,mcpAppUi:null,pluginId:null,readOnlyHint:null,result:complete?{content:[{type:'text',text:registryText(tool)}],structuredContent:null,_meta:null}:null,error:null,durationMs:complete?0:null,startedAtMs:12345,completedAtMs:complete?12345:null,...extra};
}
const registryStarted=(id,tool='list_mcp_resources',extra={})=>notice('item/started',{threadId:thread,turnId:turn,item:registryItem(id,tool,'inProgress',extra)});
const registryCompleted=(id,tool='list_mcp_resources',extra={})=>notice('item/completed',{threadId:thread,turnId:turn,item:registryItem(id,tool,'completed',extra)});

test('collects exactly one explicit final answer after commentary and uses the latest total usage',()=>{
  const result=collect([started(),item('progress','commentary'),usage({inputTokens:5,outputTokens:7,cachedInputTokens:3}),item('independent review','final_answer'),completed()]);
  assert.equal(result.terminal,true);
  assert.deepEqual(result.usage,{inputTokens:5,outputTokens:7,cachedInputTokens:3});
  assert.deepEqual(result.finish(),{text:'independent review',usage:{inputTokens:5,outputTokens:7,cachedInputTokens:3},phases:['commentary','final_answer']});
});

test('does not infer a final answer from the old phase-less JSONL-style item',()=>{
  const result=collect([started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'old',type:'agentMessage',text:'old ambiguous message'}}),completed()]);
  assert.equal(result.terminal,true);
  assert.throws(()=>result.finish(),{message:'codex-review-result-invalid'});
});

test('rejects duplicate, late, empty, oversized, async and tool output',()=>{
  const cases=[
    [started(),item('one'),item('two'),completed()],
    [started(),item('one'),completed(),item('late')],
    [started(),item('   '),completed()],
    [started(),item('x'.repeat(65537)),completed()],
    [started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'async',type:'agentMessage',phase:'final_answer',text:'answer',questions:[]}}),completed()],
    [started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'async',type:'agentMessage',phase:'final_answer',text:'answer',delivery:'async'}}),completed()],
    [started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'',type:'agentMessage',phase:'final_answer',text:'answer'}}),completed()],
    [started(),item('answer'),item('late commentary','commentary'),completed()],
    [started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'tool',type:'commandExecution'}}),completed()]
  ];
  for(const rows of cases)assert.throws(()=>collect(rows).finish(),{message:'codex-review-result-invalid'});
});

test('requires one matching in-progress start and a clean matching completed terminal',()=>{
  const cases=[
    [item('answer'),completed()],
    [started(),started(),item('answer'),completed()],
    [notice('turn/started',{threadId:thread,turn:{id:turn,status:'completed'}}),item('answer'),completed()],
    [started(),item('answer'),notice('turn/completed',{threadId:thread,turn:{id:turn,status:'failed',items:[]}})],
    [started(),item('answer'),notice('turn/completed',{threadId:thread,turn:{id:turn,status:'completed',error:{message:'no'},items:[]}})],
    [started(),item('answer'),notice('turn/completed',{threadId:thread,turn:{id:turn,status:'completed',items:[]}}),completed()]
  ];
  for(const rows of cases)assert.throws(()=>collect(rows).finish(),{message:'codex-review-result-invalid'});
});

test('rejects mismatched identifiers and terminal contradictions but permits an empty or matching summary',()=>{
  const wrong=notice('item/completed',{threadId:'other-thread',turnId:turn,item:{id:'x',type:'agentMessage',phase:'final_answer',text:'answer'}});
  assert.throws(()=>collect([started(),wrong,item('answer'),completed()]).finish(),{message:'codex-review-result-invalid'});
  const matching={id:'message-1',type:'agentMessage',phase:'final_answer',text:'answer'};
  assert.deepEqual(collect([started(),item('answer'),completed([matching])]).finish().text,'answer');
  assert.throws(()=>collect([started(),item('answer'),completed([{...matching,text:'different'}])]).finish(),{message:'codex-review-result-invalid'});
  assert.throws(()=>collect([started(),item('answer'),completed([{id:'tool',type:'commandExecution'}])]).finish(),{message:'codex-review-result-invalid'});
});

test('rejects duplicate message IDs, conflicting summaries and unfinished continuations',()=>{
  const final=item('answer'),transition=item('progress','partial_answer');
  const earlier={...transition,params:{...transition.params,item:{...transition.params.item,id:final.params.item.id}}};
  const next=notice('item/started',transition.params);
  for(const rows of [
    [started(),earlier,final,completed()],
    [started(),final,completed([final.params.item,final.params.item])],
    [started(),final,next,completed([final.params.item])],
    [started(),final,completed([{id:'unexpected',type:'fileChange'}])],
    [started(),final,completed(),usage({inputTokens:2})],
    [started(),final,notice('turn/completed',{threadId:thread,turn:{id:'different',status:'completed',items:[]}})]
  ])assert.throws(()=>collect(rows).finish(),{message:'codex-review-result-invalid'});
});

test('phase-less text never wins even when it looks like a review; usage is independent',()=>{
  const unknown=phase=>notice('item/completed',{threadId:thread,turnId:turn,item:{id:'interim',type:'agentMessage',phase,text:'{"action":"goal-review"}'}});
  for(const phase of [null,undefined,'unknown']){
    const result=collect([started(),unknown(phase),item('answer'),usage({inputTokens:12,outputTokens:2}),completed()]);
    assert.throws(()=>result.finish(),{message:'codex-review-result-invalid'});
    assert.deepEqual(result.usage,{inputTokens:12,outputTokens:2});
  }
  const result=collect([started(),item('still provisional','partial_answer'),item('verified'),completed([item('verified').params.item])]);
  assert.deepEqual(result.finish().phases,['partial_answer','final_answer']);
});

test('ignores deltas and harmless metadata for the correct turn, but not errors',()=>{
  const result=collect([started(),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'user',type:'userMessage'}}),notice('item/completed',{threadId:thread,turnId:turn,item:{id:'reasoning',type:'reasoning'}}),notice('item/agentMessage/delta',{threadId:thread,turnId:turn,delta:'not final'}),notice('thread/name/updated',{threadId:thread}),item('answer'),completed()]);
  assert.equal(result.finish().text,'answer');
  assert.throws(()=>collect([started(),notice('error',{threadId:thread,turnId:turn,error:{message:'failure'}}),item('answer'),completed()]).finish(),{message:'codex-review-result-invalid'});
});

test('allows only a verified empty built-in MCP registry around the unique final answer',()=>{
  const answer=item('review complete').params.item;
  for(const summary of [[],[answer],[registryCompleted('i1').params.item,registryCompleted('i2','list_mcp_resource_templates').params.item,answer]]){
    const result=collectEmptyRegistry([
      started(),registryStarted('i1'),registryStarted('i2','list_mcp_resource_templates'),item('checking','commentary'),
      usage({inputTokens:21696,cachedInputTokens:10743,outputTokens:81}),registryCompleted('i2','list_mcp_resource_templates'),registryCompleted('i1'),
      item('review complete'),usage({inputTokens:22000,cachedInputTokens:11000,outputTokens:100}),completed(summary)
    ]);
    assert.deepEqual(result.finish(),{text:'review complete',usage:{inputTokens:22000,cachedInputTokens:11000,outputTokens:100},phases:['commentary','final_answer']});
  }
});

test('does not allow empty-registry MCP calls without the verified-host flag',()=>{
  const rows=[started(),registryStarted('i1'),registryCompleted('i1'),item('answer'),completed()];
  for(const options of [{}, {emptyMcpRegistry:false}])assert.throws(()=>collectEmptyRegistry(rows,options).finish(),{message:'codex-review-result-invalid'});
});

test('empty list recognition never accepts provider content, another operation or a conflicting summary',()=>{
  const tool='list_mcp_resources',end=registryCompleted('index').params.item;
  const final=item('answer');
  for(const extra of [
    {tool:'read_mcp_resource'},{tool:'list_mcp_resource_templates'},{arguments:{server:'codex'}},{arguments:[]},
    {environmentId:'unexpected'},{pluginId:'app'},{error:{}},{status:'failed'},{startedAtMs:12344},
    {durationMs:-1},{completedAtMs:12344},{extraField:'not a receipt'},
    {result:null},{result:{...end.result,structuredContent:{}}},{result:{...end.result,_meta:{}}},
    {result:{...end.result,content:[...end.result.content,{type:'text',text:'extra'}]}}
  ]){
    const bad=registryCompleted('index',tool,extra);
    for(const rows of [
      [started(),registryStarted('index'),bad,final,completed()],
      [started(),registryStarted('index'),registryCompleted('index'),final,completed([bad.params.item,final.params.item])]
    ])assert.throws(()=>collectEmptyRegistry(rows).finish(),{message:'codex-review-result-invalid'});
  }
});

test('rejects forged, mixed, foreign, open, summarized late, or answerless empty-registry MCP calls',()=>{
  const final=item('answer');
  const forged=registryItem('i1','list_mcp_resources','completed',{result:{content:[{type:'text',text:'{"resources":[{"uri":"forged"}]}'}],structuredContent:null,_meta:null}});
  const cases=[
    [started(),registryStarted('i1'),notice('item/completed',{threadId:thread,turnId:turn,item:forged}),final,completed()],
    [started(),registryStarted('i1','list_mcp_resources',{server:'other'}),registryCompleted('i1'),final,completed()],
    [started(),registryStarted('i1'),registryCompleted('i1','list_mcp_resources',{arguments:{uri:'x'}}),final,completed()],
    [started(),registryStarted('i1','list_mcp_resources',{appContext:{forged:true}}),registryCompleted('i1'),final,completed()],
    [started(),registryCompleted('i1'),final,completed()],
    [started(),registryStarted('i1'),registryStarted('i1'),registryCompleted('i1'),final,completed()],
    [started(),registryStarted('i1'),notice('item/completed',{threadId:thread,turnId:turn,item:{type:'reasoning',id:'i1'}}),final,completed()],
    [started(),final,registryStarted('i1'),registryCompleted('i1'),completed()],
    [started(),registryStarted('i1'),registryCompleted('i2'),final,completed()],
    [started(),registryStarted('i1'),registryCompleted('i1'),registryCompleted('i1'),final,completed()],
    [started(),registryStarted('i1'),notice('item/completed',{threadId:'foreign',turnId:turn,item:registryItem('i1','list_mcp_resources','completed')}),final,completed()],
    [started(),registryStarted('i1'),final,completed()],
    [started(),registryStarted('i1'),registryCompleted('i1'),final,completed([registryItem('unobserved','list_mcp_resources','completed')])],
    [started(),registryStarted('i1'),registryCompleted('i1'),final,completed(),registryCompleted('i2')],
    [started(),registryStarted('i1'),registryCompleted('i1'),completed()]
  ];
  for(const rows of cases)assert.throws(()=>collectEmptyRegistry(rows).finish(),{message:'codex-review-result-invalid'});
});
