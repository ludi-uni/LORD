import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {confirmEmptyDevinResponse,diagnosesDevinModel,findEmptyDevinResponse} from './devin-empty-response.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-empty-response-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'profile'),cwd=path.join(root,'workspace');
  fs.mkdirSync(cwd,{recursive:true});
  const file=path.join(home,'AppData','Roaming','devin','cli','sessions.db');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec('create table sessions(id text,working_directory text,model text,created_at integer,last_activity_at integer);create table message_nodes(session_id text,chat_message text);create table tool_call_state(session_id text)');
  const add=({id='one',created=100,last=101,user='prompt',answer='',finish='stop',request='r1',tools=[],model='swe-2-1-medium'}={})=>{
    db.prepare('insert into sessions values(?,?,?,?,?)').run(id,cwd,model,created,last);
    db.prepare('insert into message_nodes values(?,?)').run(id,JSON.stringify({role:'user',content:user}));
    db.prepare('insert into message_nodes values(?,?)').run(id,JSON.stringify({role:'assistant',content:answer,tool_calls:tools,metadata:{finish_reason:finish,request_id:request}}));
  };
  return {home,cwd,db,add};
}

test('confirms only one dedicated empty Devin response',t=>{
  const f=fixture(t);f.add();f.db.close();
  assert.equal(confirmEmptyDevinResponse({home:f.home,cwd:f.cwd,prompt:'prompt',startedAt:100000,endedAt:101000}),true);
  assert.match(findEmptyDevinResponse({home:f.home,cwd:f.cwd,prompt:'prompt',startedAt:100000,endedAt:101000}).sessionDigest,/^[a-f0-9]{64}$/);
});

test('rejects ambiguity, content, tools, ids and timestamps',t=>{
  for(const change of [
    f=>f.add({answer:'answer'}),f=>f.add({tools:[{}]}),f=>f.add({finish:'length'}),
    f=>{f.add();f.add({id:'two',created:100,last:101});},f=>{f.add();f.add({id:'one',request:'other'});},
    f=>f.add({created:1,last:2}),f=>f.add({user:'other'})
  ]){
    const f=fixture(t);change(f);f.db.close();
    assert.equal(confirmEmptyDevinResponse({home:f.home,cwd:f.cwd,prompt:'prompt',startedAt:100000,endedAt:101000}),false);
  }
});

test('rejects missing, non-dedicated and malformed stores',t=>{
  const f=fixture(t);f.add();f.db.close();
  assert.equal(confirmEmptyDevinResponse({home:f.home,cwd:f.cwd,prompt:'',startedAt:100000,endedAt:101000}),false);
  assert.equal(confirmEmptyDevinResponse({home:f.home,cwd:f.cwd,prompt:'prompt',startedAt:101000,endedAt:100000}),false);
  assert.equal(confirmEmptyDevinResponse({home:path.dirname(f.home),cwd:f.cwd,prompt:'prompt',startedAt:100000,endedAt:101000}),false);
});

test('diagnoses only recorded model names, including the rows of the stopped R72 call',t=>{
  const input=f=>({home:f.home,cwd:f.cwd,prompt:'prompt',startedAt:100000,endedAt:101000});
  const f=fixture(t);f.add({model:'swe-2-1-high'});
  // Devin recorded five identical requests and two identical empty answers.
  const rows=f.db.prepare('select chat_message from message_nodes').all().map(row=>row.chat_message);
  for(let i=0;i<4;i++)f.db.prepare('insert into message_nodes values(?,?)').run('one',rows[0]);
  f.db.prepare('insert into message_nodes values(?,?)').run('one',rows[1]);f.db.close();
  assert.equal(confirmEmptyDevinResponse({...input(f),model:'swe-2-1-high'}),true);
  assert.equal(confirmEmptyDevinResponse(input(f)),false,'another selection must not match');
  assert.equal(confirmEmptyDevinResponse({...input(f),model:'swe-2-max'}),false);
  assert.deepEqual(['swe-2-1','swe-2-1-high','swe-2-max','constructor'].map(diagnosesDevinModel),[true,true,false,false]);
  const g=fixture(t);g.add({model:'swe-2-1-high',answer:'answer'});g.db.close();
  assert.equal(confirmEmptyDevinResponse({...input(g),model:'swe-2-1-high'}),false);
});
