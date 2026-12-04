import assert from 'node:assert/strict';

export const boundaryPhases=['preparing','provider-contact-possible','request-intent','request-accepted','terminal-observed','stopped-before-request','outcome-unknown'];
function write(c,id,a,phase,guard=false,consultation=false) {
  assert.ok(!c.db.isTransaction,'boundary must be committed before transport');
  const written=c.u(`insert into events(kind,data,project) select 'execution-boundary',?,?
    where not exists(select 1 from events where project=? and kind='execution-boundary' and json_extract(data,'$.a')=? and json_extract(data,'$.phase')=?)
      and (?=0 or exists(select 1 from attempts t join slot s on s.a=t.a left join jobs j on j.id=t.j where t.a=? and t.j=? and t.state='sending' and
        ((?=0 and j.state='running' and j.approval is not null and j.due>?) or
         (?=1 and json_extract(t.proof,'$.grant.a')=t.a and json_extract(t.proof,'$.grant.id')=t.j
          and json_extract(t.proof,'$.grant.packet')=t.p and json_extract(t.proof,'$.grant.actor')='paired-web-owner'
          and json_extract(t.proof,'$.grant.purpose')='PUBLIC Dialog' and json_extract(t.proof,'$.grant.classification')='PUBLIC'
          and json_extract(t.proof,'$.grant.provider')='openai' and json_extract(t.proof,'$.grant.maxJPY')=0
          and json_extract(t.proof,'$.grant.maxStarts')=1 and json_extract(t.proof,'$.grant.expires')>?))))`,
    JSON.stringify({a,phase,at:Date.now()}),id,id,a,phase,guard?1:0,a,id,consultation?1:0,Date.now(),consultation?1:0,Date.now());
  assert.equal(written.changes,1,'execution observation rejected');
}

// The callbacks guard the actual sending call, not merely the UI. A committed
// intent is conservative: it proves neither socket write nor provider acceptance.
export function executionBoundary(c,id,a,{consultation=false}={}) {
  let intent=false, contact=false, terminal=false;
  return {
    preparing(){write(c,id,a,'preparing');},
    contact(){assert.ok(!intent&&!contact);write(c,id,a,'provider-contact-possible',true,consultation);contact=true;},
    beforeRequest(){assert.ok(!intent&&!terminal);write(c,id,a,'request-intent',true,consultation);intent=true;},
    accepted(){assert.ok(intent&&!terminal);write(c,id,a,'request-accepted');},
    terminal(){assert.ok(intent&&!terminal);terminal=true;write(c,id,a,'terminal-observed');},
    diagnostic({phase,reason,closeObserved,exitCode,stopRequested,jobEmpty}={}){
      // Transport-owned labels and process metadata only; never log RPC frames.
      const label=x=>typeof x==='string'&&/^[A-Za-z][A-Za-z/-]{0,47}$/.test(x)?x:'unclassified';
      c.u("insert into events(kind,data,project) values('workspace-transport-diagnostic',?,?)",JSON.stringify({a,phase:label(phase),reason:label(reason),closeObserved:closeObserved===true,exitCode:Number.isSafeInteger(exitCode)?exitCode:null,stopRequested:stopRequested===true,jobEmpty:jobEmpty===true,at:Date.now()}),id);
    },
    stopped(){
      // Return only an uncertainty flag, never resource-release authority.
      // Missing evidence after a process crash cannot become stopped-before-request.
      if(!intent)write(c,id,a,'stopped-before-request');
      if((contact||intent)&&!terminal)write(c,id,a,'outcome-unknown');
      return (contact||intent)&&!terminal;
    },
    get requestPossible(){return intent;},
    get contactPossible(){return contact;},
  };
}