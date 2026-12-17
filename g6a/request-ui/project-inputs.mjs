export function goalSources(goal,selectedSession,sessions){
  const source=goal?.sources?.at(-1);
  return {
    dialogId:source?.dialogId??selectedSession??sessions[0]?.id??'',
    specId:source?.specificationId??'',
    decisions:source?.decisions??[],
  };
}

export function updateSessionDraft(previous,id,changes){
  const drafts=new Map(previous);
  drafts.set(id,{...previous.get(id),...changes});
  return drafts;
}

export function reconcileSessionDraft(draft,latest){
  const pending=draft?.uncertain;
  if(!pending||latest.nextSeq<=pending.seq)return {};
  // A different tab may have completed the same sequence. Never erase a
  // subsequent edit or a newly selected set of references.
  const matched=latest.turns.some(turn=>turn.seq===pending.seq&&turn.verified&&turn.input===pending.message);
  if(!pending.recorded&&matched&&draft.message.trim()===pending.message&&
    JSON.stringify(draft.keys??[])===JSON.stringify(pending.keys)){
    return {uncertain:null,message:'',keys:[]};
  }
  return {uncertain:null};
}

const encoder=new TextEncoder();

export function utf8Bytes(value){
  return encoder.encode(String(value??'')).length;
}

export function truncateUtf8(value,maxBytes){
  const text=String(value??'');
  if(maxBytes<1)return '';
  let result='',size=0;
  for(const char of text){
    const length=utf8Bytes(char);
    if(size+length>maxBytes)break;
    result+=char;
    size+=length;
  }
  return result;
}

export function draftTitle(message,fallback='新しい相談'){
  const first=String(message??'').split(/\r?\n/).map(line=>line.trim()).find(Boolean)??'';
  const title=truncateUtf8(first.replace(/\s+/g,' ').trim(),160);
  return title||fallback;
}

export function moveSessionDraft(previous,from,to){
  const drafts=new Map(previous);
  if(!from||!to||from===to||!drafts.has(from)||drafts.has(to))return drafts;
  drafts.set(to,drafts.get(from));
  drafts.delete(from);
  return drafts;
}

export const NEW_SESSION_DRAFT_ID='__new__';

export function sessionDraftKey(projectId,sessionId){
  if(!projectId||!sessionId)return null;
  return `project:${projectId}:session:${sessionId}`;
}

export function newSessionDraftKey(projectId){
  return sessionDraftKey(projectId,NEW_SESSION_DRAFT_ID);
}

export function requestDraftKey(projectId){
  if(!projectId)return null;
  return `project:${projectId}:request-draft`;
}

export function consultationBlockReason({current,consultation,uncertain,missing,bytes}={}){
  if(uncertain)return {
    code:'uncertain-send',
    reason:uncertain.recorded?'送信は記録されましたが、会話の表示を確認できません。':'送信結果を確認できません。',
    action:'再送せず、会話を再取得して記録を確認してください。',
  };
  if((bytes??0)>2200)return {
    code:'message-too-long',
    reason:'本文が2200バイトを超えています。',
    action:'送信前に本文を短くしてください。',
  };
  if(missing)return {
    code:'missing-reference',
    reason:'選んだ参照の一部が更新されたか、利用できなくなりました。',
    action:'利用できない参照を外してください。',
  };
  if(!consultation?.canSend)return {
    code:'consultation-unavailable',
    reason:consultation?.reason||'現在このプロジェクトでは相談を送信できません。',
    action:'プロジェクトの状態を確認し、時間をおいて再取得してください。',
  };
  if(!current)return {
    code:'session-missing',
    reason:'送信先の相談がまだありません。',
    action:'送信時に相談を作成するか、既存の相談を選択してください。',
  };
  if(!current.canSend)return {
    code:'session-unavailable',
    reason:'選択中の相談は現在送信できません。',
    action:'会話を再取得するか、別の相談を選択してください。',
  };
  return null;
}

export function referenceBudget(refs) {
  const bytes = new TextEncoder().encode(JSON.stringify(refs)).byteLength;
  return { bytes, overLimit: refs.length > 8 || bytes > 12000 };
}
