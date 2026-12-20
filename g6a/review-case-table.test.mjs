import assert from 'node:assert/strict';
import test from 'node:test';
import {hasExplicitCaseTable} from './review-case-table.mjs';

const table=`
const cases = [
  ['some-a', 42, null, undefined, ''],
  ['some-b', 42, null, '42', ''],
];
`;

test('recognizes a complete literal case table with heterogeneous data values',()=>{
  assert.equal(hasExplicitCaseTable(table,3,2),true);
  assert.equal(hasExplicitCaseTable(`let values=[['a,[]', true, "x,]"], ['b', false, '']];`,1,2),true);
  assert.equal(hasExplicitCaseTable(`var cases = [ /* separator */ ['one', -1.5e2, null], ['two', .5, undefined] ];`,1,2),true);
  assert.equal(hasExplicitCaseTable(`const unrelated=['a', 'b']; const cases=[['one', 1, ''], ['two', 2, '']];`,1,2),true);
});

test('requires registered shape, count, and unique nonempty quoted ids',()=>{
  assert.equal(hasExplicitCaseTable(table,2,2),false);
  assert.equal(hasExplicitCaseTable(table,3,3),false);
  assert.equal(hasExplicitCaseTable("const cases=[['   ',1,2],['b',2,3]];",1,2),false);
  assert.equal(hasExplicitCaseTable("const cases=[['z',1,2],['\\u007a',2,3]];",1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=[['a',1,''],['a',2,'']];`,1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=[['',1,''],['b',2,'']];`,1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=[['a',1,'']];`,1,1),false);
});

test('rejects comments, strings, incomplete data, and dynamic syntax',()=>{
  assert.equal(hasExplicitCaseTable(`// const cases=[['a',1,''],['b',2,'']];`,1,2),false);
  assert.equal(hasExplicitCaseTable(`const note = "const cases=[['a',1,''],['b',2,'']]";`,1,2),false);
  assert.equal(hasExplicitCaseTable('const note = `const cases=[[\'a\',1,\'\'],[\'b\',2,\'\']]`;',1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=[['a',1,''],['b',2,'']`,1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=ids.map(id=>[id,1,'']);`,1,2),false);
  assert.equal(hasExplicitCaseTable(`const cases=[['a', value, ''],['b',2,'']];`,1,2),false);
  assert.equal(hasExplicitCaseTable('x'.repeat(6145),1,2),false);
});
