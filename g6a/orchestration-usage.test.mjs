import assert from 'node:assert/strict';
import test from 'node:test';
import {parseCodexExecResult,parseClaudeResult,invokeCli} from './orchestration-cli.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';

test('Codex JSONL accepts one final agent message and closed turn usage',()=>{
  const text=['{"type":"thread.started"}','{"type":"item.completed","item":{"type":"agent_message","text":"done"}}','{"type":"turn.completed","usage":{"input_tokens":3,"cached_input_tokens":1,"output_tokens":2}}'].join('\n');
  assert.deepEqual(parseCodexExecResult(text),{text:'done',usage:{inputTokens:3,cachedInputTokens:1,outputTokens:2}});
});
test('Codex JSONL rejects malformed, duplicate terminal, and status error frames',()=>{
  for(const text of ['{','{"type":"item.completed","item":{"type":"agent_message","text":"a"}}\n{"type":"turn.completed"}\n{"type":"turn.completed"}','{"type":"turn.failed"}'])assert.throws(()=>parseCodexExecResult(text));
});
test('Claude usage keeps unknown values absent and supports structured final text',()=>{
  const value=parseClaudeResult(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'done',usage:{input_tokens:0},model:'opus'}));
  assert.equal(value.text,'done');assert.deepEqual(value.diagnostic.providerUsage,{input_tokens:0});
});

const answer=(text,phase)=>JSON.stringify({type:'item.completed',item:{type:'agent_message',text,phase}});
const completed=JSON.stringify({type:'turn.completed',usage:{input_tokens:0,output_tokens:3}});
test('Codex preserves only the explicit final answer and never treats a progress message as final',()=>{
  const frames=[answer('progress','commentary'),answer('draft','partial_answer'),answer('done','final_answer'),completed];
  assert.equal(parseCodexExecResult(frames.join('\n')).text,'done');
  for(const invalid of [[answer('progress','commentary')],[answer('draft','partial_answer')],
    [answer('one'),answer('two')],[answer('one','final_answer'),answer('two','final_answer')],
    [answer('text','final_answer'),answer('more','commentary')]]){
    assert.throws(()=>parseCodexExecResult([...invalid,completed].join('\n')));
  }
});

for(const id of ['codex','claude'])test(id+': a normal dispatch returns only final text and safe usage from a fixture process',async t=>{
  const home=mkdtempSync(join(tmpdir(),'lord-usage-'));
  const keys=['LORD_CLI_'+id.toUpperCase()+'_CONFIG_DIR','LORD_CLI_'+id.toUpperCase()+'_PATH'];
  const previous=keys.map(key=>process.env[key]);
  t.after(()=>{
    keys.forEach((key,index)=>{if(previous[index]===undefined)delete process.env[key];else process.env[key]=previous[index];});
    rmSync(home,{recursive:true,force:true});
  });
  process.env[keys[0]]=home;process.env[keys[1]]=process.execPath;
  const observations=[],events=[];
  const result=await invokeCli(id,'fixture task',{cwd:home,signal:AbortSignal.timeout(5000),
    onBeforeContact:()=>events.push('check'),onContact:()=>events.push('contact'),onUsage:value=>observations.push(value),
    spawnProcess(binary,args,options){
      events.push('spawn');
      assert.equal(binary,process.execPath);
      assert.equal(options.shell,false);
      const isCodex=id==='codex';
      assert.equal(isCodex?args.includes('--json'):args[args.indexOf('--output-format')+1]==='json',true);
      const output=isCodex?[answer('progress','commentary'),answer('done','final_answer'),completed].join('\n'):
        JSON.stringify({type:'result',subtype:'success',result:'done',is_error:false,usage:{input_tokens:0,output_tokens:3},total_cost_usd:0.001,model:'opus',session_id:args[args.indexOf('--session-id')+1]});
      return spawn(process.execPath,['-e',"process.stdin.resume();process.stderr.write('secret-stderr');process.stdout.write("+JSON.stringify(output)+");"],options);
    }});
  assert.equal(result,'done');assert.deepEqual(events,['check','contact','spawn']);
  assert.deepEqual(observations,[{inputTokens:0,outputTokens:3,...(id==='claude'?{model:'opus',estimatedUSD:0.001}:{})}]);
});
