import assert from 'node:assert/strict';
import test from 'node:test';
import {editExcerpts} from './edit-excerpts.mjs';

test('selects rare approved-task identifiers in source order of relevance',()=>{
  const content=[
    'const ordinary = true;\r\n',
    'const expiry=run.executionExpiresAt ?? fallback;\r\n',
    'const label=formatRunTime(run.createdAt,\'期限不明\');\r\n',
    'const again=run.executionExpiresAt;\r\n'
  ].join('');
  const excerpts=editExcerpts("Use run.executionExpiresAt and formatRunTime with '期限不明'.",content);
  assert.ok(excerpts.length>=2);
  assert.deepEqual(excerpts,[...excerpts].sort((a,b)=>b.text.includes('formatRunTime')-a.text.includes('formatRunTime')||a.offset-b.offset));
  assert.ok(excerpts.some(({text})=>text==="const label=formatRunTime(run.createdAt,'期限不明');\r\n"));
  for(const {offset,text} of excerpts)assert.equal(content.slice(offset,offset+text.length),text);
});

test('keeps short CRLF lines whole and makes bounded nonoverlapping windows without splitting surrogates',()=>{
  const long=`${'x'.repeat(500)}🙂 rareAnchor ${'y'.repeat(500)}\r\n`;
  const content=`shortToken=1;\r\n${long}`;
  const excerpts=editExcerpts('Change shortToken and rareAnchor.',content);
  assert.ok(excerpts.some(({text})=>text==='shortToken=1;\r\n'));
  assert.ok(excerpts.some(({text})=>text.includes('rareAnchor')&&text.length<=480));
  for(const excerpt of excerpts){
    assert.ok(!/[\uD800-\uDBFF]$/.test(excerpt.text));
    assert.ok(!/^[\uDC00-\uDFFF]/.test(excerpt.text));
  }
  const byOffset=[...excerpts].sort((a,b)=>a.offset-b.offset);
  for(let index=1;index<byOffset.length;index++)assert.ok(byOffset[index-1].offset+byOffset[index-1].text.length<=byOffset[index].offset);
});

test('bounded windows trim a split surrogate or CRLF even at both edges',()=>{
  const bodies=[
    'x'.repeat(281)+'😀'+'x'.repeat(238)+'TokenHere'+'d'.repeat(230)+'😀tail',
    'y'.repeat(400)+'TokenHere'+'z'.repeat(230)+'\r\n'
  ];
  for(const body of bodies){
    const [part]=editExcerpts('TokenHere',body);
    assert.ok(part.text.length<=480&&part.text.isWellFormed()&&!part.text.endsWith('\r'));
    assert.ok(part.text.includes('TokenHere'));
    assert.equal(body.slice(part.offset,part.offset+part.text.length),part.text);
  }
});

test('pervasive terms alone do not pick arbitrary source lines',()=>{
  assert.deepEqual(editExcerpts('const', 'const item = 1;\n'.repeat(500)),[]);
});

test('is deterministic and bounds repetitive task/source candidates',()=>{
  const content=Array.from({length:200},(_,index)=>`const repeatedMarker${index%4}=value${index%4};\n`).join('');
  const task=Array.from({length:100},()=> 'repeatedMarker0 value0').join(' ');
  const first=editExcerpts(task,content),second=editExcerpts(task,content);
  assert.deepEqual(first,second);
  assert.ok(first.length<=32);
});

test('finds a qualified property adjacent to Japanese text without pathological long-word matching',()=>{
  const content='const expiry=run.executionExpiresAt;\n';
  const excerpts=editExcerpts(`実行中run.executionExpiresAtを表示する ${'a'.repeat(20000)}`,content);
  assert.equal(excerpts.length,1);
  assert.equal(excerpts[0].text,content);
});
