import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {normalWorkerReport} from './normal-worker-report.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const file = (path, content) => ({path, content, digest: hash(content)});
const read = row => ({action:'read', path:row.path, digest:row.digest, complete:true});
const update = (before, after) => [{action:'write-requested',path:before.path,before:before.digest},{action:'updated',path:before.path,digest:after.digest}];
const input = (rounds, original, current=original) => ({pin:{files:original.map(row => ({path:row.path,digest:row.digest}))},rounds,current});

test('reports an approved continuous write history and final reread', () => {
  const a=file('a.txt','before'), b=file('b.txt','test'), a2=file('a.txt','after');
  const report=normalWorkerReport(input([[read(a),read(b),...update(a,a2),read(a2),read(b)]],[a,b],[a2,b]));
  assert.deepEqual(report,{round:1,files:[
    {path:'a.txt',original:a.digest,initial:a.digest,writes:1,roundWrites:1,final:a2.digest,workerReread:true},
    {path:'b.txt',original:b.digest,initial:b.digest,writes:0,roundWrites:0,final:b.digest,workerReread:true},
  ]});
});

test('keeps a no-write confirmation distinct from a single initial read', () => {
  const a=file('a.txt','same');
  assert.throws(()=>normalWorkerReport(input([[]],[a])));
  assert.throws(()=>normalWorkerReport(input([[{...read(a),complete:false}]],[a])));
  assert.equal(normalWorkerReport(input([[read(a)]],[a])).files[0].workerReread,false);
  assert.equal(normalWorkerReport(input([[read(a),read(a)]],[a])).files[0].workerReread,true);
});

test('fails closed on incomplete, stale, or inconsistent ledgers', () => {
  const a=file('a.txt','before'), b=file('a.txt','after'), other=file('a.txt','other');
  for (const rounds of [
    [[...update(a,b)]],
    [[read(a),...update(a,b)]],
    [[read(a),update(a,b)[0],...update(a,b),read(b)]],
    [[read(a),{action:'write-requested',path:a.path,before:a.digest},{action:'updated',path:a.path,digest:other.digest}]],
    [[read(a),{action:'updated',path:a.path,digest:b.digest}]],
  ]) assert.throws(() => normalWorkerReport(input(rounds,[a],[b])));
});

test('uses the final round starting version and rejects foreign operations', () => {
  const a=file('a.txt','one'), a2=file('a.txt','two'), a3=file('a.txt','three');
  const report=normalWorkerReport(input([
    [read(a),...update(a,a2),read(a2)],
    [read(a2),...update(a2,a3),read(a3)],
  ],[a],[a3]));
  assert.equal(report.files[0].initial,a2.digest);
  assert.equal(report.files[0].roundWrites,1);
  assert.throws(() => normalWorkerReport(input([[{action:'read',path:'foreign.txt',digest:a.digest,complete:true}]],[a])));
});

test('a refused write closes its own request only', () => {
  const a=file('a.txt','before'), a2=file('a.txt','after');
  const [asked]=update(a,a2), refused={action:'write-refused',path:a.path};
  const report=normalWorkerReport(input([[read(a),asked,refused,...update(a,a2),read(a2)]],[a],[a2]));
  assert.equal(report.files[0].writes,1);
  for (const rows of [[read(a),refused,...update(a,a2),read(a2)],[read(a),asked,refused,update(a,a2)[1],read(a2)],[read(a),asked,read(a)]])
    assert.throws(() => normalWorkerReport(input([rows],[a],[a2])));
});
