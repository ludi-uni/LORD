import assert from 'node:assert/strict';
import test from 'node:test';
import {localDraftRows,resolveLocalDraft,matchesDraftRequest} from './request-ui/local-drafts.mjs';
import {createDraftStore} from './request-ui/drafts.mjs';

const dialogA='dialog-a',dialogB='dialog-b',request='req-abcd1234-5678-4abc-8def-0123456789ab';

test('resume requires the selected conversation in the exact request, even if other conversations exist',()=>{
  const detail={id:request,conversations:[{id:dialogA},{id:dialogB}]};
  assert.equal(matchesDraftRequest(detail,request,dialogB),true);
  assert.equal(matchesDraftRequest(detail,request,'unrelated'),false);
  assert.equal(matchesDraftRequest(detail,'single-'+'b'.repeat(64),dialogA),false);
  assert.equal(matchesDraftRequest({id:request},request,dialogA),false);
});

test('reload never presents a pending or already sent version as an unsent draft',()=>{
  for(const result of ['unknown','sent',undefined]){
    const key='lord.request-ui.drafts.v2.'+dialogA;
    const record=JSON.stringify({v:2,token:'current',text:'local text',result});
    const storage={length:1,key:()=>key,getItem:k=>k===key?record:null};
    const store=createDraftStore({storage,window:null,locks:null});
    const rows=localDraftRows(store.snapshot().drafts,store.resultFor,[{id:dialogA}]);
    assert.equal(rows.length,result?0:1);
  }
});

test('local draft rows keep nonblank unsent drafts in stable order, with new first',()=>{
  const drafts={ [dialogB]:' second ',new:' first ',[dialogA]:' third '},before=structuredClone(drafts);
  const rows=localDraftRows(drafts,()=>null,[{id:dialogA},{id:dialogB}]);
  assert.deepEqual(rows,[{id:'new',preview:'first'},{id:dialogB,preview:'second'},{id:dialogA,preview:'third'}]);
  assert.deepEqual(drafts,before);
});

test('local draft rows exclude blank, legacy, malformed, unavailable, and receipted drafts',()=>{
  const rows=localDraftRows({new:'  ',legacy:'kept locally','bad/id':'also local', [dialogA]:'sent',[dialogB]:'unknown'},id=>({[dialogA]:'sent',[dialogB]:'unknown'}[id]??null),[{id:dialogA},{id:dialogB}]);
  assert.deepEqual(rows,[]);
  assert.deepEqual(localDraftRows({new:'new draft',legacy:'old draft'},()=>null),[{id:'new',preview:'new draft'}]);
  assert.deepEqual(localDraftRows(null,()=>null,[]),[]);
  assert.deepEqual(localDraftRows([],()=>null,[]),[]);
});

test('local draft previews collapse whitespace and truncate by Unicode code point',()=>{
  const emoji='🙂'.repeat(49),rows=localDraftRows({new:`\n alpha\t beta  ${emoji}`},()=>null,[]);
  assert.equal(rows[0].preview,Array.from('alpha beta '+emoji).slice(0,48).join('')+'…');
  assert.equal(Array.from(rows[0].preview).length,49);
});

test('local draft rows require exact current dialog membership and do not duplicate entries',()=>{
  const rows=localDraftRows({[dialogA]:'keep','Dialog-a':'case mismatch',new:'start'},()=>null,[{id:dialogA},{id:dialogA}]);
  assert.deepEqual(rows,[{id:'new',preview:'start'},{id:dialogA,preview:'keep'}]);
});

test('local draft resolver requests only valid dialog IDs and returns a validated request ID',async()=>{
  const controller=new AbortController(),calls=[];
  const value=await resolveLocalDraft(dialogA,controller.signal,async(...args)=>{calls.push(args);return {id:request};});
  assert.equal(value,request);
  assert.deepEqual(calls,[['request-for-dialog/'+dialogA,'resolved',controller.signal]]);
  for(const id of ['new','',null,'bad/id'])await assert.rejects(resolveLocalDraft(id,controller.signal,async()=>({id:request})),TypeError);
});

test('local draft resolver preserves read failures and rejects malformed results without exposing draft text',async()=>{
  const abort=new DOMException('stopped','AbortError');
  await assert.rejects(resolveLocalDraft(dialogA,undefined,async()=>{throw abort;}),error=>error===abort);
  for(const value of [null,{}, {id:'not-a-request'}, {id:dialogA}])await assert.rejects(resolveLocalDraft(dialogA,undefined,async()=>value),TypeError);
  const privateText='do not transmit this draft';
  await resolveLocalDraft(dialogA,undefined,async(route,kind,signal)=>{
    assert.deepEqual([route,kind,signal],['request-for-dialog/'+dialogA,'resolved',undefined]);
    assert.doesNotMatch(route,new RegExp(privateText));
    return {id:request};
  });
});
