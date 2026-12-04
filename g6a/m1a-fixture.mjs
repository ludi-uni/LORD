// Independent fixture: only temp SQLite, no provider modules or preexisting files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createReadModel} from './read-model.mjs';
import {hashText} from './read-consent.mjs';

export function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lord-m1a-')), file=path.join(root,'state.sqlite'), db=new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE jobs(id TEXT PRIMARY KEY,body TEXT,approval TEXT,approvedAt INTEGER,approver TEXT,waitUntil INTEGER,due INTEGER,state TEXT,n INTEGER DEFAULT 0);
    CREATE TABLE attempts(a TEXT PRIMARY KEY,j TEXT,p TEXT,state TEXT,raw TEXT,proof TEXT,externalRef TEXT);
    CREATE TABLE slot(k INTEGER PRIMARY KEY CHECK(k=1),a TEXT);
    CREATE TABLE resourceProof(a TEXT PRIMARY KEY,ended TEXT,settled TEXT,areaEnded TEXT);
    CREATE TABLE inbox(j TEXT,kind TEXT,digest TEXT,PRIMARY KEY(j,kind));
    CREATE TABLE events(seq INTEGER PRIMARY KEY,kind TEXT,data TEXT,project TEXT NOT NULL);
    CREATE TABLE b3Chat(id TEXT PRIMARY KEY,thread TEXT);
    CREATE TABLE b3Turn(id TEXT,seq INTEGER,a TEXT UNIQUE,request TEXT UNIQUE,input TEXT,raw TEXT,reply TEXT,issues TEXT,PRIMARY KEY(id,seq));
    CREATE TABLE b3Draft(id TEXT,rev INTEGER,source TEXT,raw TEXT,digest TEXT,baseDigest TEXT,PRIMARY KEY(id,rev));
    CREATE TABLE b3Contract(id TEXT PRIMARY KEY,job TEXT UNIQUE,rev INTEGER);
    CREATE TABLE b3Carry(id TEXT PRIMARY KEY,parent TEXT,rev INTEGER);
    CREATE TABLE pureDialog(campaign TEXT PRIMARY KEY,id TEXT UNIQUE,created INTEGER,due INTEGER,thread TEXT,project TEXT);
    CREATE TABLE pureMessage(campaign TEXT,seq INTEGER,request TEXT UNIQUE,input TEXT,a TEXT,reply TEXT,proposal TEXT,usage TEXT,elapsed INTEGER,PRIMARY KEY(campaign,seq));
    CREATE TABLE localRelease(attempt TEXT PRIMARY KEY,at INTEGER NOT NULL,record TEXT NOT NULL);`);
  const ro=new DatabaseSync(file,{readOnly:true}), w=(sql,...args)=>db.prepare(sql).run(...args);
  let current=null, during;
  const due=Date.now()+3_600_000;
  function job(id,state='draft',patch={}) {
    const b={projectId:id,revision:1,due,classification:'synthetic',destination:'approved-role-cli',budget:5,maxJPY:0,
      routes:{worker:'swe-2-1'},notes:{goal:'同じ目的',constraints:'現行の自由文'},
      execution:{externalEffects:false,outputs:['convert.mjs']},brief:{requirements:[{id:'r',description:'すべての要求'}],criteria:[{id:'c',requirement:'r',required:true,cases:[{input:'',expect:{out:{rows:[]}}}]}]},...patch};
    const body=JSON.stringify(b), approved=['running','held','approved','delivered'].includes(state);
    w('insert into jobs(id,state,body,due,approval,approvedAt,approver) values(?,?,?,?,?,?,?)',id,state,body,b.due,approved?hashText(id+body):null,approved?Date.now()-1000:null,'PRIVATE-principal');
    return b;
  }
  function draft(id,rev,patch={}) {
    const raw=JSON.stringify({goal:'同じ目的',ready:true,output:'表',requirements:[{description:'要求'}],...patch});
    const hash=hashText(raw);
    w('insert into b3Draft values(?,?,?, ?,?,?)',id,rev,'{}',raw,hash,hash);
    return hash;
  }
  const event=(project,kind,v)=>w('insert into events(project,kind,data) values(?,?,?)',project,kind,JSON.stringify(v));
  const model=createReadModel(ro,{b3:true,trial:true,offline:true,validateProject:()=>true,validateDraft:p=>p.ready===true,activeJob:()=>{
    during?.();return current===null?null:ro.prepare('select * from jobs where id=?').get(current);
  }});
  function digest() {
    const schema=db.prepare('select * from sqlite_schema order by name').all();
    const data=schema.filter(x=>x.type==='table').map(x=>db.prepare('select * from "'+x.name+'" order by rowid').all());
    return hashText(JSON.stringify({schema,data}));
  }
  return {db,ro,w,model,root,job,draft,event,due,digest,active:id=>{current=id;},during:fn=>{during=fn;},close(){ro.close();db.close();fs.rmSync(root,{recursive:true,force:true});}};
}