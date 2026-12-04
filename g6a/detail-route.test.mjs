import test from 'node:test';
import assert from 'node:assert/strict';
import {detailComposer, openSystemFromSpec, systemSpecOrigin} from './request-ui/detail-route.mjs';

test('a scoped consultation selects only the linked conversation, including during loading',()=>{
  const conversations=[{id:'a'},{id:'b'}];
  const select=(planId,planDialog,tab=0)=>detailComposer(conversations,tab,planId,planDialog,'a');
  assert.equal(select('plan-b','b').id,'b');
  assert.equal(select('plan-b','b',1).id,'b');
  assert.equal(select('plan-b',null),undefined);
  assert.equal(select('plan-b','other'),undefined);
  assert.equal(select(null,null).id,'a');
  assert.equal(detailComposer([{id:'single'}],0,'legacy',null,null,false),undefined);
  assert.equal(detailComposer([{id:'single'}],0,'legacy',null,null,true).id,'single');
  assert.equal(detailComposer([{id:'single'}],0,'legacy','outside',null,true),undefined);
});

test('only a system entry opened from a valid specification remembers its exact origin',()=>{
  const request='req-12345678-1234-4567-89ab-123456789abc';
  const origin='#request='+request+'&tab=1&plan=plan-b';
  const entries=[{href:'https://example.test/'+origin,state:{projectRunList:{existing:true}}}],events=[];
  const win={
    get location(){return new URL(entries.at(-1).href);},
    history:{pushState(state,_,hash){entries.push({state:structuredClone(state),href:new URL(hash,entries.at(-1).href).href});}},
    HashChangeEvent:class{constructor(_,data){Object.assign(this,data);}},
    dispatchEvent(e){events.push(e);}
  };
  const click={button:0,preventDefault(){this.defaultPrevented=true;},currentTarget:{getAttribute:()=>'#system'}};
  for(const modified of [{ctrlKey:true},{metaKey:true},{altKey:true},{shiftKey:true},{button:1},{defaultPrevented:true}]){
    openSystemFromSpec({...click,...modified},win);
    assert.equal(entries.length,1);
  }
  openSystemFromSpec(click,win);
  assert.equal(click.defaultPrevented,true);
  assert.deepEqual(entries[0].state,{projectRunList:{existing:true}});
  assert.equal(entries.length,2);
  const stored=entries[1].state;
  assert.equal(systemSpecOrigin(structuredClone(stored),'#system'),origin);
  assert.deepEqual([events[0].oldURL,events[0].newURL],entries.map(entry=>entry.href));
  assert.equal(systemSpecOrigin(stored,origin),null);
  assert.equal(systemSpecOrigin(null,'#system'),null);
  for(const href of [origin+'&plan=c',origin.replace('tab=1','tab=0'),origin.replace(request,'bad'),origin.replace('plan-b','../path'),origin+'&run=r']){
    assert.equal(systemSpecOrigin({systemSpec:href},'#system'),null);
  }
  const unscoped=origin.split('&plan=')[0];
  assert.equal(systemSpecOrigin({systemSpec:unscoped},'#system'),unscoped);
});
