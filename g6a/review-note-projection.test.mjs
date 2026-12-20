import test from 'node:test';
import assert from 'node:assert/strict';
import {compactProgress,compactUnresolved} from './review-note-projection.mjs';

const jsonBytes=value=>Buffer.byteLength(JSON.stringify(value),'utf8');

test('compactProgress omits only implicit pending state and groups nonadjacent equal notes',()=>{
  const ids=['α','beta','gamma','delta','__proto__'];
  const progress=new Map([
    ['α',{id:'α',status:'pending'}],
    ['beta',{id:'beta',status:'checked',note:'確認済み ✅'}],
    ['gamma',{id:'gamma',status:'pending',note:'確認済み ✅'}],
    ['delta',{id:'delta',status:'checked',note:'確認済み ✅'}],
    ['__proto__',{id:'__proto__',status:'checked'}]
  ]);
  const before=structuredClone([...progress]);
  assert.deepEqual(compactProgress(ids,progress),{progress:[
    {ids:['beta','delta'],status:'checked',note:'確認済み ✅'},
    {id:'gamma',status:'pending',note:'確認済み ✅'},
    {id:'__proto__',status:'checked'}
  ]});
  assert.deepEqual([...progress],before);
});

test('compactProgress retains unique facts and uses a group only when it saves UTF-8 bytes',()=>{
  const ids=['a','b','c','d'];
  const progress=new Map([
    ['a',{id:'a',status:'checked',note:'唯一の事実'}],
    ['b',{id:'b',status:'pending',note:'保留'}],
    ['c',{id:'c',status:'checked',note:'別の事実'}],
    ['d',{id:'d',status:'pending'}]
  ]);
  const compact=compactProgress(ids,progress);
  assert.deepEqual(compact,{progress:[
    {id:'a',status:'checked',note:'唯一の事実'},
    {id:'b',status:'pending',note:'保留'},
    {id:'c',status:'checked',note:'別の事実'}
  ]});
  const duplicate=new Map([['a',{id:'a',status:'checked',note:'é'.repeat(50)}],['b',{id:'b',status:'checked',note:'é'.repeat(50)}]]);
  const projected=compactProgress(['a','b'],duplicate);
  assert.equal(projected.progress[0].ids.length,2);
  assert.ok(jsonBytes(projected)<jsonBytes({progress:[...duplicate.values()]}));
});

test('compactUnresolved preserves all rows, fields, ordering, and hostile identifiers',()=>{
  const rows=[
    {id:'first',status:'unmet',cause:'同じ原因',finding:'場所 A'},
    {id:'second',status:'unverifiable',cause:'同じ原因',finding:'場所 A'},
    {id:'constructor',status:'unmet',cause:'同じ原因',finding:'場所 A'},
    {id:'toString',status:'unmet',cause:'別の原因',finding:'場所 A'},
    {id:'empty',status:'pending'}
  ];
  const before=structuredClone(rows);
  assert.deepEqual(compactUnresolved(rows),[
    {ids:['first','constructor'],status:'unmet',cause:'同じ原因',finding:'場所 A'},
    {id:'second',status:'unverifiable',cause:'同じ原因',finding:'場所 A'},
    {id:'toString',status:'unmet',cause:'別の原因',finding:'場所 A'},
    {id:'empty',status:'pending'}
  ]);
  assert.deepEqual(rows,before);
});

test('compactUnresolved groups only complete identical bodies and lowers bytes for repeated UTF-8 prose',()=>{
  const prose='確認済みではない理由: 修正前後の証拠が不足しています。';
  const rows=[
    {id:'a',status:'unverifiable',cause:prose,finding:'行 1'},
    {id:'b',status:'unverifiable',cause:prose,finding:'行 1'},
    {id:'c',status:'unverifiable',cause:prose,finding:'行 2'}
  ];
  const compact=compactUnresolved(rows);
  assert.deepEqual(compact[0],{ids:['a','b'],status:'unverifiable',cause:prose,finding:'行 1'});
  assert.deepEqual(compact[1],rows[2]);
  assert.ok(jsonBytes(compact)<jsonBytes(rows));
});
