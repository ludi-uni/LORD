import test from 'node:test';
import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {createHash} from 'node:crypto';
import {bodyPages} from './normal-body-pages.mjs';
import {confirmedBodyPages} from './normal-confirmed-pages.mjs';

const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const padding = spaces => `/*${' '.repeat(spaces)}*/\n`;
const document = (path, content, version = 'current') => ({path, content, version, digest: hash(content)});
const rebuild = (pages, confirmations, path, version) => {
  const confirmation = confirmations.find(row => row.path === path && row.version === version);
  const prefix = confirmation ? padding(confirmation.spaces) : '';
  return prefix + pages.flatMap(page => page.chunks).filter(chunk => chunk.path === path && chunk.version === version)
    .map(chunk => chunk.content).join('');
};

test('confirms unchanged leading padding and preserves exact Unicode reconstruction', () => {
  const original = padding(52_000) + 'export const emoji = "😀";\n';
  const current = padding(52_000) + 'export const emoji = "😀終";\n';
  const docs = [document('large.mjs', original, 'original'), document('large.mjs', current)];
  const result = confirmedBodyPages(docs, 24, new Map([['large.mjs', original]]));
  assert.equal(result.fullPages, bodyPages(docs, 24).length);
  assert(result.pages.length < result.fullPages);
  assert.equal(result.confirmed.length, 2);
  assert.deepEqual(result.confirmed.map(row => [row.path, row.spaces, row.bytes, row.prefixDigest]),
    [['large.mjs', 52_000, Buffer.byteLength(padding(52_000)), hash(padding(52_000))],
     ['large.mjs', 52_000, Buffer.byteLength(padding(52_000)), hash(padding(52_000))]]);
  assert.equal(rebuild(result.pages, result.confirmed, 'large.mjs', 'original'), original);
  assert.equal(rebuild(result.pages, result.confirmed, 'large.mjs', 'current'), current);
  for (const page of result.pages) assert(Buffer.byteLength(JSON.stringify(page)) <= 24 * 1024);
  for (const chunk of result.pages.flatMap(page => page.chunks)) assert.equal(chunk.offset, Buffer.byteLength(padding(52_000)));
});

test('keeps changed, non-whitespace, non-script and insufficient padding in model pages', () => {
  const original = padding(52_000) + 'export const x = 1;\n';
  const changed = padding(51_999) + 'x' + ' ' + '*/\nexport const x = 1;\n';
  const text = padding(52_000) + 'plain text\n';
  const small = padding(1023) + 'export const y = 1;\n';
  const docs = [document('a.mjs', original, 'original'), document('a.mjs', changed), document('b.txt', text), document('small.js', small)];
  const result = confirmedBodyPages(docs, 24, new Map([['a.mjs', original], ['b.txt', text], ['small.js', small]]));
  assert.equal(result.confirmed.length, 0);
  assert.equal(rebuild(result.pages, result.confirmed, 'a.mjs', 'current'), changed);
  assert.equal(rebuild(result.pages, result.confirmed, 'b.txt', 'current'), text);
  assert.equal(rebuild(result.pages, result.confirmed, 'small.js', 'current'), small);
});

test('falls back when confirming does not save a full page and rejects invalid digests', () => {
  const small = padding(1_024) + 'export const x = 1;\n';
  const doc = document('a.js', small);
  const result = confirmedBodyPages([doc], 24, new Map([['a.js', small]]));
  assert.deepEqual(result.confirmed, []);
  assert.deepEqual(result.pages, bodyPages([doc], 24));
  assert.equal(result.fullPages, 1);
  assert.throws(() => confirmedBodyPages([{...doc, digest: '0'.repeat(64)}], 24, new Map([['a.js', small]])), /invalid/);
  assert.throws(() => confirmedBodyPages([doc], 24, {}), /Map/);
});

test('handles reverse version order and restores confirmed plus mixed bodies exactly', () => {
  const aOriginal = padding(52_000) + 'export const a = "元";\n';
  const aCurrent = padding(52_000) + 'export const a = "更新😀";\n';
  const bCurrent = 'data:' + 'b'.repeat(29_000);
  const docs = [document('b.txt', bCurrent), document('a.jsx', aCurrent), document('a.jsx', aOriginal, 'original')];
  const result = confirmedBodyPages(docs, 24, new Map([['a.jsx', aOriginal], ['b.txt', bCurrent]]));
  assert(result.pages.length < result.fullPages);
  assert.deepEqual(result.confirmed.map(row => [row.path, row.version]), [['a.jsx', 'current'], ['a.jsx', 'original']]);
  assert.equal(rebuild(result.pages, result.confirmed, 'a.jsx', 'current'), aCurrent);
  assert.equal(rebuild(result.pages, result.confirmed, 'a.jsx', 'original'), aOriginal);
  assert.equal(rebuild(result.pages, result.confirmed, 'b.txt', 'current'), bCurrent);
  const aChunks = result.pages.flatMap(page => page.chunks).filter(chunk => chunk.path === 'a.jsx');
  assert(aChunks.every(chunk => chunk.offset >= Buffer.byteLength(padding(52_000))));
  for (const row of result.confirmed) {
    const restored = rebuild(result.pages, result.confirmed, row.path, row.version);
    assert.equal(hash(restored), row.digest);
  }
});
