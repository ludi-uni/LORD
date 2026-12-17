import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cases } from './p0-cases.mjs';

test('P0 fixture inventory', { timeout: 10_000 }, () => {
  assert.equal(cases.length, 10);
  assert.deepEqual(cases.map(({ id }) => id), ['B01','B02','B03','B04','B05','B06','B07','B08','B09','B10']);
  for (const fixture of cases) {
    assert.match(fixture.request, /.+/);
    const names = new Set(Object.keys(fixture.base));
    assert.ok(names.size > 0 && names.size <= 3);
    assert.deepEqual(Object.keys(fixture.solution).sort(), [...names].sort());
    assert.deepEqual(Object.keys(fixture.wrong).sort(), [...names].sort());
    for (const name of names) assert.match(name, /^[a-z][a-z0-9.-]*\.mjs$/);
    assert.ok(fixture.checks.length > 0);
    assert.equal(new Set(fixture.checks.map(x => x.id)).size, fixture.checks.length);
    for (const check of fixture.checks) {
      assert.match(check.id, /^[a-z][a-z0-9-]*$/);
      assert.match(check.description, /[ぁ-んァ-ヶ一-龠]/);
      assert.ok(Buffer.byteLength(check.script) < 3000, `${fixture.id}/${check.id}`);
    }
  }
});

for (const fixture of cases) {
  test(`${fixture.id}: base and wrong fail; solution passes`, { timeout: 20_000 }, () => {
    for (const [kind, expected] of [['base', false], ['wrong', false], ['solution', true]]) {
      const dir = mkdtempSync(join(tmpdir(), `lord-${fixture.id}-${kind}-`));
      try {
        for (const [name, content] of Object.entries(fixture[kind])) writeFileSync(join(dir, name), content, 'utf8');
        const results = fixture.checks.map(({ script }) => {
          const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script],
            { cwd: dir, encoding: 'utf8', timeout: 5000, windowsHide: true });
          assert.ifError(result.error);
          assert.equal(result.signal, null);
          return result.status === 0;
        });
        assert.equal(results.every(Boolean), expected, `${fixture.id} ${kind}`);
        if (fixture.id === 'B01' && !expected) {
          assert.deepEqual(results, [true, false, true, false], 'default and invalid arguments must still pass both controls');
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}
