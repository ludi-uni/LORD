import assert from 'node:assert/strict';
import test from 'node:test';
import {applyTextEdits,TextEditError} from './text-edits.mjs';

const fails=(content,edits,code)=>assert.throws(()=>applyTextEdits(content,edits),error=>error instanceof TextEditError&&error.code===code&&/^[^\x00-\x7f]+。$/.test(error.message));

test('applies independent literal edits against the original text',()=>{
  const edits=[{old:'$&',new:'$1$&'},{old:'猫',new:'犬'}];
  assert.equal(applyTextEdits('猫\r\n$&\r\n🙂',edits),'犬\r\n$1$&\r\n🙂');
  assert.deepEqual(edits,[{old:'$&',new:'$1$&'},{old:'猫',new:'犬'}]);
  const maximum=Array.from({length:32},(_,index)=>({old:String(index).padStart(2,'0'),new:'x'}));
  assert.equal(applyTextEdits(maximum.map(edit=>edit.old).join('|'),maximum),Array(32).fill('x').join('|'));
});

test('allows one nonempty append only',()=>{
  assert.equal(applyTextEdits('\uFEFFa\r\n',[{append:'末尾'}]),'\uFEFFa\r\n末尾');
  fails('a',[{append:''}],'invalid-edit');
  fails('a',[{append:'x'},{old:'a',new:'b'}],'invalid-edits');
});

test('rejects malformed, unsafe, and unchanged input',()=>{
  fails('a',[],'invalid-edits');
  fails('a',Array(33).fill({old:'a',new:'b'}),'invalid-edits');
  fails('a',[{old:'a',new:'b',extra:true}],'invalid-edit');
  fails('a',[{old:'',new:'b'}],'invalid-edit');
  fails('a',[{old:'a',new:'a'}],'unchanged');
  fails('ab',[{old:'a',new:''},{old:'b',new:'ab'}],'unchanged');
  fails('a\0b',[{old:'a',new:'x'}],'invalid-text');
  fails('a',[{old:'\uD800',new:'x'}],'invalid-text');
  fails('a',[{old:'a',new:'\uDC00'}],'invalid-text');
});

test('rejects missing, ambiguous, and overlapping replacements atomically',()=>{
  fails('abc',[{old:'z',new:'x'}],'not-found');
  fails('aaaa',[{old:'aa',new:'x'}],'ambiguous');
  fails('abc',[{old:'ab',new:'x'},{old:'bc',new:'y'}],'overlap');
});
