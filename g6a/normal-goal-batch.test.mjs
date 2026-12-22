import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readGoalBatch, readGoalBatchPages} from './normal-goal-batch.mjs';

const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const listOptions = {cursor: 0, limit: 100, withInventory: true};

function listing(path, entries) {
  return {path, entries, inventoryDigest: hash(JSON.stringify(entries))};
}

function file(path, content) {
  return {path, digest: hash(content), content};
}

function fixture() {
  const listings = [
    listing('docs', [{name: 'a.txt', path: 'docs/a.txt', kind: 'file'}]),
    listing('', [{name: 'docs', path: 'docs', kind: 'folder'}]),
  ];
  const files = [file('docs/b.txt', '二'), file('docs/a.txt', '一')];
  const scope = {
    directories: listings.map(({path, inventoryDigest}) => ({path, digest: inventoryDigest})),
    paths: files.map(({path}) => path),
  };
  const calls = [];
  const source = {
    list(path, options) {
      calls.push(['list', path, options]);
      const result = listings.find((item) => item.path === path);
      return {
        ...result,
        entries: result.entries.map(({name, path, kind}) => ({kind, internal: true, path, name})),
        next: null,
        internal: true,
      };
    },
    read(path) {
      calls.push(['read', path]);
      return {...files.find((item) => item.path === path), internal: true};
    },
  };
  const check = () => calls.push(['check']);
  return {source, scope, check, calls, expected: {listings, files}};
}

test('checks immediately before each operation and returns only the approved fields', () => {
  const {source, scope, check, calls, expected} = fixture();
  const result = readGoalBatch(source, scope, check);
  assert.deepEqual(result, expected);
  for (const {entries} of result.listings) {
    for (const entry of entries) assert.deepEqual(Object.keys(entry), ['name', 'path', 'kind']);
  }
  assert.deepEqual(calls, [
    ['check'], ['list', 'docs', listOptions],
    ['check'], ['list', '', listOptions],
    ['check'], ['read', 'docs/b.txt'],
    ['check'], ['read', 'docs/a.txt'],
  ]);
});

const invalidResults = [
  ['changed listing with a matching source digest', 'list', () => ({
    ...listing('docs', [{name: 'new.txt', path: 'docs/new.txt', kind: 'file'}]), next: null,
  })],
  ['incorrect source inventory digest', 'list', (result) => ({...result, inventoryDigest: hash('changed')})],
  ['incorrect listing path', 'list', (result) => ({...result, path: 'private-path'})],
  ['incorrect entry path', 'list', (result) => ({
    ...result, entries: [{name: 'a.txt', path: 'private-path', kind: 'file'}],
  })],
  ['incorrect entry kind', 'list', (result) => ({
    ...result, entries: [{name: 'a.txt', path: 'docs/a.txt', kind: 'link'}],
  })],
  ['incorrect file path', 'read', (result) => ({...result, path: 'private-path'})],
  ['changed file content', 'read', (result) => ({...result, content: 'private-content'})],
  ['ill-formed file content with a matching digest', 'read', (result) => file(result.path, '\ud800')],
];

for (const [description, operation, change] of invalidResults) {
  test(`rejects ${description}`, () => {
    const {source, scope, check, calls} = fixture();
    const original = source[operation];
    source[operation] = (...args) => change(original(...args));
    assert.throws(() => readGoalBatch(source, scope, check), (error) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /private-path|private-content|docs|new\.txt|二/);
      return true;
    });
    assert.deepEqual(calls.at(-1), operation === 'list'
      ? ['list', 'docs', listOptions]
      : ['read', 'docs/b.txt']);
    assert.equal(calls.length, operation === 'list' ? 2 : 6);
  });
}

for (const point of ['check', 'list', 'read']) {
  test(`propagates the original ${point} exception`, () => {
    const {source, scope, check, calls} = fixture();
    const failure = new Error('mock failure');
    const fail = () => { throw failure; };
    if (point !== 'check') source[point] = fail;
    assert.throws(() => readGoalBatch(source, scope, point === 'check' ? fail : check),
      (error) => error === failure);
    assert.equal(calls.length, {check: 0, list: 1, read: 5}[point]);
  });
}

test('returns null when a later listing needs another page', () => {
  const {source, scope, check, calls} = fixture();
  const original = source.list;
  const all = Array.from({length: 101}, (_, i) => ({name: 'f' + i, path: 'f' + i, kind: 'file'}));
  const total = listing('', all);
  scope.directories[1].digest = total.inventoryDigest;
  source.list = (path, options) => {
    const page = original(path, options);
    return path === '' ? {...total, entries: all.slice(0, 100), next: 100} : page;
  };
  assert.equal(readGoalBatch(source, scope, check), null);
  assert.deepEqual(calls, [
    ['check'], ['list', 'docs', listOptions],
    ['check'], ['list', '', listOptions],
  ]);
});

test('rejects mismatched full inventory or invalid continuation before falling back', () => {
  const {source, scope, check} = fixture();
  const original = source.list;
  source.list = (path, options) => ({...original(path, options), next: 100});
  assert.throws(() => readGoalBatch(source, scope, check));
  source.list = (path, options) => ({...original(path, options), next: 100, inventoryDigest: hash('changed')});
  assert.throws(() => readGoalBatch(source, scope, check));
});

test('accepts 49,152 UTF-8 bytes and returns null at 49,153', () => {
  const scope = {directories: [], paths: ['a.txt']};
  const empty = {listings: [], files: [file('a.txt', '')]};
  const budget = 48 * 1024 - Buffer.byteLength(JSON.stringify(empty), 'utf8');
  const content = '界'.repeat(Math.floor(budget / 3)) + 'a'.repeat(budget % 3);
  for (const extra of ['', 'a']) {
    const result = file('a.txt', content + extra);
    const expected = {listings: [], files: [result]};
    assert.equal(Buffer.byteLength(JSON.stringify(expected), 'utf8'), 48 * 1024 + extra.length);
    const actual = readGoalBatch({read: () => result}, scope, () => {});
    assert.deepEqual(actual, extra ? null : expected);
  }
});

test('splits an oversized complete batch into complete listing and file pages without rereading', () => {
  const listings = [listing('', [{name: 'docs', path: 'docs', kind: 'folder'}])];
  const baseline = {listings: [], files: [file('a.txt', '')]};
  const budget = 48 * 1024 - Buffer.byteLength(JSON.stringify(baseline), 'utf8');
  const content = '界'.repeat(Math.floor(budget / 3)) + 'a'.repeat(budget % 3);
  const files = [file('a.txt', content)];
  const scope = {
    directories: listings.map(({path, inventoryDigest}) => ({path, digest: inventoryDigest})),
    paths: files.map(({path}) => path),
  };
  const calls = [];
  const source = {
    list(path, options) {
      calls.push(['list', path, options]);
      return {...listings[0], next: null};
    },
    read(path) {
      calls.push(['read', path]);
      return files.find((item) => item.path === path);
    },
  };
  const pages = readGoalBatchPages(source, scope, () => calls.push(['check']));
  assert.deepEqual(pages, [
    {listings: [{...listings[0]}], files: []},
    {listings: [], files},
  ]);
  assert(pages.every((page) => Buffer.byteLength(JSON.stringify(page), 'utf8') <= 48 * 1024));
  assert.deepEqual(calls, [
    ['check'], ['list', '', listOptions], ['check'], ['read', 'a.txt'],
  ]);
  assert.equal(readGoalBatch(source, scope, () => {}), null);
});

test('does not return partial pages when either complete group exceeds the limit', () => {
  const content = 'a'.repeat(48 * 1024);
  const source = {read: () => file('a.txt', content), list: () => ({...listing('', []), next: null})};
  const scope = {directories: [{path: '', digest: hash('[]')}], paths: ['a.txt']};
  assert.equal(readGoalBatchPages(source, scope, () => {}), null);
});
