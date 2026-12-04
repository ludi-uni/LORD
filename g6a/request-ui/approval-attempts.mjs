import {approvalBinding,approvalDiff} from './client.mjs';

const prefix='lord.request-ui.approval-attempt.';
export function approvalAttemptKey(approval){
  const binding=approvalBinding(approval);
  return binding?prefix+binding.route+':'+JSON.stringify(binding.body):null;
}
export function approvalRecordMatches(frozen,current){
  return Number.isSafeInteger(current?.approvedAt)&&current.approvedAt>0&&
    !!approvalAttemptKey(frozen)&&approvalAttemptKey(frozen)===approvalAttemptKey(current)&&
    approvalDiff(frozen,current).every(key=>key==='conditions');
}
export function approvalAttempts(env=globalThis){
  const changed='lord-approval-attempt-changed';
  function write(key,value){
    if(value===null)env.localStorage.removeItem(key);
    else env.localStorage.setItem(key,value);
    if(env.localStorage.getItem(key)!==value)throw Error('attempt storage unavailable');
    env.dispatchEvent(new Event(changed));
  }
  function migrate(){
    try{
      const legacy=env.sessionStorage;
      for(let i=legacy.length-1;i>=0;i--){
        const key=legacy.key(i);
        if(!key?.startsWith(prefix))continue;
        if(!env.localStorage.getItem(key))write(key,legacy.getItem(key)==='accepted'?'accepted':'unknown');
        legacy.removeItem(key);
      }
      return true;
    }catch{return false;}
  }
  function read(key){
    if(!key)return null;
    try{
      const stored=env.localStorage.getItem(key)??env.sessionStorage.getItem(key);
      if(stored!==null)return stored==='accepted'?'accepted':'unknown';
      return env.navigator?.locks?.request?null:'unavailable';
    }catch{return 'unavailable';}
  }
  async function submit(key,dispatch,stillCurrent=()=>true){
    let refusal;
    try{
      if(!key||!env.navigator?.locks?.request||!migrate())return 'unavailable';
      return await env.navigator.locks.request(key,{ifAvailable:true},async lock=>{
        const prior=read(key);
        if(prior==='unavailable')return prior;
        if(!lock||prior)return 'existing';
        if(!stillCurrent())return 'cancelled';
        write(key,'unknown');
        try{
          const result=await dispatch();
          if(result?.accepted!==true)return 'unknown';
          write(key,'accepted');
          return 'accepted';
        }catch(error){
          if(error?.approvalRefused||error?.auth==='pairing-required'||error?.auth==='access-required'){
            try{write(key,null);}catch{return 'unknown';}
            refusal=error;throw error;
          }
          return 'unknown';
        }
      });
    }catch(error){if(refusal&&refusal===error)throw error;return 'unavailable';}
  }
  function subscribe(listener){
    env.addEventListener(changed,listener);
    env.addEventListener('storage',listener);
    return ()=>{env.removeEventListener(changed,listener);env.removeEventListener('storage',listener);};
  }
  return {migrate,read,submit,subscribe};
}
