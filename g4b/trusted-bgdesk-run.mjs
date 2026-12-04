import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {terms} from './trusted-bgdesk-dev.mjs';

export async function runApprovedFixture({service,id,adapter,fixture,root,skill}){
  const a=service.claim(id);
  const controller=new AbortController();
  const guard=()=>{controller.signal.throwIfAborted();return service.check(id,a)};
  let turn=false,busy=false,stage=0,bytes=0,terminal=false,started=false,passed=false,cleanup=false;
  const poll=setInterval(()=>{try{guard()}catch{controller.abort()}},100);
  let backend, failure;
  const pending=new Set();
  function track(fn){
    return (...args)=>{
      const call=fn(...args);pending.add(call);
      call.then(()=>pending.delete(call),()=>pending.delete(call));
      return call;
    };
  }
  try{
    const deadline=guard().due,dir=path.join(root,a);
    fs.mkdirSync(dir);
    const cwd=path.join(dir,'workspace'),proofRoot=path.join(dir,'proof');
    const home=path.join(dir,'home');
    for(const folder of [cwd,proofRoot,home])fs.mkdirSync(folder);
    backend=fixture({guard});
    async function beforeTurn(){
      guard();assert.ok(!started,'turn already requested');started=true;
      await backend.open();guard();service.intent(id,a,'turn');turn=true;return true;
    }
    async function onTool(name){
      guard();assert.ok(turn&&!busy,'operation outside active turn');
      const expected=['bg_observe','bg_mark','bg_observe'][stage];
      assert.equal(name,expected,'unexpected operation');
      busy=true;
      try{
        const op=name==='bg_mark'?'mark':'observe';
        service.intent(id,a,op);
        const r=await backend.call(op);
        guard();assert.equal(r.ok,true);
        let item;
        if(op==='mark')item={type:'inputText',text:'BG-01 submitted'};
        else{
          assert.equal(r.marked,stage===2,'fixture marker mismatch');
          assert.ok(typeof r.png==='string'&&r.png.length<=Math.ceil(terms.maxImageBytes/3)*4);
          const image=Buffer.from(r.png,'base64');
          assert.ok(image.length>=24&&image.toString('base64')===r.png&&image.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),'invalid evidence');
          bytes+=image.length;assert.ok(bytes<=terms.maxImageBytes);
          fs.writeFileSync(path.join(proofRoot,stage===0?'before.png':'after.png'),image,{flag:'wx'});
          service.audit(a,'image',image.length,createHash('sha256').update(image).digest('hex'));
          item={type:'inputImage',imageUrl:'data:image/png;base64,'+r.png};
        }
        guard();stage++;service.audit(a,op+'-ack');
        return {success:true,contentItems:[item]};
      }catch(e){controller.abort();throw e}finally{busy=false}
    }
    const result=await adapter({cwd,home,proofRoot,deadline,skill,signal:controller.signal,beforeTurn:track(beforeTurn),onTool:track(onTool)});
    terminal=result?.completed===true;
    guard();assert.ok(terminal&&stage===3,'incomplete synthetic verification');
    passed=true;
    return {run:id,attempt:a,images:2,inputs:3,bytes,evidence:proofRoot,usage:result.usage??null};
  }catch(e){failure=e;throw e}finally{
    clearInterval(poll);controller.abort();
    // The adapter may abort before a dispatched GUI request has settled.
    await Promise.allSettled([...pending]);
    let stopFailure;
    try{cleanup=backend?await backend.close():true}catch(e){stopFailure=e}finally{
      service.finish(id,a,{confirmed:cleanup&&(!turn||terminal),passed});
      if(!cleanup)throw new Error((failure ? failure.message+'; ' : '')+'GUI stop unconfirmed; execution slot held'+(stopFailure?' ('+stopFailure.message+')':''),{cause:failure});
    }
  }
}
