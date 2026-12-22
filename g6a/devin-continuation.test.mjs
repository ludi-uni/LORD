import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {confirmContinuedDevinResponse} from './devin-empty-response.mjs';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-continuation-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'profile'),cwd=path.join(root,'workspace'),file=path.join(home,'AppData','Roaming','devin','cli','sessions.db');
  fs.mkdirSync(cwd,{recursive:true});fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec('create table sessions(id text,working_directory text,model text,created_at integer,last_activity_at integer);create table message_nodes(session_id text,chat_message text);create table tool_call_state(session_id text)');
  db.prepare('insert into sessions values(?,?,?,?,?)').run('one',cwd,'swe-2-1-medium',100,102);
  const add=(role,content,request,tools=[])=>db.prepare('insert into message_nodes values(?,?)').run('one',JSON.stringify({role,content,...(role==='assistant'?{tool_calls:tools,metadata:{finish_reason:'stop',request_id:request}}:{})}));
  return {db,home,cwd,add};
}

test('accepts exactly one continued answer in the verified empty session',t=>{
  const f=fixture(t),first='original',again='提出してください',result='{"action":"done","output":"ok"}';
  f.add('user',first);f.add('assistant','','first');f.add('user',again);f.add('assistant',result,'second');f.db.close();
  assert.equal(confirmContinuedDevinResponse({home:f.home,cwd:f.cwd,prompt:first,continuationPrompt:again,sessionId:'one',startedAt:100000,endedAt:103000,result}),true);
});

test('rejects changed session evidence or a duplicate continuation answer',t=>{
  for(const mutate of [
    f=>f.add('assistant','reply','first'),
    f=>f.add('user','again'),
    f=>f.add('assistant','result','second',[{}]),
    f=>f.add('assistant','result','third'),
  ]){
    const f=fixture(t);f.add('user','original');f.add('assistant','','first');f.add('user','again');f.add('assistant','result','second');mutate(f);f.db.close();
    assert.equal(confirmContinuedDevinResponse({home:f.home,cwd:f.cwd,prompt:'original',continuationPrompt:'again',sessionId:'one',startedAt:100000,endedAt:103000,result:'result'}),false);
  }
});

test('accepts repeated storage of the same messages but not a changed order',t=>{
  const input=f=>({home:f.home,cwd:f.cwd,prompt:'original',continuationPrompt:'again',sessionId:'one',startedAt:100000,endedAt:103000,result:'result'});
  const twice=(f,...row)=>{f.add(...row);f.add(...row);};
  const f=fixture(t);
  for(let i=0;i<5;i++)f.add('user','original');
  twice(f,'assistant','','first');twice(f,'user','again');twice(f,'assistant','result','second');f.db.close();
  assert.equal(confirmContinuedDevinResponse(input(f)),true);
  const g=fixture(t);
  g.add('user','original');g.add('user','again');g.add('assistant','','first');g.add('assistant','result','second');g.db.close();
  assert.equal(confirmContinuedDevinResponse(input(g)),false);
});
