// Only test inputs and an inert Codex stdio replacement. The normal request
// contract, Core reservations, execution lifecycle and delivery are unchanged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {deflateSync,inflateSync} from 'node:zlib';
import {workspaceRoleStdio} from '../g4b/workspace-role-stdio.mjs';

const objects=new Map();
function gitObject(kind,bytes){const data=Buffer.concat([Buffer.from(`${kind} ${bytes.length}\0`),bytes]);const id=createHash('sha1').update(data).digest('hex');objects.set(id,data);return id;}
const blob=gitObject('blob',Buffer.from('export const clamp=n=>n;\n'));
const tree=(type,name,id)=>gitObject('tree',Buffer.concat([Buffer.from(`${type} ${name}\0`),Buffer.from(id,'hex')]));
const commit=gitObject('commit',Buffer.from(`tree ${tree('40000','src',tree('100644','clamp.mjs',blob))}\nauthor Fixture <fixture@example.invalid> 1700000000 +0000\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\n\nWorkspace preview baseline\n`));
const specimens={new:{goal:'空白区切りの語数を数える新規プロジェクト',entry:'src/index.mjs',symbol:'measure',cases:[['a b',{out:2}],[' ',{out:0}],[' a\tb\nc ',{out:3}]]},
  existing:{goal:'数値を0〜10に収める既存リポジトリの変更',entry:'src/clamp.mjs',symbol:'clamp',cases:[[-1,{out:0}],[4,{out:4}],[11,{out:10}]]}};
function createBaseline(root){
  const git=path.join(root,'synthetic-origin','.git'),file=id=>path.join(git,'objects',id.slice(0,2),id.slice(2));
  fs.mkdirSync(path.join(git,'refs','heads'),{recursive:true});fs.writeFileSync(path.join(git,'HEAD'),'ref: refs/heads/main\n',{flag:'wx'});fs.writeFileSync(path.join(git,'refs','heads','main'),commit+'\n',{flag:'wx'});
  for(const [id,data] of objects){fs.mkdirSync(path.dirname(file(id)),{recursive:true});fs.writeFileSync(file(id),deflateSync(data),{flag:'wx',mode:0o444});}
  return mode=>{if(mode==='new')return {};assert.equal(fs.readFileSync(path.join(git,'refs','heads','main'),'utf8').trim(),commit);for(const [id,data] of objects)assert.deepEqual(inflateSync(fs.readFileSync(file(id))),data);const data=objects.get(blob);return {'src/clamp.mjs':data.subarray(data.indexOf(0)+1).toString('utf8')};};
}
function generated(mode,repair){
  if(mode==='existing')return {'src/clamp.mjs':"import {limit} from './limit.mjs';export const clamp=n=>Math.max(0,Math.min(limit,n));",'src/limit.mjs':`export const limit=${repair?10:9};`,
    'test/main.test.mjs':"import test from 'node:test';import assert from 'node:assert/strict';import {clamp} from '../src/clamp.mjs';test('lower and normal',()=>assert.deepEqual([clamp(-1),clamp(4)],[0,4]));"};
  return {'src/index.mjs':"import {words} from './words.mjs';export const measure=s=>words(s).length;",'src/words.mjs':`export const words=s=>${repair?"s.trim() ? s.trim().split(/\\s+/) : []":"s.trim().split(/\\s+/)"};`,
    'test/main.test.mjs':"import test from 'node:test';import assert from 'node:assert/strict';import {measure} from '../src/index.mjs';test('normal',()=>assert.equal(measure('a b'),2));"};
}
const mock=`import readline from 'node:readline';import {randomUUID} from 'node:crypto';import fs from 'node:fs';import path from 'node:path';
const data=JSON.parse(process.argv[1]),thread=randomUUID(),turn=randomUUID(),emit=x=>console.log(JSON.stringify(x));
for await(const line of readline.createInterface({input:process.stdin})) {const x=JSON.parse(line);
 if(x.method==='thread/start'){emit({id:x.id,result:{thread:{id:thread}}});continue;}
 if(x.method!=='turn/start'||x.params.threadId!==thread)process.exit(11);
 emit({id:x.id,result:{turn:{id:turn}}});emit({method:'turn/started',params:{threadId:thread,turn:{id:turn,status:'inProgress'}}});
 if(data.fail)process.exit(12);
 for(const [file,content] of Object.entries(data.files)){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,content);}
 if(data.output)emit({method:'item/completed',params:{threadId:thread,turnId:turn,item:{type:'agentMessage',text:data.output}}});
 emit({method:'turn/completed',params:{threadId:thread,turn:{id:turn,status:'completed'}}});
}`;
export function workspaceFixtureOptions(c,verification,{failRole}={}){
  assert.ok(/^\/tmp\/lord-b2-fixture-[a-zA-Z0-9]+$/.test(c.root),'synthetic only');
  const beforeFor=createBaseline(c.root);
  return {
    catalog(mode){const s=specimens[mode];return {...s,repoId:mode==='new'?'empty-workspace':'synthetic-origin',commit:mode==='existing'?commit:null,before:beforeFor(mode),verifier:{profile:'relative-esm-v1',entry:s.entry,symbol:s.symbol},classification:'PUBLIC',model:'gpt-6.2-sol',maxJPY:0};},
    preview:true,qualified:()=>true,
    test:(files,config)=>verification('test',{files,config}),verify:(files,cases,verifier)=>verification('verify',{files,cases,verifier}),
    async transport(request){
      const {role,packet,workspace,boundary,deadline}=request,mode=packet.goal===specimens.existing.goal?'existing':'new';
      const files=['writer','repair'].includes(role)?generated(mode,role==='repair'):{};
      let output;if(role==='planner')output=JSON.stringify({steps:['Implement the fixed interface','Add the named test']});
      if(role==='review'){const bad=packet.changes.some(x=>x.path===(mode==='existing'?'src/limit.mjs':'src/words.mjs')&&x.content===generated(mode,false)[x.path]);output=JSON.stringify({digest:packet.digest,verdict:bad?'revise':'accept',findings:bad?['境界値の処理を修正してください。']:[]});}
      const r=await workspaceRoleStdio({request,boundary,deadline,launch:{exe:process.execPath,args:['--input-type=module','-e',mock,JSON.stringify({files,output,fail:failRole===role})],options:{cwd:workspace,env:{HOME:'/tmp',LANG:'C'}}},prepare:async rpc=>({thread:(await rpc('thread/start',{})).thread.id,options:{}})});
      // The inert fixture has a closed, audited program with no descendant spawn.
      return {...r,areaSettled:true};
    }
  };
}
