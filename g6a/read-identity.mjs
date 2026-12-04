import {explicitId} from './request-identity.mjs';
import {hashText,parseRecord} from './read-consent.mjs';

const time=t=>Number.isSafeInteger(t)&&t>0?t:null;
const kinds=new Set(['improvement','derivation','branch']);
const validReason=r=>r.kind==='job'?r.evidence==='contract-handoff':
  ['new-consultation','carry-confirmed','improvement-fork'].includes(r.evidence);

// Inputs are already scoped to visible records. Neither a membership nor a relation
// participates in authorization. In particular never enumerate a request's hidden members.
export function withExplicit(legacy,dialogs,jobs,drafts,known,memberRows,relationRows) {
  const member=new Map(), disputed=new Set(), handovers=new Map(legacy.handovers), roots=new Map(), marked=new Map();
  for(const r of memberRows) {
    const key=r.kind+':'+r.record_id;
    if(member.has(key)||!explicitId(r.request_id)||!known.has(r.request_id)||!validReason(r)||!time(r.recorded_at)) disputed.add(key);
    else member.set(key,r);
  }
  const origins=new Map();
  for(const [key,r] of member) if(r.kind==='dialog'&&r.evidence!=='carry-confirmed') {
    if(origins.has(r.request_id)){disputed.add(key);disputed.add(origins.get(r.request_id));}
    else origins.set(r.request_id,key);
  }
  const carryTo=new Map();
  for(const [to,links] of handovers) {
    const r=member.get('dialog:'+to), from=links[0]?.from;
    if(!r)continue;
    const same=from&&from!==to&&member.get('dialog:'+from)?.request_id===r.request_id;
    if(r.evidence!=='carry-confirmed'||!same||disputed.has('dialog:'+from)) disputed.add('dialog:'+to);
    else carryTo.set(to,from);
  }
  for(const [key,r] of member) if(r.evidence==='carry-confirmed') {
    const seen=new Set();let next=r.record_id;
    while(carryTo.has(next)&&!seen.has(next)){seen.add(next);next=carryTo.get(next);}
    if(seen.has(next)||member.get('dialog:'+next)?.evidence==='carry-confirmed'||disputed.has('dialog:'+next)) disputed.add(key);
  }
  const candidate=[];
  for(const group of legacy.requests) {
    const records=[...group.dialogs.map(id=>'dialog:'+id),...group.jobs.map(id=>'job:'+id)];
    const ids=new Set(records.flatMap(k=>member.has(k)?[member.get(k).request_id]:[]));
    if(ids.size>1||records.some(k=>disputed.has(k))||ids.size&&group.issues.some(i=>i!=='carry-continuity-unconfirmed')) {
      // Preserve the individual records but don't resolve an ambiguous explicit URL.
      for(const id of ids)disputed.add(id);
      for(const k of records)disputed.add(k);
    }
    const id=ids.size===1?[...ids][0]:null;
    // Explicit job membership is corroborated by the existing job to dialog evidence.
    if(id&&group.jobs.some(j=>member.has('job:'+j))&&!group.dialogs.some(d=>member.get('dialog:'+d)?.request_id===id)) {
      disputed.add(id);for(const k of records)disputed.add(k);
    }
    candidate.push({group,records,id});
    if(id)roots.set(group.id,id);
  }
  for(const [key,r] of member) if(disputed.has(key))disputed.add(r.request_id);
  const visibleIds=new Set(candidate.map(x=>x.id).filter(Boolean));
  const relations=[];
  for(const [legacyId,links] of legacy.relations) for(const link of links) {
    const from=roots.get(legacyId)??legacyId,to=roots.get(link.toRequestId)??link.toRequestId;
    relations.push({...link,from,to});
  }
  for(const r of relationRows) {
    if(!visibleIds.has(r.from_id)||!visibleIds.has(r.to_id))continue;
    if(!kinds.has(r.kind)||!time(r.recorded_at)){disputed.add(r.from_id);continue;}
    if(r.kind==='improvement') {
      // A visible child alone must not disclose a parent whose only witness is private.
      const fork=[...member.values()].some(m=>m.kind==='dialog'&&m.request_id===r.from_id&&m.evidence==='improvement-fork'&&
        (drafts.get(m.record_id)??[]).some(d=>d.rev===1&&member.get('job:'+parseRecord(d.source)?.parentJob)?.request_id===r.to_id&&jobs.has(parseRecord(d.source)?.parentJob)));
      if(!fork&&!relations.some(e=>e.from===r.from_id&&e.to===r.to_id&&e.kind==='improvement'))continue;
    }
    const i=relations.findIndex(x=>x.from===r.from_id&&x.to===r.to_id);
    if(i>=0&&relations[i].kind!==r.kind){disputed.add(r.from_id);disputed.add(r.to_id);continue;}
    const record={from:r.from_id,to:r.to_id,toRequestId:r.to_id,kind:r.kind,source:'request_relations',recordedAt:r.recorded_at,
      ...(r.kind==='improvement'?{evidence:'improvement-fork'}:{})};
    if(i>=0)relations[i]={...relations[i],...record};else relations.push(record);
  }
  const next=new Map();
  for(const e of relations){if(!next.has(e.from))next.set(e.from,[]);next.get(e.from).push(e.to);}
  function reaches(from,to){const seen=new Set(), todo=[from];while(todo.length){const n=todo.pop();if(n===to)return true;if(seen.has(n))continue;seen.add(n);for(const v of next.get(n)??[])todo.push(v);}return false;}
  for(const e of relations)if(reaches(e.to,e.from)){disputed.add(e.from);disputed.add(e.to);}

  const requests=[],owner=new Map(), aliases=new Map();
  const put=g=>{requests.push(g);for(const d of g.dialogs)owner.set('dialog:'+d,g.id);for(const j of g.jobs)owner.set('job:'+j,g.id);};
  for(const {group,records,id} of candidate) {
    if(disputed.has(group.id)||records.some(k=>disputed.has(k))||id&&disputed.has(id)) {
      for(const k of records) {
        const [kind,record]=k.split(':');
        put({id:'single-'+hashText(JSON.stringify([k])),identity:'single',dialogs:kind==='dialog'?[record]:[],jobs:kind==='job'?[record]:[],
          issues:[...group.issues,'explicit-identity-unconfirmed'],source:[kind==='dialog'?dialogs.get(record).source:'jobs']});
      }
      continue;
    }
    if(!id){put(group);aliases.set(group.id,group.id);continue;}
    if(!marked.has(id)){const g={id,identity:'explicit',dialogs:[],jobs:[],issues:[],source:['request_members'],membership:[],createdAt:time(known.get(id))};marked.set(id,g);put(g);}
    const g=marked.get(id);g.dialogs.push(...group.dialogs);g.jobs.push(...group.jobs);
    g.source.push(...group.source);
    g.issues.push(...group.issues.filter(i=>i!=='carry-continuity-unconfirmed'||!group.dialogs.every(d=>carryTo.has(d))));
    for(const k of records) {
      const r=member.get(k),[kind,recordId]=k.split(':');
      g.membership.push({kind,recordId,evidence:r?.evidence??'legacy-corroboration',recordedAt:r?.recorded_at??null});
      owner.set(k,id);
      if(kind==='dialog'&&carryTo.has(recordId))handovers.set(recordId,handovers.get(recordId).map(h=>({...h,identity:'confirmed',evidence:'request_members.carry-confirmed'})));
    }
    aliases.set(id,id);
  }
  const projected=new Map();
  for(const {from,to,...r} of relations)if(aliases.has(from)&&aliases.has(to)&&from!==to){
    if(!projected.has(from))projected.set(from,[]);projected.get(from).push(r);
  }
  return {requests,owner,relations:projected,handovers};
}