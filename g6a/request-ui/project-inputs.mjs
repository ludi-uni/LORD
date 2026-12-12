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
