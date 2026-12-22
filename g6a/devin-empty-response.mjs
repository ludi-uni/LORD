// Diagnostics only. This confirms a provider-side empty response from the
// dedicated Devin session store. It never returns session text or promotes a
// held run.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

// Model names Devin wrote for each LORD selection, taken from recorded sessions.
// Unlisted selections stay undiagnosed instead of being guessed.
const recordedModels=new Map([['swe-2-1','swe-2-1-medium'],['swe-2-1-high','swe-2-1-high']]);
export const diagnosesDevinModel=model=>recordedModels.has(model);
// A continuation is a new paid call. Diagnosis support never extends this.
export const continuesDevinModel=model=>model==='swe-2-1';
const fail=()=>false;

function directFile(file){
  const real=fs.realpathSync(file),stat=fs.lstatSync(file);
  return stat.isFile()&&!stat.isSymbolicLink()&&path.resolve(real)===path.resolve(file);
}

const digest=value=>createHash('sha256').update(value,'utf8').digest('hex');

export function findEmptyDevinResponse({home,cwd,prompt,startedAt,endedAt,model='swe-2-1'}){
  try{
    if(!path.isAbsolute(home)||!path.isAbsolute(cwd)||typeof prompt!=='string'||!prompt||
      !Number.isSafeInteger(startedAt)||!Number.isSafeInteger(endedAt)||startedAt>endedAt) return fail();
    const root=path.join(home,'AppData','Roaming','devin','cli');
    const file=path.join(root,'sessions.db');
    const relative=path.relative(root,file);
    if(relative.startsWith('..')||path.isAbsolute(relative)||!directFile(file))return fail();
    const db=new DatabaseSync(file,{readOnly:true,timeout:250});
    try{
      db.exec('pragma query_only=on');
      db.exec('BEGIN');
      const rows=db.prepare(`select id,model,created_at,last_activity_at from sessions where working_directory=? collate nocase
        and created_at between ? and ? limit 2`).all(cwd,Math.floor(startedAt/1000),Math.floor(endedAt/1000));
      if(rows.length!==1||!recordedModels.has(model)||rows[0].model!==recordedModels.get(model)||!Number.isSafeInteger(rows[0].last_activity_at)||
        rows[0].last_activity_at<rows[0].created_at||rows[0].last_activity_at>Math.floor(endedAt/1000))return fail();
      const [session]=rows;
      const messages=db.prepare(`select
        json_extract(chat_message,'$.role') role,
        json_extract(chat_message,'$.content') content,
        json_extract(chat_message,'$.metadata.finish_reason') finish,
        json_extract(chat_message,'$.metadata.request_id') request,
        case when json_type(chat_message,'$.tool_calls')='array' then json_array_length(chat_message,'$.tool_calls') end tools
        from message_nodes where session_id=?
        and json_extract(chat_message,'$.role') in ('user','assistant')`).all(session.id);
      const users=[],answers=[];
      for(const row of messages){
        if(row.role==='user')users.push(row.content);
        else answers.push(row);
      }
      if(new Set(users).size!==1||users[0]!==prompt||!answers.length)return fail();
      const ids=new Set();
      for(const answer of answers){
        if(answer.finish!=='stop'||answer.content!==''||answer.tools!==0||
          typeof answer.request!=='string'||!answer.request)
          return fail();
        ids.add(answer.request);
      }
      if(ids.size!==1)return fail();
      if(db.prepare('select count(*) n from tool_call_state where session_id=?').get(session.id).n!==0)return fail();
      return {sessionId:session.id,sessionDigest:digest(session.id)};
    }finally{db.close();}
  }catch{return fail();}
}

export function confirmEmptyDevinResponse(options){
  return !!findEmptyDevinResponse(options);
}

export function confirmContinuedDevinResponse({home,cwd,prompt,continuationPrompt,sessionId,startedAt,endedAt,result}){
  try{
    if(!path.isAbsolute(home)||!path.isAbsolute(cwd)||typeof prompt!=='string'||!prompt||
      typeof continuationPrompt!=='string'||!continuationPrompt||typeof sessionId!=='string'||!sessionId||
      typeof result!=='string'||!result.trim()||!Number.isSafeInteger(startedAt)||!Number.isSafeInteger(endedAt)||startedAt>endedAt)return fail();
    const root=path.join(home,'AppData','Roaming','devin','cli'),file=path.join(root,'sessions.db');
    if(path.relative(root,file).startsWith('..')||path.isAbsolute(path.relative(root,file))||!directFile(file))return fail();
    const db=new DatabaseSync(file,{readOnly:true,timeout:250});
    try{
      db.exec('pragma query_only=on; BEGIN');
      const session=db.prepare(`select id,model,working_directory,created_at,last_activity_at from sessions where id=?`).get(sessionId);
      if(!session||session.model!==recordedModels.get('swe-2-1')||session.working_directory!==cwd||session.created_at*1000>startedAt+1000||session.last_activity_at*1000>endedAt+1000)return fail();
      const rows=db.prepare(`select json_extract(chat_message,'$.role') role,
        json_extract(chat_message,'$.content') content,
        json_extract(chat_message,'$.metadata.finish_reason') finish,
        json_extract(chat_message,'$.metadata.request_id') request,
        case when json_type(chat_message,'$.tool_calls')='array' then json_array_length(chat_message,'$.tool_calls') end tools
        from message_nodes where session_id=? and json_extract(chat_message,'$.role') in ('user','assistant')
        order by rowid`).all(sessionId);
      // Devin stores the same message more than once. Collapse exact neighbours,
      // then require one unbroken order: request, empty, instruction, final.
      const steps=rows.filter((row,i)=>i===0||['role','content','finish','request','tools'].some(key=>row[key]!==rows[i-1][key]));
      // The CLI ends its printed answer with one newline that the store omits.
      const printed=result.replace(/\r?\n$/,'');
      const [first,empty,again,final]=steps,answered=row=>row.role==='assistant'&&row.finish==='stop'&&row.tools===0&&typeof row.request==='string'&&row.request;
      if(steps.length!==4||first.role!=='user'||first.content!==prompt||again.role!=='user'||again.content!==continuationPrompt||
        !answered(empty)||empty.content!==''||!answered(final)||final.content!==result&&final.content!==printed||empty.request===final.request)return fail();
      if(db.prepare('select count(*) n from tool_call_state where session_id=?').get(sessionId).n!==0)return fail();
      return true;
    }finally{db.close();}
  }catch{return fail();}
}
