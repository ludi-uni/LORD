import test from 'node:test';
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {bodyPages} from './normal-body-pages.mjs';

const document = (path, content, version = 'current') => ({path, digest: path + '-digest', content, version});
const joined = (pages, path) => pages.flatMap(page => page.chunks).filter(chunk => chunk.path === path).map(chunk => chunk.content).join('');

test('splits a large Unicode body on UTF-8 boundaries and preserves byte offsets', () => {
  const content = ('あ😀"\\\n'.repeat(11_000)) + '終';
  const pages = bodyPages([document('large.mjs', content)], 24);
  assert(pages.length > 1);
  assert.equal(joined(pages, 'large.mjs'), content);
  for (const page of pages) assert(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 24 * 1024);
  let offset = 0;
  for (const chunk of pages.flatMap(page => page.chunks)) {
    assert.equal(chunk.offset, offset);
    assert.equal(String.fromCodePoint(...[...chunk.content].map(char => char.codePointAt(0))), chunk.content);
    offset += Buffer.byteLength(chunk.content, 'utf8');
  }
  assert.equal(offset, Buffer.byteLength(content, 'utf8'));
});

test('packs multiple documents in order and keeps empty bodies', () => {
  const docs = [document('a', 'a'.repeat(22_000), 'original'), document('empty', ''), document('b', 'b'.repeat(22_000))];
  const pages = bodyPages(docs, 24);
  assert.equal(joined(pages, 'a'), docs[0].content);
  assert.equal(joined(pages, 'empty'), '');
  assert.equal(joined(pages, 'b'), docs[2].content);
  const chunks = pages.flatMap(page => page.chunks);
  assert.deepEqual(chunks.map(chunk => [chunk.path, chunk.version]).filter(([path]) => path === 'empty'), [['empty', 'current']]);
  assert(chunks.find(chunk => chunk.path === 'empty').offset === 0);
});

test('uses one page at either supported boundary and rejects invalid inputs', () => {
  const docs = [document('small', 'x'.repeat(1_000))];
  assert.equal(bodyPages(docs, 24).length, 1);
  assert.equal(bodyPages(docs, 48).length, 1);
  assert.throws(() => bodyPages(docs, 32), /24 or 48/);
  assert.throws(() => bodyPages([{path: 'bad'}]), /invalid/);
  assert.throws(() => bodyPages([document('x'.repeat(25_000), '')], 24), /metadata/);
});
