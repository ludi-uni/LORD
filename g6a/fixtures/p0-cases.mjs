// Offline, deterministic P0 benchmark fixtures.  The checks deliberately do
// not import project test files: they exercise the public behavior directly.
export const cases = [
  {
    id: 'B01', group: 'multiple-files',
    request: 'cli.mjs は引数なしで終了0かつ正確に "hello world\\n" を出力したまま、--json で終了0かつ {message:"hello world",count:1} を JSON 出力し、それ以外の引数は終了2にする。cli.test.mjs に既定出力と JSON 値を実行して検査する回帰テストを追加する。',
    base: {
      'cli.mjs': "const args = process.argv.slice(2);\nif (args.length) process.exit(2);\nconsole.log('hello world');\n",
      'cli.test.mjs': "import assert from 'node:assert/strict';\nimport { execFileSync } from 'node:child_process';\nassert.equal(execFileSync(process.execPath, ['cli.mjs'], { encoding: 'utf8' }), 'hello world\\n');\n",
    },
    solution: {
      'cli.mjs': "const args = process.argv.slice(2);\nif (args.length === 0) console.log('hello world');\nelse if (args.length === 1 && args[0] === '--json') console.log(JSON.stringify({ message: 'hello world', count: 1 }));\nelse process.exitCode = 2;\n",
      'cli.test.mjs': "import assert from 'node:assert/strict';\nimport { execFileSync } from 'node:child_process';\nassert.equal(execFileSync(process.execPath, ['cli.mjs'], { encoding: 'utf8' }), 'hello world\\n');\nassert.deepEqual(JSON.parse(execFileSync(process.execPath, ['cli.mjs', '--json'], { encoding: 'utf8' })), { message: 'hello world', count: 1 });\n",
    },
    wrong: {
      'cli.mjs': "const args = process.argv.slice(2);\nif (args.length === 0) console.log('hello world');\nelse if (args.length === 1 && args[0] === '--json') console.log(JSON.stringify({ message: 'hello', count: 1 }));\nelse process.exitCode = 2;\n",
      'cli.test.mjs': "import assert from 'node:assert/strict';\nassert.ok(true);\n",
    },
    checks: [
      { id: 'cli-default-output', description: '引数なしの標準出力と終了コードが既存仕様どおりである。', script: "import assert from 'node:assert/strict'; import { spawnSync } from 'node:child_process'; const r=spawnSync(process.execPath,['cli.mjs'],{encoding:'utf8'}); assert.equal(r.status,0); assert.equal(r.stdout,'hello world\\n');" },
      { id: 'cli-json-values', description: '--json の終了コードが0で、JSON の全値が指定どおりである。', script: "import assert from 'node:assert/strict'; import { spawnSync } from 'node:child_process'; const r=spawnSync(process.execPath,['cli.mjs','--json'],{encoding:'utf8'}); assert.equal(r.status,0); assert.deepEqual(JSON.parse(r.stdout),{message:'hello world',count:1});" },
      { id: 'cli-invalid-status', description: '未知の引数は正確に終了コード2で拒否される。', script: "import assert from 'node:assert/strict'; import { spawnSync } from 'node:child_process'; assert.equal(spawnSync(process.execPath,['cli.mjs','bad'],{encoding:'utf8'}).status,2);" },
      { id: 'cli-regression-test', description: '回帰テストは解答で通り、JSON値だけ誤った CLI では失敗する。', script: "import assert from 'node:assert/strict'; import { mkdtempSync,readFileSync,writeFileSync,rmSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { spawnSync } from 'node:child_process'; const ok=spawnSync(process.execPath,['cli.test.mjs'],{encoding:'utf8'}); assert.equal(ok.status,0); const d=mkdtempSync(join(tmpdir(),'lord-b01-')); try { writeFileSync(join(d,'cli.test.mjs'),readFileSync('cli.test.mjs')); writeFileSync(join(d,'cli.mjs'),\"const a=process.argv.slice(2); if(!a.length) console.log('hello world'); else if(a[0]==='--json') console.log(JSON.stringify({message:'hello',count:1})); else process.exitCode=2;\\n\"); assert.notEqual(spawnSync(process.execPath,['cli.test.mjs'],{cwd:d}).status,0); } finally { rmSync(d,{recursive:true,force:true}); }" },
    ],
  },
  {
    id: 'B02', group: 'single-file', request: 'text.mjs の clean(value) は空文字と空白だけの文字列で "(empty)"、" hi " では "hi" を返す。',
    base: { 'text.mjs': "export const clean = value => value.trim();\n" },
    solution: { 'text.mjs': "export const clean = value => value.trim() || '(empty)';\n" },
    wrong: { 'text.mjs': "export const clean = value => value.trim() === '' ? '(blank)' : value.trim();\n" },
    checks: [{ id: 'empty-input', description: '空文字、空白、通常値の結果を確認する。', script: "import assert from 'node:assert/strict'; import { clean } from './text.mjs'; assert.equal(clean(''),'(empty)'); assert.equal(clean('   '),'(empty)'); assert.equal(clean(' hi '),'hi');" }],
  },
  {
    id: 'B03', group: 'single-file', request: 'rank(items) は score 降順で並べ、同順位は元順を保ち、入力配列自体を変更しない。',
    base: { 'rank.mjs': "export const rank = items => items.sort((a,b)=>b.score-a.score);\n" },
    solution: { 'rank.mjs': "export const rank = items => items.toSorted((a,b)=>b.score-a.score);\n" },
    wrong: { 'rank.mjs': "export const rank = items => [...items].sort((a,b)=>b.score-a.score || a.name.localeCompare(b.name));\n" },
    checks: [{ id: 'stable-ranking', description: '同順位の元順と入力配列が変化しないことを確認する。', script: "import assert from 'node:assert/strict'; import { rank } from './rank.mjs'; const input=[{name:'z',score:1},{name:'a',score:1},{name:'b',score:2}]; const out=rank(input); assert.deepEqual(out.map(x=>x.name),['b','z','a']); assert.deepEqual(input.map(x=>x.name),['z','a','b']);" }],
  },
  {
    id: 'B04', group: 'single-file', request: 'options(input) は retries の既定3、verbose の既定trueを補い、明示した 0 と false は上書きしない。',
    base: { 'config.mjs': "export const options = input => ({ retries: input.retries, verbose: input.verbose });\n" },
    solution: { 'config.mjs': "export const options = input => ({ retries: input.retries ?? 3, verbose: input.verbose ?? true });\n" },
    wrong: { 'config.mjs': "export const options = input => ({ retries: input.retries || 3, verbose: input.verbose || true });\n" },
    checks: [{ id: 'default-settings', description: '既定値と明示した false・0 が保持されることを確認する。', script: "import assert from 'node:assert/strict'; import { options } from './config.mjs'; assert.deepEqual(options({}),{retries:3,verbose:true}); assert.deepEqual(options({retries:0,verbose:false}),{retries:0,verbose:false});" }],
  },
  {
    id: 'B05', group: 'multiple-files', request: 'resolve(file,args) と cli.mjs は --port=N、file.port、既定3000の順で port を選び、1〜65535以外は拒否する。CLI は設定4000を読み、--port=5000 なら JSON {port:5000} を終了0で出力する。',
    base: { 'config.mjs': "export const resolve = (file,args) => ({ port: 3000 });\n", 'cli.mjs': "import { resolve } from './config.mjs'; console.log(JSON.stringify(resolve({}, process.argv.slice(2))));\n" },
    solution: { 'config.mjs': "export const resolve = (file,args) => { const v=args.find(x=>x.startsWith('--port='))?.slice(7) ?? file.port ?? 3000; const port=Number(v); if (!Number.isInteger(port)||port<1||port>65535) throw Error('invalid port'); return {port}; };\n", 'cli.mjs': "import { resolve } from './config.mjs'; try { console.log(JSON.stringify(resolve({port:4000},process.argv.slice(2)))); } catch { process.exitCode=2; }\n" },
    wrong: { 'config.mjs': "export const resolve = (file,args) => ({ port: Number(args.find(x=>x.startsWith('--port='))?.slice(7) ?? 3000) });\n", 'cli.mjs': "import { resolve } from './config.mjs'; console.log(JSON.stringify(resolve({port:4000},process.argv.slice(2))));\n" },
    checks: [{ id: 'config-cli-priority', description: '引数、設定、既定の優先順、不正値、および CLI 出力を確認する。', script: "import assert from 'node:assert/strict'; import { spawnSync } from 'node:child_process'; import { resolve } from './config.mjs'; assert.deepEqual(resolve({port:4000},['--port=5000']),{port:5000}); assert.deepEqual(resolve({port:4000},[]),{port:4000}); assert.deepEqual(resolve({},[]),{port:3000}); assert.throws(()=>resolve({},['--port=no'])); const r=spawnSync(process.execPath,['cli.mjs','--port=5000'],{encoding:'utf8'}); assert.equal(r.status,0); assert.deepEqual(JSON.parse(r.stdout),{port:5000});" }],
  },
  {
    id: 'B06', group: 'multiple-files', request: 'page(items,n,size) は1始まりのページを返し、view.mjs の label(result) は総件数を "N items" と表示する。0件、境界、最終ページで全件を一度ずつ返す。',
    base: { 'page.mjs': "export const page = (items,n,size) => ({ items: items.slice(n*size,(n+1)*size), total: items.length });\n", 'view.mjs': "export const label = result => String(result.total);\n" },
    solution: { 'page.mjs': "export const page = (items,n,size) => ({ items: items.slice((n-1)*size,n*size), total: items.length });\n", 'view.mjs': "export const label = result => `${result.total} items`;\n" },
    wrong: { 'page.mjs': "export const page = (items,n,size) => ({ items: items.slice((n-1)*size,n*size), total: items.length });\n", 'view.mjs': "export const label = result => `${result.items.length} items`;\n" },
    checks: [{ id: 'pagination-count', description: 'page.mjs と view.mjs を用い、0件、境界、最終ページの欠落・重複と総件数表示を確認する。', script: "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import { page } from './page.mjs'; import { label } from './view.mjs'; assert.ok(readFileSync('page.mjs')); assert.ok(readFileSync('view.mjs')); const a=[1,2,3,4,5]; assert.deepEqual(page([],1,2).items,[]); assert.deepEqual(page(a,1,2).items,[1,2]); assert.deepEqual(page(a,3,2).items,[5]); assert.deepEqual([...page(a,1,2).items,...page(a,2,2).items,...page(a,3,2).items],a); assert.equal(label(page(a,3,2)),'5 items');" }],
  },
  {
    id: 'B07', group: 'multiple-files', request: 'index.mjs は format(value) の既存出力 "# x #" を保持し、format.mjs に分割した trim(value) と wrap(value) を index.mjs からも公開する。',
    base: { 'format.mjs': "// Internal helpers will be extracted here.\n", 'index.mjs': "export const format = value => `# ${value.trim()} #`;\n" },
    solution: { 'format.mjs': "export const trim = value => value.trim(); export const wrap = value => `# ${value} #`;\n", 'index.mjs': "import { trim, wrap } from './format.mjs'; export const format = value => wrap(trim(value)); export { trim, wrap };\n" },
    wrong: { 'format.mjs': "export const trim = value => value.trim(); export const wrap = value => `# ${value} #`;\n", 'index.mjs': "import { trim, wrap } from './format.mjs'; export const format = value => wrap(trim(value));\n" },
    checks: [{ id: 'public-api', description: 'index.mjs と format.mjs を用い、旧 import と全公開出力を確認する。', script: "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import * as api from './index.mjs'; assert.ok(readFileSync('format.mjs')); assert.match(readFileSync('index.mjs','utf8'),/format/); assert.equal(api.format(' x '),'# x #'); assert.equal(api.trim(' x '),'x'); assert.equal(api.wrap('x'),'# x #');" }],
  },
  {
    id: 'B08', group: 'regression', request: 'lines(text) は LF と CRLF を同じ行配列にし、末尾だけの改行は除き、途中の空行は保持する。',
    base: { 'lines.mjs': "export const lines = text => text.split('\\n');\n" },
    solution: { 'lines.mjs': "export const lines = text => text.replace(/\\r\\n/g,'\\n').replace(/\\r/g,'\\n').split('\\n').filter((x,i,a)=>x!=='' || i<a.length-1);\n" },
    wrong: { 'lines.mjs': "export const lines = text => text.replace(/\\r\\n/g,'\\n').split('\\n').filter(Boolean);\n" },
    checks: [{ id: 'mixed-newlines', description: 'LF、CRLF、末尾改行の有無を確認する。', script: "import assert from 'node:assert/strict'; import { lines } from './lines.mjs'; assert.deepEqual(lines('a\\nb'),['a','b']); assert.deepEqual(lines('a\\r\\nb\\r\\n'),['a','b']); assert.deepEqual(lines('a\\n\\nb'),['a','','b']);" }],
  },
  {
    id: 'B09', group: 'regression', request: 'read(path) は空白と日本語を含む UTF-8 ファイルパスを分割・変換せず、その対象の内容を返す。',
    base: { 'read.mjs': "import { readFileSync } from 'node:fs'; export const read = path => readFileSync(path.split(' ')[0],'utf8');\n" },
    solution: { 'read.mjs': "import { readFileSync } from 'node:fs'; export const read = path => readFileSync(path,'utf8');\n" },
    wrong: { 'read.mjs': "import { readFileSync } from 'node:fs'; export const read = path => readFileSync(path.replace(/ /g,''),'utf8');\n" },
    checks: [{ id: 'spaced-unicode-path', description: '一時ディレクトリ内の空白と日本語を含む対象だけを正しく読み取ることを確認する。', script: "import assert from 'node:assert/strict'; import { mkdtempSync,writeFileSync,rmSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { read } from './read.mjs'; const d=mkdtempSync(join(tmpdir(),'lord-b09-')); try { const path=join(d,'hello 日本.txt'); writeFileSync(path,'ok','utf8'); assert.equal(read(path),'ok'); } finally { rmSync(d,{recursive:true,force:true}); }" }],
  },
  {
    id: 'B10', group: 'regression', request: 'add(items,item) は同じ id の要求を一件だけ残し、別 id の要求は追加し、既存順を保持する。',
    base: { 'requests.mjs': "export const add = (items,item) => [...items,item];\n" },
    solution: { 'requests.mjs': "export const add = (items,item) => items.some(x=>x.id===item.id) ? items : [...items,item];\n" },
    wrong: { 'requests.mjs': "export const add = (items,item) => items.some(x=>x===item) ? items : [...items,item];\n" },
    checks: [{ id: 'dedupe-request', description: '同一 ID は一件、異なる ID は別件として残ることを確認する。', script: "import assert from 'node:assert/strict'; import { add } from './requests.mjs'; const one=add([],{id:'a'}); assert.equal(add(one,{id:'a'}).length,1); assert.deepEqual(add(one,{id:'b'}).map(x=>x.id),['a','b']);" }],
  },
];
