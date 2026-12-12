import React,{useEffect,useState} from 'react';
import {formatRemainingTime,nextExpiryUpdateDelay,validExpiryTime} from './expiry-time.mjs';

export function ExpiryCountdown({due}){
  const [now,setNow]=useState(()=>Date.now());
  useEffect(()=>{
    if(!validExpiryTime(due))return;
    let timer=null;
    const clear=()=>{if(timer!==null){clearTimeout(timer);timer=null;}};
    const refresh=()=>{
      clear();
      const current=Date.now();
      setNow(current);
      if(document.hidden)return;
      const delay=nextExpiryUpdateDelay(due,current);
      if(delay!==null)timer=setTimeout(refresh,delay);
    };
    const visible=()=>{if(!document.hidden)refresh();else clear();};
    refresh();
    document.addEventListener('visibilitychange',visible);
    return()=>{clear();document.removeEventListener('visibilitychange',visible);};
  },[due]);
  const label=formatRemainingTime(due,now);
  return label&&<span role="timer" aria-label={`承認期限まで${label}`} title={label}>（{label}）</span>;
}
