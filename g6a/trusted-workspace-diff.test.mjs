import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {trustedProjectFiles} from './trusted-project-files.mjs';
import {workspaceStage,workspaceOperationLabels as labels} from './trusted-workspace-stage.mjs';
import {sha256} from './tree-store-v2.mjs';

const name='demo.mjs',initial='\ufeffA\r\nB\r\nC\r\n';
const read={action:'read',path:name,offset:0};
const write=(edits,base=initial)=>({action:'write',path:name,before:sha256(base),edits});
const append=write([{append:'tail'}]);

async function exercise(t,ops,{content=initial,role='worker',mode='edit',editMode='diff-v1',onTurn,files:wrap}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-diff-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'project'));
  const file=path.join(root,'project',name);
  fs.writeFileSync(file,content);
  const files=trustedProjectFiles(root,'project');
  const audit=[],prompts=[];
  const operations=[labels.read,labels.list,...(mode==='edit'?[labels.write,labels.mkdir]:[])];
  const permission={operations,expires:Date.now()+60000};
  const output=await workspaceStage({prompt:'task',role,mode,files:wrap?wrap(files):files,registeredPath:name,
    editMode,strictActions:true,turnBudget:ops.length+1,permission,record:op=>audit.push(op),check:()=>{},
    invoke:async prompt=>{
      const turn=prompts.length;
      prompts.push(prompt);
      onTurn?.(turn,file);
      return JSON.stringify(ops[turn]??{action:'done',output:'done'});
    }});
  assert.equal(output,'done');
  return {text:fs.readFileSync(file,'utf8'),audit,prompts,entries:fs.readdirSync(path.dirname(file))};
}

test('worker writes one atomic set of literal edits using the fully observed digest',async t=>{
  const edits=[{old:'C',new:'🐈'},{old:'A',new:'$$'}];
  const result=await exercise(t,[read,write(edits)]);
  assert.equal(result.text,'\ufeff$$\r\nB\r\n🐈\r\n');
  assert.deepEqual(result.audit.map(op=>op.action),['read','write-requested','updated']);
  const [,intent,receipt]=result.audit;
  assert.equal(intent.before,sha256(initial));assert.equal(receipt.digest,sha256(result.text));
  assert.equal(intent.editMode,'diff-v1');assert.equal(intent.editCount,2);
  assert.doesNotMatch(JSON.stringify(result.audit),/🐈|\$\$|content|"old"|"new"/);
  assert.match(result.prompts[0],/"edits"/);
  assert.doesNotMatch(result.prompts[0],/"content"/);
  assert.deepEqual(result.entries,[name]);
});

test('append to an empty existing file, require a new read before editing the new version',async t=>{
  const first=write([{append:'initial'}],''),second=write([{append:'!'}],'initial');
  const r=await exercise(t,[read,first,second,read,second],{content:''});
  assert.equal(r.text,'initial!');
  assert.deepEqual(r.audit.map(op=>op.action),['read','write-requested','updated','read','write-requested','updated']);
});

test('diff mode rejects missing or partial reads, a stale base, a new file, mixed and full writes',async t=>{
  const long='a'.repeat(12001),change=write([{append:'!'}],long);
  const r=await exercise(t,[change,read,change,{...read,offset:12000},append,
    {...change,before:null,path:'new.mjs'},{...change,content:'mixed'},
    {action:'write',path:name,before:sha256(long),content:'full'},{...change,extra:'x'}],{content:long});
  assert.equal(r.text,long);assert.deepEqual(r.entries,[name]);
  assert.deepEqual(r.audit.map(op=>op.action),['read','read']);
  assert.ok(r.audit.at(-1).complete);
});

test('no partial changes, leaked snippets or write intents after an invalid edit',async t=>{
  const value='sensitive-replacement';
  const r=await exercise(t,[read,write([{old:'A',new:value},{old:'missing-anchor',new:'x'}]),append]);
  assert.equal(r.text,initial+'tail');
  assert.match(r.prompts[2],/置換|一致/);
  assert.doesNotMatch(r.prompts[2],/sensitive-replacement|missing-anchor/);
  assert.equal(r.audit.filter(row=>row.action==='write-requested').length,1);
});

test('an external change after a complete read cannot be overwritten or disclosed',async t=>{
  const r=await exercise(t,[read,append],{onTurn:(turn,file)=>{if(turn===1)fs.writeFileSync(file,'other change');}});
  assert.equal(r.text,'other change');
  assert.doesNotMatch(r.prompts.at(-1),/other change/);
  assert.deepEqual(r.audit.map(op=>op.action),['read']);
});

test('the file size limit applies to the reconstructed contents, with no partial write',async t=>{
  const long='a'.repeat(262144);
  const ops=Array.from({length:Math.ceil(long.length/12000)},(_,i)=>({...read,offset:i*12000}));
  const r=await exercise(t,[...ops,write([{append:'!'}],long)],{content:long});
  assert.equal(r.text,long);
  assert.equal(r.audit.some(op=>op.action==='updated'),false);
  assert.deepEqual(r.entries,[name]);
});

test('non-worker roles and the ordinary full-write contract do not accept edits',async t=>{
  for(const options of [{role:'reviewer',mode:'read'},{role:'planner'},{editMode:null}]){
    const r=await exercise(t,[read,append],options);
    assert.equal(r.text,initial);
    assert.deepEqual(r.audit.map(op=>op.action),['read']);
    assert.doesNotMatch(r.prompts[0],/"edits"/);
  }
  const full=await exercise(t,[read,{action:'write',path:name,before:sha256(initial),content:'whole'}],{editMode:null});
  assert.equal(full.text,'whole');
  assert.deepEqual(full.audit.at(-1),{action:'updated',path:name,digest:sha256('whole')});
});
