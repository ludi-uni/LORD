import {createPublicKey,verify} from 'node:crypto';

const subjectFormat=/^[A-Za-z0-9_-]{1,128}$/;
const teamFormat=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
function originOf(value){const u=new URL(value);if(u.protocol!=='https:'||u.origin!==value||u.port||!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname))throw Error('Access requires a canonical HTTPS public origin');return u.origin;}
function decode(part){if(!/^[\w-]+$/.test(part))throw Error('invalid JWT encoding');return JSON.parse(Buffer.from(part,'base64url').toString('utf8'));}

// Maps one explicitly configured Access subject to the existing logical owner.
// No session cookie / forwarded user header is accepted as an alternative.
export function cloudflareAccess({origin,team,audience,ownerSubject},{fetchKeys=fetch,clock=Date.now}={}){
  origin=originOf(origin);
  if(!teamFormat.test(team??'')||!/^[a-f0-9]{64}$/i.test(audience??'')||!subjectFormat.test(ownerSubject??''))throw Error('Invalid Access configuration');
  const issuer='https://'+team, certs=issuer+'/cdn-cgi/access/certs';
  let keys=new Map(),expires=0,inflight=null;
  async function refresh(){
    if(clock()<expires)return;
    inflight??=(async()=>{
      const r=await fetchKeys(certs,{redirect:'error',signal:AbortSignal.timeout(3000)});
      if(!r.ok)throw Error('Access JWKS unavailable');
      const data=await r.json();
      if(!Array.isArray(data.keys)||data.keys.length>32)throw Error('invalid JWKS');
      const next=new Map();
      for(const k of data.keys){if(k?.kty!=='RSA'||!subjectFormat.test(k.kid??'')||(k.alg&&k.alg!=='RS256')||(k.use&&k.use!=='sig'))continue;
        if(next.has(k.kid))throw Error('duplicate Access key');next.set(k.kid,createPublicKey({key:k,format:'jwk'}));}
      if(!next.size)throw Error('empty Access keys');keys=next;expires=clock()+300000;
    })().finally(()=>{inflight=null;});
    await inflight;
  }
  async function authorize(token){
    try{
      if(typeof token!=='string'||token.length>16384)return null;
      const parts=token.split('.');if(parts.length!==3||!(/^[\w-]+$/.test(parts[2])))return null;
      const [head,body,sig]=parts,h=decode(head),p=decode(body),now=Math.floor(clock()/1000);
      if(h.alg!=='RS256'||h.crit!==undefined||!subjectFormat.test(h.kid??'')||p.iss!==issuer||p.sub!==ownerSubject||p.type!=='app'||typeof p.email!=='string'||!p.email.includes('@')||!Array.isArray(p.aud)||!p.aud.includes(audience)||!Number.isSafeInteger(p.exp)||p.exp<=now||!Number.isSafeInteger(p.iat)||p.iat>now+30||(p.nbf!==undefined&&(!Number.isSafeInteger(p.nbf)||p.nbf>now)))return null;
      await refresh();const key=keys.get(h.kid);
      if(!key||!verify('RSA-SHA256',Buffer.from(head+'.'+body),key,Buffer.from(sig,'base64url')))return null;
      const expiresAt=p.exp;
      const current=()=>Math.floor(clock()/1000)<expiresAt;
      return current()?current:null;
    }catch{return null;}
  }
  return Object.freeze({origin,authorize,async authenticate(token){return !!await authorize(token);}});
}
