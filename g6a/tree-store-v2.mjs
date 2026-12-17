import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => sha256(JSON.stringify(value));
export const isDigest = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const win = process.platform === 'win32';
export function check(ok, code, detail = '') {
  if (!ok) throw Object.assign(new Error(`${code}${detail ? ': '+detail : ''}`), {code, detail});
}
export function safePath(name) {
  check(typeof name === 'string' && name.length > 0 && name.length <= 240, 'path-length', name);
  for (const part of name.split('/')) {
    check(part !== '' && part !== '.' && part !== '..' && !/[\\:]/.test(part), 'path-traversal', name);
    check(part.length <= 255 && part.isWellFormed() && !/[\x00-\x1f\x7f<>"|?*]/.test(part) && !/[. ]$/.test(part), 'windows-path', name);
    check(!/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i.test(part.split('.')[0].trimEnd()), 'reserved-name', name);
    check(!/^(?:\.git|\.lord-acceptance)$/i.test(part) && !part.includes('~'), 'reserved-path', name);
  }
  return name;
}
const compare = (a,b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const fold = x => x.normalize('NFC').toUpperCase().normalize('NFC');
function addPath(seen, name, kind) {
  safePath(name);
  let p = '';
  const parts = name.split('/');
  for (const [i, part] of parts.entries()) {
    p += (p ? '/' : '') + part;
    const kindHere = i === parts.length-1 ? kind : 'directory', key = fold(p), prior = seen.get(key);
    check(!prior || prior.path === p, 'case-collision', `${prior?.path} / ${p}`);
    check(!prior || prior.kind === kindHere, 'path-type-collision', p);
    seen.set(key, {path:p, kind:kindHere});
  }
}
export function treeProfile(input) {
  const {maxFiles,maxBytes,maxFileBytes,maxEntries} = input;
  for (const [k,v,cap] of [['maxFiles',maxFiles,100000],['maxEntries',maxEntries,200000],['maxBytes',maxBytes,2**34],['maxFileBytes',maxFileBytes,64*1024*1024]]) {
    check(Number.isSafeInteger(v) && v > 0 && v <= cap, 'invalid-profile', k);
  }
  check(maxFiles <= maxEntries && maxFileBytes <= maxBytes, 'invalid-profile');
  return Object.freeze({maxFiles,maxBytes,maxFileBytes,maxEntries});
}
export function manifest(entries, limits) {
  check(Array.isArray(entries) && entries.length <= limits.maxFiles, 'file-count-limit');
  let total = 0;
  const seen = new Map(), exact = new Set();
  const files = entries.map(({path:p,mode,size,sha256:hash}) => {
    addPath(seen,p,'file');
    check(!exact.has(p), 'duplicate-path', p); exact.add(p);
    check(mode === '100644' || mode === '100755', 'unsupported-mode', p);
    check(isDigest(hash) && Number.isSafeInteger(size) && size >= 0, 'invalid-entry', p);
    check(size <= limits.maxFileBytes, 'file-size-limit', p);
    total += size;
    check(total <= limits.maxBytes && seen.size <= limits.maxEntries, 'tree-limit', p);
    return {path:p,mode,size,sha256:hash};
  }).sort((a,b)=>compare(a.path,b.path));
  const body = {version:2,files};
  return {...body,digest:digest(body)};
}
export function verifyManifest(value, limits) {
  const canonical = manifest(value?.files,limits);
  check(isDeepStrictEqual(value,canonical), 'manifest-mismatch');
  return canonical;
}

// The parent must be owner-controlled. Workspace reads require a sealed (no writers) lease.
export function plainDirectory(location) {
  const abs = path.resolve(location);
  for (let p=abs;;p=path.dirname(p)) {
    const s = fs.lstatSync(p);
    check(s.isDirectory() && !s.isSymbolicLink(), 'link-or-not-directory', p);
    if (path.dirname(p) === p) break;
  }
  if (win) windowsReparseCheck(abs,0);
  return abs;
}
// Node's lstat alone does not classify all Windows reparse tags. Check FILE_ATTRIBUTE_REPARSE_POINT.
function windowsReparseCheck(root, maxEntries) {
  const script = `$ErrorActionPreference='Stop'; $p=$env:LORD_TREE_ROOT; $n=0; $max=[int]$env:LORD_TREE_ENTRIES
function Guard($i) { if (($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('reparse-point: '+$i.FullName) } }
$i=[IO.DirectoryInfo]::new($p); while ($null -ne $i) { Guard $i; $i=$i.Parent }
if ($max -gt 0) {
  $todo=[Collections.Generic.Stack[IO.DirectoryInfo]]::new(); $todo.Push([IO.DirectoryInfo]::new($p));
  while ($todo.Count) { foreach ($i in $todo.Pop().EnumerateFileSystemInfos()) { Guard $i; if ((++$n) -gt $max) { throw 'entry-count-limit' }; if ($i -is [IO.DirectoryInfo]) { $todo.Push($i) } } }
}`;
  const exe = path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const r = spawnSync(exe,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{
    env:{...process.env,LORD_TREE_ROOT:root,LORD_TREE_ENTRIES:String(maxEntries)},encoding:'utf8',timeout:20000,maxBuffer:65536,windowsHide:true
  });
  const detail = r.stderr?.trim() || r.error?.message;
  check(!r.error && r.status===0, detail?.includes('entry-count-limit') ? 'entry-count-limit' : 'windows-reparse-check',detail);
}
const stat = p => fs.lstatSync(p,{bigint:true});
const same = (a,b) => a.dev===b.dev && a.ino===b.ino && a.mode===b.mode && a.nlink===b.nlink && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
export function readRegular(file,maxBytes,expected=stat(file)) {
  check(expected.isFile() && expected.nlink===1n && !expected.isSymbolicLink(), 'link-or-not-file', file);
  check(expected.size<=BigInt(maxBytes), 'file-size-limit',file);
  const fd = fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(same(expected,fs.fstatSync(fd,{bigint:true})),'file-changed',file);
    const bytes = Buffer.alloc(Number(expected.size));
    let offset=0;
    while (offset<bytes.length) {
      const n=fs.readSync(fd,bytes,offset,bytes.length-offset,null);
      check(n>0,'file-changed',file); offset+=n;
    }
    check(same(expected,fs.fstatSync(fd,{bigint:true})) && same(expected,stat(file)), 'file-changed',file);
    return bytes;
  } finally { fs.closeSync(fd); }
}
// A crash between link and unlink can leave two names for a committed object.
// Remove only the matching staging alias in the same trusted directory.
export function finishAtomicLink(file,stagingName){
  const target=fs.lstatSync(file,{bigint:true});
  if(!target.isFile()||target.isSymbolicLink()||target.nlink!==2n||target.ino===0n)return;
  const dir=path.dirname(file), matches=fs.readdirSync(dir).filter(n=>stagingName.test(n)).map(n=>path.join(dir,n)).filter(p=>{
    try{const s=fs.lstatSync(p,{bigint:true});return s.isFile()&&!s.isSymbolicLink()&&s.nlink===2n&&s.dev===target.dev&&s.ino===target.ino;}
    catch(e){if(e.code!=='ENOENT')throw e;return false;}
  });
  if(matches.length===1)fs.rmSync(matches[0],{force:true});
}
export function rejectLfs(bytes, name) {
  check(!/^version https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1(?:\r?\n|$)/.test(bytes.subarray(0,100).toString('ascii')), 'unsupported-lfs',name);
}

export function disjoint(a,b) {
  const contains = (parent,child) => {
    const r=path.relative(parent,child);
    return r==='' || (!path.isAbsolute(r) && r!=='..' && !r.startsWith('..'+path.sep));
  };
  check(!contains(a,b) && !contains(b,a),'overlapping-roots',`${a} / ${b}`);
}
export function createTreeStore({ownerRoot,workspaceRoot,profile}) {
  const owner = plainDirectory(ownerRoot), work = plainDirectory(workspaceRoot), limits = treeProfile(profile);
  disjoint(owner,work);
  const assertSeparateFrom = p => {disjoint(owner,p); disjoint(work,p);};
  const assertOwnerLocation = p => disjoint(work,plainDirectory(p));
  const put=(bytes)=>{
    check(Buffer.isBuffer(bytes) && bytes.length<=limits.maxFileBytes,'file-size-limit');
    const hash=sha256(bytes), target=path.join(owner,hash), temp=path.join(owner,'.partial-'+randomUUID());
    if (!fs.existsSync(target)) {
      try {
        fs.writeFileSync(temp,bytes,{flag:'wx',mode:0o600,flush:true});
        try { fs.linkSync(temp,target); } catch(e) { if(e.code!=='EEXIST') throw e; }
      } finally { fs.rmSync(temp,{force:true}); }
    }
    finishAtomicLink(target,/^\.partial-[0-9a-f-]{36}$/);
    get({sha256:hash,size:bytes.length});
    return hash;
  };
  function get({sha256:hash,size}) {
    check(isDigest(hash) && Number.isSafeInteger(size) && size>=0 && size<=limits.maxFileBytes,'invalid-object-reference');
    const bytes=readRegular(path.join(owner,hash),size);
    check(bytes.length===size && sha256(bytes)===hash,'corrupt-object',hash);
    return bytes;
  }
  function materialize(input) {
    const m=verifyManifest(input,limits);
    const root=path.join(work,'tree-'+randomUUID());
    if(win) for(const e of m.files) check(path.join(root,e.path).length<=259,'windows-workspace-path-length',e.path);
    const stage=fs.mkdtempSync(path.join(work,'.preparing-'));
    try {
      for(const e of m.files) {
        const p=path.join(stage,e.path);
        fs.mkdirSync(path.dirname(p),{recursive:true});
        fs.writeFileSync(p,get(e),{flag:'wx',mode:e.mode==='100755'?0o755:0o644,flush:true});
        if(!win) fs.chmodSync(p,e.mode==='100755'?0o755:0o644);
      }
      fs.renameSync(stage,root);
      return root;
    } catch(e) { fs.rmSync(stage,{recursive:true,force:true}); throw e; }
  }
  function collect(location,baseline,options={}) {
    const root=path.resolve(location);
    check(path.dirname(root)===work && /^tree-[0-9a-f-]{36}$/.test(path.basename(root)),'unmanaged-workspace');
    plainDirectory(root);
    if(win) windowsReparseCheck(root,limits.maxEntries);
    const base=verifyManifest(baseline,limits),modes=new Map(base.files.map(e=>[e.path,e.mode]));
    const verifyOnly=options.verifyUnchanged===true,baseFiles=verifyOnly?new Map(base.files.map(e=>[e.path,e])):null;
    const overrides=new Map(Object.entries(options.windowsModes??{}));
    check(!verifyOnly||overrides.size===0,'verify-only-mode-override');
    check(win || overrides.size===0,'windows-modes-on-posix');
    for(const [p,mode] of overrides) {safePath(p); check(['100644','100755'].includes(mode),'unsupported-mode',p);}
    const entries=[], seen=new Map(), observed=[];
    let total=0;
    function walk(dir,prefix='') {
      const before=stat(dir);
      check(before.isDirectory() && !before.isSymbolicLink(),'link-or-not-directory',dir);
      const handle=fs.opendirSync(dir,{encoding:'buffer',bufferSize:32});
      try {
        for(let item;(item=handle.readSync())!==null;) {
          let name;
          try {name=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(item.name);}
          catch {check(false,'invalid-path-encoding',Buffer.from(item.name).toString('hex'));}
          const p=prefix+name, file=path.join(dir,safePath(name));
          if(win) check(file.length<=259,'windows-workspace-path-length',p);
          const s=stat(file);
          check(!s.isSymbolicLink(),'unsupported-link',p);
          check(s.isDirectory() || s.isFile(),'unsupported-file-type',p);
          addPath(seen,p,s.isDirectory()?'directory':'file');
          check(seen.size<=limits.maxEntries,'entry-count-limit',p);
          if(s.isDirectory()) {
            check(!verifyOnly||base.files.some(e=>e.path.startsWith(p+'/')),'workspace-baseline-drift');
            walk(file,p+'/'); continue;
          }
          const expected=baseFiles?.get(p);
          check(!verifyOnly||expected&&s.size===BigInt(expected.size),'workspace-baseline-drift');
          check(entries.length<limits.maxFiles,'file-count-limit',p);
          check(s.size<=BigInt(limits.maxFileBytes),'file-size-limit',p);
          total+=Number(s.size); check(total<=limits.maxBytes,'tree-limit',p);
          const bytes=readRegular(file,limits.maxFileBytes,s);
          rejectLfs(bytes,p);
          const mode=win ? overrides.get(p)??modes.get(p)??'100644' : (s.mode&0o100n)?'100755':'100644';
          const hash=verifyOnly?sha256(bytes):put(bytes);
          check(!verifyOnly||mode===expected.mode&&hash===expected.sha256,'workspace-baseline-drift');
          entries.push({path:p,mode,size:bytes.length,sha256:hash});
          overrides.delete(p); observed.push([file,s]);
        }
      } finally { handle.closeSync(); }
      observed.push([dir,before]);
    }
    walk(root);
    for(const [p,s] of observed) check(same(s,stat(p)),'workspace-changed',p);
    check(overrides.size===0,'mode-path-not-found',[...overrides.keys()][0]);
    const observedTree=manifest(entries,limits);
    check(!verifyOnly||observedTree.digest===base.digest,'workspace-baseline-drift');
    return observedTree;
  }
  return Object.freeze({limits,put,get,materialize,collect,assertSeparateFrom,assertOwnerLocation});
}

export function changeset(before,after,scope,limits) {
  const a=verifyManifest(before,limits), b=verifyManifest(after,limits);
  check(Array.isArray(scope),'invalid-scope');
  const rules=scope.map(({path:p,ops})=>{
    check(typeof p==='string' && Array.isArray(ops) && ops.length>0 && ops.every(op=>['add','edit','delete'].includes(op)),'invalid-scope');
    safePath(p.endsWith('/')?p.slice(0,-1):p); return {p,ops};
  });
  const left=new Map(a.files.map(e=>[e.path,e])), right=new Map(b.files.map(e=>[e.path,e]));
  const changes=[];
  for(const p of [...new Set([...left.keys(),...right.keys()])].sort(compare)) {
    const old=left.get(p)??null, next=right.get(p)??null;
    if(isDeepStrictEqual(old,next)) continue;
    const op=!old?'add':!next?'delete':'edit';
    check(rules.some(r=>r.ops.includes(op) && (r.p.endsWith('/')?p.startsWith(r.p):p===r.p)),'out-of-scope',`${op} ${p}`);
    changes.push({path:p,op,before:old,after:next});
  }
  return {changes,changesetDigest:digest(changes)};
}
