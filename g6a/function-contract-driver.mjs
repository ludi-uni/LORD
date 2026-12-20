// This parent runs in the offline runner. Only it can read the private
// examples and emit a verdict. Neither child stream is forwarded to the log.
import {fork} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';

async function inspect(){
  const {moduleFile,exportName,cases}=JSON.parse(readFileSync('/cache/contract.json','utf8'));
  // Execute in both orders in one process to expose dependence on prior calls.
  const sequence=[...cases,...cases.toReversed()];
  const child=fork('/cache/observe.mjs',[],{
    execArgv:['--permission','--allow-fs-read=/src','--allow-fs-read=/cache/observe.mjs'],
    serialization:'advanced',silent:true,timeout:15000,killSignal:'SIGKILL'
  });
  let output=true,messages=0,reply,error=false;
  child.stdout.on('data',()=>{output=false;});
  child.stderr.on('data',()=>{output=false;});
  child.on('error',()=>{error=true;});
  child.on('message',value=>{messages++;reply=value;});
  const done=new Promise(resolve=>child.once('close',(code,signal)=>resolve(code===0&&!signal)));
  child.stdin.end();
  child.send({moduleFile,exportName,inputs:sequence.map(row=>structuredClone(row.args))});
  if(!await done||error||messages!==1)throw Error();
  if(isDeepStrictEqual(reply,{invalid:'candidate-failed'}))return reply;
  const {input,state,values}=reply;
  if(typeof input!=='boolean'||typeof state!=='boolean'||!Array.isArray(values)||values.length!==sequence.length||
    Object.keys(reply).length!==3)throw Error();
  const result=sequence.every(({expected},i)=>isDeepStrictEqual(values[i],expected));
  const checks=Object.entries({result,input,output,state}).map(([id,pass])=>({id,pass}));
  return {checks};
}

const report=await inspect().catch(()=>({invalid:'inspection-error'}));
process.stdout.write(JSON.stringify({version:1,...report})+'\n');
process.exitCode=report.checks?.every(c=>c.pass)?0:1;
