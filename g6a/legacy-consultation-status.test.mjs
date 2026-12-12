import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createReadModel} from './read-model.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE jobs(id TEXT PRIMARY KEY,state TEXT,body TEXT);
    CREATE TABLE attempts(a TEXT PRIMARY KEY,j TEXT,state TEXT);
    CREATE TABLE slot(k INTEGER PRIMARY KEY,a TEXT);
    CREATE TABLE pureDialog(campaign TEXT PRIMARY KEY,id TEXT,created INTEGER,due INTEGER,project TEXT);`);
  return db;
}
const status=(db,options)=>{
  const model=createReadModel(db,options);
  return {system:model.read('system').system,attention:model.read('attention',{offset:0,limit:8}).attention};
};

test('closed unused enrollment keeps evidence visible without presenting it as actionable work',t=>{
  const db=fixture(t);
  const {system,attention}=status(db,{legacyCreateBefore:1});
  assert.equal(system.legacyConsultationClosedAt,1);
  assert.equal(system.qualifications.length,3);
  assert.ok(system.qualifications.every(q=>q.status==='unconfirmed'));
  assert.equal(system.dialogGrant.present,false);
  assert.equal(system.blockReasons[0].reason,'qualification-unconfirmed');
  assert.deepEqual(attention,[]);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,0);
});

test('unrelated blockers and other modes remain actionable',t=>{
  const db=fixture(t);
  for(const options of [{},{legacyCreateBefore:Date.now()+60000},{legacyCreateBefore:1,b3:true},{legacyCreateBefore:1,offline:true}]){
    const {system,attention}=status(db,options);
    assert.equal(system.legacyConsultationClosedAt,undefined);
    assert.ok(attention.some(x=>x.source.some(reason=>reason.reason==='qualification-unconfirmed')));
  }
  db.exec("INSERT INTO slot VALUES(1,'active')");
  const {attention}=status(db,{legacyCreateBefore:1});
  assert.deepEqual(attention.find(x=>x.stateKey==='system-block').source.map(item=>item.reason),['slot-occupied']);
});

test('existing conversations retain qualification guidance after enrollment ends',t=>{
  const db=fixture(t);
  db.exec("INSERT INTO pureDialog VALUES('g7b2-public-pure','dialog-a',1,2,NULL)");
  const {system,attention}=status(db,{legacyCreateBefore:1});
  assert.equal(system.legacyConsultationClosedAt,undefined);
  assert.ok(attention.some(x=>x.stateKey==='system-block'));
});
