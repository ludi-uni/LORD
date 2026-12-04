import {hashText,parseRecord} from './read-consent.mjs';

// Only entities already authorized for projection enter the graph. In particular a
// reverse reference cannot grant access to a job, dialog, or parent.
export function groupRequests(dialogs,jobs,links,carries,drafts,legacyDrafts) {
  const byJob=new Map(), handovers=new Map(), issues=new Map(), members=new Map(), parent=new Map();
  const addIssue=(key,reason)=>{if(!issues.has(key)) issues.set(key,[]); if(!issues.get(key).includes(reason)) issues.get(key).push(reason);};
  const claim=(id,d,source)=>{if(!byJob.has(id)) byJob.set(id,[]); byJob.get(id).push({d,source});};
  const refs=new Map();
  for (const l of links) if (jobs.has(l.job)&&jobs.get(l.job).access!=='archive') {
    claim(l.job,l.id,'b3Contract');
    refs.set(l.job,l);
    const row=(drafts.get(l.id)??[]).find(r=>r.rev===l.rev);
    const s=jobs.get(l.job).contract?.source;
    if (!row||typeof row.raw!=='string'||row.digest!==hashText(row.raw)||s?.revision!==l.rev||s.draftDigest!==row.digest) addIssue('job:'+l.job,'contract-specification-unconfirmed');
  }
  for (const [id,d] of dialogs) if (jobs.has(d.project)&&jobs.get(d.project).access!=='archive') claim(d.project,id,'pureDialog.project');
  for (const [id,j] of jobs) {
    const s=j.contract?.source, l=refs.get(id);
    if (!s) continue;
    if (Object.hasOwn(s,'conversation')) {
      // In an amendment the copied conversation is the source of the parent draft,
      // not another claim on the amendment. Confirm that provenance on its own row.
      const d=l&&(drafts.get(l.id)??[]).find(r=>r.rev===l.rev), from=parseRecord(d?.source);
      if (!(l&&s.parentJob&&from?.parentJob===s.parentJob&&from.conversation===s.conversation&&from.parentDraft===s.parentDraft&&from.parentContract===s.parentContract)) {
        claim(id,s.conversation,'jobs.body.source.conversation');
        if (!l && !(legacyDrafts.get(s.conversation)??[]).some(r=>r.rev===s.revision&&typeof r.raw==='string'&&hashText(r.raw)===s.digest)) addIssue('job:'+id,'contract-specification-unconfirmed');
      }
    }
    if (Object.hasOwn(s,'parentJob')) {
      if (!jobs.has(s.parentJob)) addIssue('job:'+id,'relation-target-unavailable');
      else parent.set(id,s.parentJob);
    }
  }
  const carryParent=new Map();
  for (const c of carries) if (dialogs.has(c.id)) {
    const known=dialogs.has(c.parent);
    handovers.set(c.id,[{...(known?{from:c.parent}:{}),revision:Number.isSafeInteger(c.rev)?c.rev:null,
      identity:'unconfirmed',source:'b3Carry'}]);
    addIssue('dialog:'+c.id,known?'carry-continuity-unconfirmed':'carry-target-unavailable');
    if (known) carryParent.set(c.id,c.parent);
  }
  function markCycles(edges,tag,reason) {
    const done=new Set();
    for (const x of edges.keys()) {
      const seen=new Map(); let y=x;
      while(edges.has(y)&&!done.has(y)&&!seen.has(y)) { seen.set(y,seen.size);y=edges.get(y); }
      if(seen.has(y)) for(const [id,i] of seen) if(i>=seen.get(y)) addIssue(tag+id,reason);
      for(const id of seen.keys()) done.add(id);
    }
  }
  markCycles(carryParent,'dialog:','carry-cycle');
  markCycles(parent,'job:','relation-cycle');
  for (const [id,d] of dialogs) if (d.ambiguous) addIssue('dialog:'+id,'dialog-identity-conflict');
  const dialogOf=new Map();
  for (const [id,cs] of byJob) {
    if (cs.some(c=>!dialogs.has(c.d))) addIssue('job:'+id,'membership-target-unavailable');
    if (new Set(cs.map(c=>c.d)).size!==1) addIssue('job:'+id,'multiple-membership-candidates');
    else if (!issues.has('job:'+id)&&!issues.get('dialog:'+cs[0].d)?.some(x=>x==='carry-cycle'||x==='dialog-identity-conflict')) dialogOf.set(id,cs[0].d);
  }
  for (const [id,p] of parent) if (p===id||dialogOf.has(id)&&dialogOf.get(id)===dialogOf.get(p)) {
    addIssue('job:'+id,'membership-relation-conflict'); addIssue('job:'+p,'membership-relation-conflict');
  }
  for (const [id,ds] of dialogOf) if (!issues.has('job:'+id)) {
    if(!members.has(ds)) members.set(ds,[]); members.get(ds).push(id);
  } else dialogOf.delete(id);
  const requests=[], owner=new Map(), relations=new Map();
  function group(ds,js) {
    const keys=[...ds.map(x=>'dialog:'+x),...js.map(x=>'job:'+x)].sort();
    const identity=keys.length>1?'derived':'single', id=identity+'-'+hashText(JSON.stringify(keys));
    for (const key of keys) owner.set(key,id);
    requests.push({id,identity,dialogs:ds,jobs:js,issues:keys.flatMap(key=>issues.get(key)??[]),
      source:[...ds.map(d=>dialogs.get(d).source),...js.flatMap(j=>['jobs',...(dialogOf.has(j)?byJob.get(j).map(x=>x.source):[])])]});
  }
  for(const d of dialogs.keys()) group([d],members.get(d)??[]);
  for(const j of jobs.keys()) if(!dialogOf.has(j)) group([],[j]);
  for(const [j,p] of parent) {
    if([j,p].some(x=>issues.get('job:'+x)?.some(v=>['relation-cycle','membership-relation-conflict'].includes(v)))) continue;
    const from=owner.get('job:'+j),to=owner.get('job:'+p);
    if(!relations.has(from)) relations.set(from,[]);
    relations.get(from).push({kind:'improvement',fromPlanId:j,toPlanId:p,toRequestId:to,source:'jobs.body.source.parentJob'});
  }
  return {requests,owner,relations,handovers};
}