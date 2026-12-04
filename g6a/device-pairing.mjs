// Remembers browsers that completed the one-time pairing, for a limited period, so daily use does
// not need the terminal code again after a restart. Only SHA-256 hashes of random device tokens
// are stored; nothing about the AI provider's credentials is read or stored here.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';

const hash=token=>createHash('sha256').update(token).digest();
const tokenFormat=/^[a-f0-9]{64}$/;

export function devicePairing(file,{days=30,maxDevices=5,now=Date.now}={}){
  const maxAge=days*86400;
  function load(){
    try{
      const rows=JSON.parse(fs.readFileSync(file,'utf8'));
      return Array.isArray(rows)?rows.filter(r=>r&&typeof r.hash==='string'&&/^[a-f0-9]{64}$/.test(r.hash)&&Number.isSafeInteger(r.expires)):[];
    }catch{return [];}
  }
  function save(rows){
    const tmp=path.join(path.dirname(file),`.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp,JSON.stringify(rows),{flush:true});fs.renameSync(tmp,file);
  }
  return Object.freeze({
    maxAge,
    issue(){
      const token=randomBytes(32).toString('hex'),t=now();
      const live=load().filter(r=>r.expires>t),rows=live.slice(Math.max(0,live.length-(maxDevices-1)));
      rows.push({hash:hash(token).toString('hex'),created:t,expires:t+maxAge*1000});save(rows);
      return token;
    },
    verify(token){
      if(typeof token!=='string'||!tokenFormat.test(token))return false;
      const h=hash(token),t=now();
      return load().some(r=>r.expires>t&&timingSafeEqual(Buffer.from(r.hash,'hex'),h));
    },
    forgetAll(){save([]);}
  });
}
