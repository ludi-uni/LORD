import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import {spawnSync} from 'node:child_process';import {randomUUID} from 'node:crypto';import {spec,packet,inspect,hash} from './policy.mjs';import {verify} from './verifier.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)), adapter=path.join(here,'adapter.mjs');
// A rollback-journal reader may block COMMIT after all writes have succeeded.
// Keep this connection synchronous and exclusively in the caller's transaction.
// Opt-in only: one immediate retry, then two brief waits. Never rerun fn().
const commitDelays=[0,5,10];
const commitWait=new Int32Array(new SharedArrayBuffer(4));
function commit(db,retryBusyCommit,commitStats,patient){
 const waits=patient?[...commitDelays,...patientWaits]:commitDelays;
 for(let i=0;;i++){
  try{return db.exec('COMMIT')}
  catch(error){
   if(!retryBusyCommit||i>=waits.length||error.code!=='ERR_SQLITE_ERROR'||
      error.errcode!==5||db.isTransaction!==true)throw error;
   if(commitStats)commitStats.busyRetries=i+1;
   if(waits[i])Atomics.wait(commitWait,0,0,waits[i]);
  }
 }
}
// BEGIN and plain reads are refused before anything has run, so waiting for a short
// writer elsewhere repeats no work. Opt-in, and never inside an open transaction.
const briefWaits=[5,10,20],patientWaits=[50,100,200];
export function waitWhileBusy(db,attempt,{patient=false,onRetry}={}){
 const waits=patient?[...briefWaits,...patientWaits]:briefWaits;
 for(let i=0;;i++){
  const outside=db.isTransaction===false;
  try{return attempt()}
  catch(error){
   if(!outside||i>=waits.length||error?.code!=='ERR_SQLITE_ERROR'||error.errcode!==5||db.isTransaction!==false)throw error;
   onRetry?.(i+1);
   Atomics.wait(commitWait,0,0,waits[i]);
  }
 }
}
export function dispatch(p,mode,start){ let r=spawnSync(process.execPath,['--permission','--allow-fs-read='+adapter,'--allow-fs-read='+path.join(here,'policy.mjs'),adapter],{cwd:here,env:{},input:JSON.stringify({p,mode,start}),encoding:'utf8',timeout:5000,maxBuffer:4096});if(r.status!==0)throw Error('adapter rejected or unknown');return r.stdout.trim();}
export class Core{
 constructor(root){this.root=root;fs.mkdirSync(root,{recursive:true});this.db=new DatabaseSync(path.join(root,'state.sqlite'));this.db.exec(`PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,body TEXT,approval TEXT,approvedAt INTEGER,approver TEXT,waitUntil INTEGER,due INTEGER,state TEXT,n INTEGER DEFAULT 0);CREATE TABLE IF NOT EXISTS attempts(a TEXT PRIMARY KEY,j TEXT,p TEXT,state TEXT,raw TEXT,proof TEXT,externalRef TEXT);CREATE TABLE IF NOT EXISTS slot(k INTEGER PRIMARY KEY CHECK(k=1),a TEXT);CREATE TABLE IF NOT EXISTS resourceProof(a TEXT PRIMARY KEY,ended TEXT,settled TEXT,areaEnded TEXT);CREATE TABLE IF NOT EXISTS inbox(j TEXT,kind TEXT,digest TEXT,PRIMARY KEY(j,kind));`)}
 q(s,...v){return this.db.prepare(s).get(...v)} u(s,...v){return this.db.prepare(s).run(...v)}
 tx(fn,{retryBusyCommit=false,retryBusyBegin=false,patient=false,commitStats}={}){
  const db=this.db;
  const begin=()=>db.exec('BEGIN IMMEDIATE');
  if(retryBusyBegin)waitWhileBusy(db,begin,{patient,onRetry:n=>{if(commitStats)commitStats.beginRetries=n;}});else begin();
  try{
   const value=fn();
   commit(db,retryBusyCommit,commitStats,patient);
   return value;
  }catch(error){
   if(db.isTransaction)db.exec('ROLLBACK');
   throw error;
  }
 }
 create(id){if(!/^[a-z0-9-]{1,48}$/.test(id))throw Error('id');this.u('INSERT INTO jobs(id,body,state) VALUES(?,?,?)',id,JSON.stringify(spec),'draft')}
 approve(id){let b=this.q('SELECT * FROM jobs WHERE id=?',id);if(b?.state!=='draft'||b.body!==JSON.stringify(spec))throw Error('deny');this.u("UPDATE jobs SET approval=?,approvedAt=?,approver='local-cli-operator',due=?,state='ready' WHERE id=?",hash(id+b.body),Date.now(),Date.now()+900000,id)}
 safe(a){return !!this.q("SELECT a FROM resourceProof WHERE a=? AND ended='fixture:child-exited' AND settled='fixture:no-provider' AND areaEnded='fixture:no-execution-area'",a)}
 release(a){if(!this.safe(a))throw Error('unsettled');this.u('DELETE FROM slot WHERE a=?',a)}
 stop(id,why){this.tx(()=>{let s=this.q('SELECT s.a FROM slot s JOIN attempts t ON t.a=s.a WHERE t.j=?',id);if(s){if(this.safe(s.a))this.release(s.a);else this.u("UPDATE attempts SET state='unknown' WHERE a=?",s.a)}this.u("UPDATE jobs SET state='held' WHERE id=?",id);this.u('INSERT OR IGNORE INTO inbox VALUES(?,?,?)',id,'exception',why)})}
 run(id,{fault='',bad=0,quota=true,now=()=>Date.now(),trip=x=>{if(x===fault)process.exit(77)}}={}){for(;;){let j=this.q('SELECT * FROM jobs WHERE id=?',id);if(!j||j.body!==JSON.stringify(spec)||j.approval!==hash(id+j.body))throw Error('contract denied');let a=this.q('SELECT * FROM attempts WHERE j=? ORDER BY rowid DESC LIMIT 1',id);let file=path.join(this.root,id+'.delivery.json');if(j.state==='held')return 'held';if(j.state==='delivered'){try{if(verify(fs.readFileSync(file,'utf8'))!==a.proof||hash(a.raw)!==this.q("SELECT digest FROM inbox WHERE j=? AND kind='delivery'",id).digest)throw Error()}catch{this.stop(id,'integrity');return 'held'}return 'delivered'}if(j.state==='sending'){this.u("UPDATE attempts SET state='unknown' WHERE a=?",a.a);this.stop(id,a.externalRef?'execution_unknown':'submission_unknown');trip('notice');return 'held'}if(now()>=j.due||(j.state==='waiting'&&now()>=j.waitUntil)){this.stop(id,'deadline');return 'held'}
 if(j.state==='ready'||j.state==='waiting'){if(this.q('SELECT * FROM slot')||!quota){this.u("UPDATE jobs SET state='waiting',waitUntil=coalesce(waitUntil,?) WHERE id=?",Math.min(j.due,now()+120000),id);return 'waiting'}let p=packet(j.n>0);inspect(p);let ref=randomUUID();this.tx(()=>{if(!this.u("UPDATE jobs SET state='sending',waitUntil=NULL,n=n+1 WHERE id=? AND state IN ('ready','waiting') AND n=? AND n<2",id,j.n).changes)throw Error('stale');this.u('INSERT INTO slot VALUES(1,?)',ref);this.u('INSERT INTO attempts VALUES(?,?,?,?,NULL,NULL,NULL)',ref,id,hash(JSON.stringify(p)),'sending')});trip('reserved');let raw,started;try{started=JSON.parse(dispatch(p,'start',ref));if(started.type!=='thread.started'||started.thread_id!=='fixture:'+ref)throw Error()}catch{this.stop(id,'submission_unknown');return 'held'}trip('accepted');this.u('UPDATE attempts SET externalRef=? WHERE a=?',started.thread_id,ref);trip('identified');try{raw=dispatch(p,j.n<bad?'bad':'good')}catch{this.stop(id,'execution_unknown');return 'held'}this.tx(()=>{this.u("UPDATE attempts SET state='collected',raw=? WHERE a=?",raw,ref);this.u("UPDATE jobs SET state='verify' WHERE id=?",id)});trip('collected');this.u('INSERT INTO resourceProof(a,ended) VALUES(?,?)',ref,'fixture:child-exited');trip('ended');this.u('UPDATE resourceProof SET settled=? WHERE a=?','fixture:no-provider',ref);trip('settled');this.u('UPDATE resourceProof SET areaEnded=? WHERE a=?','fixture:no-execution-area',ref);trip('accounted');continue}
 if(j.state==='verify'){if(!this.safe(a.a)){this.stop(id,'unconfirmed resources');return 'held'}trip('checking');let proof;try{proof=verify(a.raw)}catch{if(j.n>=2){this.tx(()=>{this.u("UPDATE attempts SET state='rejected' WHERE a=?",a.a);this.u("UPDATE jobs SET state='held' WHERE id=?",id);this.u('INSERT OR IGNORE INTO inbox VALUES(?,?,?)',id,'exception','repair limit');this.release(a.a)});return 'held'}this.tx(()=>{this.u("UPDATE attempts SET state='rejected' WHERE a=?",a.a);this.release(a.a);this.u("UPDATE jobs SET state='ready' WHERE id=?",id)});trip('repair');continue}this.tx(()=>{this.u('UPDATE attempts SET proof=? WHERE a=?',proof,a.a);this.u("UPDATE jobs SET state='publish' WHERE id=?",id)});trip('proof');continue}
 if(j.state==='publish'){if(!this.safe(a.a)){this.stop(id,'unconfirmed resources');return 'held'}try{if(verify(a.raw)!==a.proof||fs.existsSync(file))throw Error();let fd=fs.openSync(file,'wx');try{fs.writeFileSync(fd,a.raw);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}if(verify(fs.readFileSync(file,'utf8'))!==a.proof)throw Error()}catch{this.stop(id,'evidence or orphan');return 'held'}trip('file');this.tx(()=>{this.u('INSERT INTO inbox VALUES(?,?,?)',id,'delivery',hash(a.raw));this.u("UPDATE jobs SET state='delivered' WHERE id=?",id);this.release(a.a)});trip('db');continue}throw Error('invalid state')}}
 inbox(){return this.db.prepare("SELECT i.* FROM inbox i JOIN jobs ON i.j=jobs.id WHERE kind!='delivery' OR state='delivered'").all()}}
