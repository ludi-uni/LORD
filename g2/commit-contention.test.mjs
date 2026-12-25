import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {Core} from './core.mjs';

const retry={retryBusyCommit:true};
function busy(errcode=5) {
  return Object.assign(new Error('synthetic failure'),{code:'ERR_SQLITE_ERROR',errcode});
}

function fixture(t,onCommit) {
  const c=Object.create(Core.prototype);
  c.db=new DatabaseSync(':memory:');
  t.after(()=>c.db.close());
  const exec=c.db.exec.bind(c.db);
  exec('CREATE TABLE writes(value INTEGER)');
  const trace={bodies:0,commits:0,rollbacks:0};
  c.db.exec=sql=>{
    if(sql==='COMMIT')onCommit(++trace.commits,exec);
    if(sql==='ROLLBACK')trace.rollbacks++;
    return exec(sql);
  };
  const write=options=>c.tx(()=>{
    trace.bodies++;
    c.u('INSERT INTO writes VALUES(7)');
    return 'original result';
  },options);
  return {c,trace,write};
}

test('only the pending COMMIT is repeated and the original transaction result survives',t=>{
  const {c,trace,write}=fixture(t,n=>{if(n<3)throw busy()});
  assert.equal(write(retry),'original result');
  assert.deepEqual(trace,{bodies:1,commits:3,rollbacks:0});
  assert.equal(c.q('SELECT count(*) AS n FROM writes').n,1);
  assert.equal(c.db.isTransaction,false);
});

test('a refused BEGIN waits a bounded time and runs the body once',t=>{
  for(const [fails,error,options,begins] of [[2,busy(),{retryBusyBegin:true},3],[99,busy(),{retryBusyBegin:true},4],[99,busy(),retry,1],
    [99,busy(),undefined,1],[99,busy(6),{retryBusyBegin:true},1],[99,new Error('database is locked'),{retryBusyBegin:true},1]]){
    const {c,trace,write}=fixture(t,()=>{}),exec=c.db.exec,commitStats={};
    let count=0;
    c.db.exec=sql=>{if(sql==='BEGIN IMMEDIATE'&&++count<=fails)throw error;return exec(sql);};
    const run=()=>write(options&&{...options,commitStats});
    if(fails<begins)assert.equal(run(),'original result');else assert.throws(run,e=>e===error);
    assert.equal(count,begins);
    assert.equal(commitStats.beginRetries,begins>1?begins-1:undefined);
    assert.equal(trace.bodies,fails<begins?1:0);assert.equal(trace.rollbacks,0);
    assert.equal(c.db.isTransaction,false);
  }
});

test('permanent contention is bounded and leaves a clean connection',t=>{
  const {c,trace,write}=fixture(t,n=>{assert.ok(n<10);throw busy()});
  assert.throws(()=>write(retry),{errcode:5});
  assert.ok(trace.commits>1&&trace.commits<10);
  assert.equal(trace.bodies,1);
  assert.equal(trace.rollbacks,1);
  assert.equal(c.q('SELECT count(*) AS n FROM writes').n,0);
  assert.equal(c.db.isTransaction,false);
});

test('default commits, failed transaction bodies, LOCKED and BUSY_SNAPSHOT are not retried',t=>{
  for(const [options,error] of [[undefined,busy()],[retry,busy(6)],[retry,busy(517)],[retry,busy(10)],
    [retry,new Error('database is locked')]]) {
    const {c,write,trace}=fixture(t,()=>{throw error});
    assert.throws(()=>write(options),e=>e===error);
    assert.deepEqual(trace,{bodies:1,commits:1,rollbacks:1});
    let invoked=0;
    assert.throws(()=>c.tx(()=>{invoked++;throw busy()},retry),{errcode:5});
    assert.equal(invoked,1);
    assert.equal(trace.commits,1);
    assert.equal(c.db.isTransaction,false);
  }
});

test('an ended transaction cannot be committed or rolled back again',t=>{
  for(const end of ['COMMIT','ROLLBACK']){
    const error=busy();
    const {c,trace,write}=fixture(t,(_,exec)=>{exec(end);throw error});
    assert.throws(()=>write(retry),e=>e===error);
    assert.deepEqual(trace,{bodies:1,commits:1,rollbacks:0});
    assert.equal(c.db.isTransaction,false);
    assert.equal(c.q('SELECT count(*) AS n FROM writes').n,end==='COMMIT'?1:0);
  }
});
